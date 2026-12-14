import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { lstat, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Input } from "../shared/rpc.ts"
import type { Worktree } from "../shared/provider.ts"
import type { createStore } from "./store.ts"
import type { createRegistry } from "./vcs/index.ts"
import { gitRegistration } from "./vcs/git.ts"
import { WorkboardError } from "./errors.ts"

export type Registration = { providerId: string; repositoryId: string; nativeWorktreeId: string; worktreeId: string }
type Visits = ReturnType<typeof createStore>["visits"]
type Move = { id: string; type: "location-switched"; time: { created: number }; location: { directory: string };
  previous?: { location: { directory: string } } | null }
type HistoryReader = (input: { sessionID: string; type: "location-switched"; limit: number; order?: "asc"; cursor?: string },
  options: { signal: AbortSignal }) => Promise<{ data: unknown[]; cursor: { next?: string | null } }>

function validMove(value: unknown): value is Move {
  const m = value as Partial<Move> | null
  return m?.type === "location-switched" && typeof m.id === "string" && !!m.id && Number.isSafeInteger(m.time?.created) &&
    typeof m.location?.directory === "string" && isAbsolute(m.location.directory) &&
    (m.previous == null || (typeof m.previous.location?.directory === "string" && isAbsolute(m.previous.location.directory)))
}

// Only an owning-server reader may supply paths. A desktop batch is an ID filter,
// never evidence of where a session started or of an empty history.
async function readMoves(read: HistoryReader, sessionID: string, created: number, signal: AbortSignal) {
  const moves = new Map<string, Move>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  let last = -Infinity
  for (;;) {
    signal.throwIfAborted()
    const page = await read({ sessionID, type: "location-switched", limit: 100,
      ...(cursor ? { cursor } : { order: "asc" }) }, { signal })
    if (!Array.isArray(page?.data) || !page.cursor || typeof page.cursor !== "object" || Array.isArray(page.cursor)) return
    for (const move of page.data) {
      if (!validMove(move) || moves.has(move.id) || move.time.created < last) return
      last = move.time.created
      if (last >= created) moves.set(move.id, move)
    }
    const next = page.cursor.next
    if (next == null) return [...moves.values()]
    if (typeof next !== "string" || !next || cursors.has(next)) return
    cursors.add(next)
    cursor = next
  }
}
const contains = (root: string, directory: string) => {
  const path = relative(root, directory)
  return path !== ".." && !path.startsWith("../")
}

export function observations(ctx: Plugin.Context, visits: Visits, registry: ReturnType<typeof createRegistry>,
  signal: AbortSignal, git?: string[] | false, read?: HistoryReader) {
  async function identity(directory: string) {
    const info = await stat(directory, { bigint: true })
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`
  }

  async function gitMarker(directory: string) {
    for (let root = directory; ; root = dirname(root)) {
      try {
        const info = await lstat(join(root, ".git"), { bigint: true })
        const marker = `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.isFile() ? info.mtimeNs : ""}`
        return { root, marker, created: Number(info.birthtimeNs / 1_000_000n) }
      } catch (reason) {
        if ((reason as NodeJS.ErrnoException).code !== "ENOENT") throw reason
      }
      if (root === dirname(root)) return
    }
  }

  async function historical(directory: string, root: string, time: number, registered: boolean) {
    for (let cursor = directory; ; cursor = dirname(cursor)) {
      const info = await stat(cursor)
      if (!info.birthtimeMs || Math.floor(info.birthtimeMs) > time) return false
      if (Math.floor(info.ctimeMs) > time) {
        // Adding files updates the checkout directory. Moving a replacement
        // into its place also changes its parent; keep that case detached.
        if (!registered || cursor !== root || Math.floor((await stat(dirname(root))).ctimeMs) > time) return false
      }
      if (cursor === root) return true
      if (cursor === dirname(cursor)) return false
    }
  }

  async function external(directory: string, worktrees: Worktree[]) {
    const matches = worktrees.filter(tree => (!tree.availability || tree.availability === "available") && contains(tree.root, directory))
      .sort((a, b) => b.root.length - a.root.length)
    const tree = matches[0]
    if (!tree || tree.root === matches[1]?.root) return
    return { ...tree, providerId: tree.provider!.id, nativeWorktreeId: tree.nativeWorktreeId!,
      created: Math.floor((await stat(tree.root)).birthtimeMs) }
  }

  async function recover(trees: Worktree[]) {
    if (signal.aborted || !trees.length) return
    for (const event of visits.pending()) {
      const { directory, sessionId, eventKey, firstSeen } = event
      try {
        if (await realpath(directory) !== directory) continue
        const marker = git === false ? undefined : await gitMarker(directory)
        const evidence = JSON.stringify([await identity(directory), marker])
        if (evidence !== event.identity) continue
        if (marker) {
          if (git === false || !trees.some(t => t.provider?.id === "git" && t.root === marker.root)) continue
          const checkout = await gitRegistration(directory, signal, git)
          if (!checkout || checkout.root !== marker.root || checkout.created > firstSeen || marker.created > firstSeen) continue
          signal.throwIfAborted()
          visits.record(sessionId, eventKey, firstSeen, { ...checkout, providerId: "git", nativeWorktreeId: checkout.worktreeId })
          continue
        }
        const tree = await external(directory, trees.filter(t => t.provider?.id !== "git"))
        if (!tree || firstSeen < tree.created || !await historical(directory, tree.root, firstSeen, false)) continue
        signal.throwIfAborted()
        visits.record(sessionId, eventKey, firstSeen, tree)
      } catch { if (signal.aborted) return }
    }
  }

  async function visit(sessionId: string, path: string, time: number, start: boolean, live = false) {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(time) || !isAbsolute(path)) return false
    // Both projections of a move use the durable event timestamp and destination.
    // A session has exactly one start, even when its current location changes.
    const key = start ? "start" : `${time}:${createHash("sha256").update(path).digest("hex")}`
    if (visits.has(sessionId, key)) return true
    const directory = await realpath(path).catch(() => undefined)
    if (!directory || (!live && directory !== path)) return false
    const marker = git === false ? undefined : await gitMarker(directory)
    const evidence = JSON.stringify([await identity(directory), marker])
    const pending = visits.evidence(sessionId, key)
    if (pending && pending !== evidence) return false
    if (marker && (marker.created > time || (!live && !pending && !await historical(directory, marker.root, time, true)))) return false
    const checkout = git === false ? undefined : await gitRegistration(directory, signal, git).catch(() => undefined)
    signal.throwIfAborted()
    if (marker && (!checkout || checkout.root !== marker.root)) {
      visits.defer(sessionId, key, directory, evidence, time)
      return false
    }
    const inventory = checkout ? undefined : await registry.externalTrees(signal)
    const tree = checkout ? { ...checkout, providerId: "git", nativeWorktreeId: checkout.worktreeId }
      : await external(directory, inventory!.worktrees)
    signal.throwIfAborted()
    if (!tree && inventory?.errors?.length) visits.defer(sessionId, key, directory, evidence, time)
    if (!tree || time < tree.created) return false
    if (!live && !marker && !await historical(directory, tree.root, time, false)) return false
    if (evidence !== JSON.stringify([await identity(directory), git === false ? undefined : await gitMarker(directory)])) return false
    signal.throwIfAborted()
    visits.record(sessionId, key, time, tree)
    return true
  }

  async function history({ sessionId, messageIds }: Input<"observeHistory">, catchup = false) {
    const session = await ctx.session.get({ sessionID: sessionId }, { signal }).catch(() => undefined)
    if (!session) throw new WorkboardError("not_found", "Session not found")
    const ids = new Set(messageIds)
    if (!catchup && !ids.size && visits.has(sessionId, "start")) return { observed: 1 }
    let switches: Move[] = []
    let compacted = false
    for (const message of await ctx.session.context({ sessionID: sessionId }, { signal })) {
      if (message.type === "compaction") compacted = true
      if (validMove(message) && message.time.created >= session.time.created) switches.push(message)
    }
    const missing = [...ids].some(id => !switches.some(move => move.id === id))
    let complete = !compacted && !missing
    if (!complete && (read || session.id === sessionId)) {
      try {
        const owner = read ? undefined : await (await import("./owner.ts")).ownerClient(signal, ctx.app.version)
        const list = read ?? owner?.message.list
        const moves = list && await readMoves(list, sessionId, session.time.created, signal)
        if (moves && switches.every(known => moves.some(m => m.id === known.id && m.time.created === known.time.created &&
            m.location.directory === known.location.directory && m.previous?.location.directory === known.previous?.location.directory))) {
          if (owner && ids.size) {
            const known = new Set(switches.map(m => m.id))
            for (const move of moves) {
              if (!ids.has(move.id) || known.has(move.id)) continue
              const verified = await owner.session.message.get({ sessionID: sessionId, messageID: move.id }, { signal })
              if (!validMove(verified) || verified.id !== move.id || verified.time.created !== move.time.created ||
                  verified.location.directory !== move.location.directory ||
                  verified.previous?.location.directory !== move.previous?.location.directory) throw new Error("History changed")
            }
          }
          switches = moves
          complete = true
        }
      } catch { signal.throwIfAborted() } // retain verified post-compaction moves only
    }
    let observed = 0
    switches.sort((a, b) => a.time.created - b.time.created)
    const first = switches[0]
    if (complete && (!ids.size || (first && ids.has(first.id)))) {
      const path = first ? first.previous?.location.directory : session.location.directory
      if (path && await visit(sessionId, path, session.time.created, true)) observed++
    }
    for (const message of switches) {
      if ((catchup || ids.has(message.id)) && await visit(sessionId, message.location.directory, message.time.created, false)) observed++
    }
    return complete && [...ids].every(id => switches.some(move => move.id === id)) ? { observed } : { observed, incomplete: true }
  }

  async function catchUp() {
    const directory = ctx.location.directory
    let cursor: string | undefined
    do {
      const page = await ctx.session.list(cursor ? { cursor } : { directory, limit: 100, order: "asc" }, { signal })
      for (const session of page.data) {
        if (session.location.directory !== directory) continue
        await history({ sessionId: session.id, messageIds: [] }, true).catch(report)
      }
      cursor = page.cursor.next ?? undefined
    } while (cursor && !signal.aborted)
  }

  async function listen() {
    const events = ctx.event.subscribe({ types: ["session.created", "session.moved", "session.forked"], signal })
    for await (const event of events) {
      if (signal.aborted) break
      try {
        const sessionID = event.data.sessionID
        const location = event.type === "session.forked" ? (await ctx.session.get({ sessionID }, { signal })).location : event.data.location
        await visit(sessionID, location.directory, event.created, event.type !== "session.moved", true)
      } catch { report() }
    }
  }

  function report() { if (!signal.aborted) console.warn("Workboard session observation interrupted") }
  async function subscribe() {
    let backoff = 1000
    while (!signal.aborted) {
      try { await listen() } catch { report() }
      if (signal.aborted) return
      await delay(backoff, undefined, { signal, ref: false })
      backoff = Math.min(30000, backoff * 2)
      if (!signal.aborted) void catchUp().catch(report)
    }
  }
  void subscribe().catch(report)
  void catchUp().catch(report)
  return Object.assign(history, { recover })
}
