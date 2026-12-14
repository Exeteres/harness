import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, renameSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { observations } from "./observations.ts"
import { gitRegistration } from "./vcs/git.ts"
import { createRegistry } from "./vcs/index.ts"
import { createStore } from "./store.ts"

test("startup, moves, forks and verified switch history need no desktop and never follow a recycled checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-observe-"))
  const a = join(root, "a"), b = join(root, "b")
  const init = (directory: string) => expect(Bun.spawnSync(["git", "init", "-q", directory]).success).toBe(true)
  init(a)
  init(b)
  const nested = join(a, "subfolder")
  mkdirSync(nested)
  const first = (await gitRegistration(a))!, second = (await gitRegistration(b))!
  const created = Date.now()
  const store = createStore(join(root, "board"))
  const controller = new AbortController()
  const seen = Promise.withResolvers<void>()
  const ids = (worktreeId: string) => store.links({ worktreeId }).sessions.map(s => s.sessionId)
  const order: string[] = []
  const ctx = {
    location: { directory: nested },
    event: { async *subscribe() {
      order.push("subscribe")
      yield { type: "session.created", created, data: { sessionID: "live", location: { directory: nested } } }
      yield { type: "session.moved", created: created + 3, data: { sessionID: "live", location: { directory: b } } }
      yield { type: "session.forked", created: created + 4, data: { sessionID: "fork" } }
    } },
    session: {
      async list() {
        order.push("list")
        return { data: [{ id: "cold", location: { directory: nested }, time: { created: created + 1 } }], cursor: {} }
      },
      async get({ sessionID }: any) { return sessionID === "cold" ? { time: { created: created + 1 }, location: { directory: nested } }
        : { time: { created }, location: { directory: b } } },
      async context({ sessionID }: any) { return sessionID === "cold" ? [] : [{ id: "move", type: "location-switched", time: { created: created + 2 },
        previous: { location: { directory: nested } }, location: { directory: b } }] },
    },
  }
  const history = observations(ctx as any, { ...store.visits, record(...args) {
    store.visits.record(...args)
    if (ids(first.worktreeId).length === 2 && ids(second.worktreeId).length === 2) seen.resolve()
  } }, createRegistry(), controller.signal)
  await seen.promise
  expect(order).toEqual(["subscribe", "list"])
  expect(ids(first.worktreeId)).toEqual(["live", "cold"])
  expect(ids(second.worktreeId)).toEqual(["live", "fork"])
  expect(await history({ sessionId: "history", messageIds: ["fabricated"] })).toEqual({ observed: 0, incomplete: true })
  expect(await history({ sessionId: "history", messageIds: ["move"] })).toEqual({ observed: 2 })
  expect(ids(second.worktreeId)).toEqual(["history", "live", "fork"])
  renameSync(a, join(root, "old"))
  init(a)
  mkdirSync(nested)
  const replacement = (await gitRegistration(a))!
  expect(replacement.worktreeId).not.toBe(first.worktreeId)
  expect(replacement.created).toBeGreaterThan(created)
  await history({ sessionId: "history", messageIds: ["move"] })
  expect(ids(replacement.worktreeId)).toEqual([])
  expect(ids(first.worktreeId)).toContain("history")
  controller.abort()
  store.close()
})

test("an unrelated failed provider cannot hide a valid visit; unresolved visits recover only on unchanged directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-foreign-"))
  const directories = ["available", "late", "reused"].map(name => join(root, name))
  for (const directory of directories) mkdirSync(directory)
  const trees = directories.map((root, index) => ({ root, nativeWorktreeId: String(index), worktreeId: `host:${index}`,
    repositoryId: "repo", provider: { id: "custom", name: "Custom", modes: [] } }))
  const done = Promise.withResolvers<void>()
  const ctx = { location: { directory: root }, event: { async *subscribe() {
    for (const [i, directory] of directories.entries()) yield { type: "session.created", created: Date.now(),
      data: { sessionID: `session:${i}`, location: { directory } } }
    done.resolve()
  } }, session: { async list() { return { data: [], cursor: {} } } } }
  const registry = createRegistry({ git: false })
  registry.externalTrees = async () => ({ worktrees: trees.slice(0, 1),
    errors: [{ providerId: "failed", code: "TIMEOUT", message: "timeout", retryable: true }] })
  const store = createStore(join(root, "board"))
  const history = observations(ctx as any, store.visits, registry, new AbortController().signal, false)
  await done.promise
  expect(store.links(trees[0]).sessions[0].sessionId).toBe("session:0")
  expect(store.visits.pending()).toHaveLength(2)
  renameSync(directories[2], directories[2] + "-old")
  mkdirSync(directories[2])
  await history.recover(trees)
  expect(store.links(trees[1]).sessions[0].sessionId).toBe("session:1")
  expect(store.links(trees[2]).sessions).toEqual([])
  store.close()
})

test("compacted history verifies the complete owning-session cursor chain before attributing starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-compaction-"))
  const dirs = ["start", "one", "two", "three"].map(name => join(root, name))
  for (const dir of dirs) expect(Bun.spawnSync(["git", "init", "-q", dir]).success).toBe(true)
  const trees = await Promise.all(dirs.map(async dir => (await gitRegistration(dir))!))
  const store = createStore(join(root, "board")), controller = new AbortController()
  const created = Date.now()
  const moves = dirs.slice(1).map((directory, i) => ({ id: `m${i}`, type: "location-switched", time: { created: created + i + 1 },
    location: { directory }, previous: { location: { directory: dirs[i] } } }))
  const ctx = { location: { directory: root }, event: { async *subscribe() {} }, session: {
    async list() { return { data: [], cursor: {} } },
    async get() { return { time: { created }, location: { directory: dirs[3] } } },
    async context() { return [{ type: "compaction" }, moves[2]] },
  } }
  const requests: unknown[] = []
  let fault = "cycle"
  const history = observations(ctx as any, store.visits, createRegistry(), controller.signal, undefined, async input => {
    requests.push(input)
    if (!input.cursor) return { data: moves.slice(0, 2), cursor: { next: "next+/=" } }
    if (fault === "failure") throw new Error("Unavailable")
    if (fault === "cycle") return { data: [], cursor: { next: input.cursor } }
    if (fault === "invalid") return { data: [{}], cursor: {} }
    return { data: [moves[2]], cursor: {} }
  })
  const sessionId = "compacted", messageIds = moves.map(m => m.id)
  for (fault of ["cycle", "failure", "invalid"]) {
    expect(await history({ sessionId, messageIds })).toEqual({ observed: 1, incomplete: true })
    expect(store.visits.has(sessionId, "start")).toBe(false)
    for (const tree of trees.slice(0, 3)) expect(store.links(tree).sessions).toEqual([])
  }
  fault = ""
  expect(await history({ sessionId, messageIds: ["fabricated"] })).toEqual({ observed: 0, incomplete: true })
  expect(await history({ sessionId, messageIds: ["m1", "m0", "m0"] })).toEqual({ observed: 3 })
  expect(requests.slice(-2)).toEqual([
    { sessionID: sessionId, type: "location-switched", limit: 100, order: "asc" },
    { sessionID: sessionId, type: "location-switched", limit: 100, cursor: "next+/=" },
  ])
  expect(await history({ sessionId, messageIds })).toEqual({ observed: 4 })
  for (const tree of trees) expect(store.links(tree).sessions).toEqual([{ server: "local", sessionId }])
  controller.abort()
  store.close()
})

test("Git registration failure retains evidence across restart and ordinary checkout edits", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-defer-"))
  const path = join(root, "repo"), dir = join(root, "data")
  expect(Bun.spawnSync(["git", "init", "-q", path]).success).toBe(true)
  const first = createStore(dir)
  const created = Date.now(), done = Promise.withResolvers<void>()
  const ctx = { location: { directory: root }, event: { async *subscribe() {
    yield { type: "session.created", created, data: { sessionID: "delayed", location: { directory: path } } }
    done.resolve()
  } }, session: { async list() { return { data: [], cursor: {} } },
    async get() { return { time: { created }, location: { directory: path } } }, async context() { return [] } } }
  const controller = new AbortController()
  observations(ctx as any, first.visits, createRegistry(), controller.signal, ["/missing/git"])
  await done.promise
  expect(first.visits.pending()).toHaveLength(1)
  controller.abort()
  first.close()
  mkdirSync(join(path, "ordinary-edit"))
  const store = createStore(dir), registry = createRegistry()
  const second = new AbortController()
  const history = observations({ ...ctx, event: { async *subscribe() {} } } as any, store.visits, registry, second.signal)
  const { worktrees } = await registry("worktree.list", { directory: path })
  await history.recover(worktrees)
  expect(store.visits.pending()).toHaveLength(0)
  expect(await history({ sessionId: "historical", messageIds: [] })).toEqual({ observed: 1 })
  expect(store.links(worktrees[0]).sessions.map(s => s.sessionId)).toEqual(["delayed", "historical"])
  second.abort()
  store.close()
})

test("replay after restart never re-resolves recorded starts or moves through changed paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-replay-"))
  const init = (path: string) => expect(Bun.spawnSync(["git", "init", "-q", path]).success).toBe(true)
  const outer = join(root, "outer"), nested = join(outer, "inner"), alias = join(root, "alias")
  const older = join(root, "older"), moved = join(root, "moved")
  for (const path of [older, outer, nested, moved]) init(path)
  symlinkSync(nested, alias)
  const [a, b, c, d] = await Promise.all([older, outer, nested, moved].map(async path => (await gitRegistration(path))!.worktreeId))
  const created = Date.now(), done = Promise.withResolvers<void>()
  const starts = { alias, nested, moved, switching: nested }
  const ctx = { location: { directory: outer }, event: { async *subscribe() {
    for (const [sessionID, directory] of Object.entries(starts))
      yield { type: "session.created", created, data: { sessionID, location: { directory } } }
    yield { type: "session.moved", created: created + 1, data: { sessionID: "switching", location: { directory: moved } } }
    done.resolve()
  } }, session: {
    async list() { return { data: [], cursor: {} } },
    async get({ sessionID }: { sessionID: keyof typeof starts }) { return { time: { created }, location: { directory: starts[sessionID] } } },
    async context() { return [{ type: "location-switched", id: "switch", time: { created: created + 1 },
      previous: { location: { directory: nested } }, location: { directory: moved } }] },
  } }
  const dir = join(root, "data"), controller = new AbortController()
  const first = createStore(dir)
  observations(ctx as any, first.visits, createRegistry(), controller.signal)
  await done.promise
  controller.abort()
  first.close()
  renameSync(alias, alias + "-old")
  symlinkSync(outer, alias)
  renameSync(nested, nested + "-old")
  mkdirSync(nested)
  renameSync(moved, moved + "-old")
  renameSync(older, moved)
  const store = createStore(dir)
  const replay = observations({ ...ctx, event: { async *subscribe() {} } } as any, store.visits, createRegistry(), new AbortController().signal)
  for (const sessionId of Object.keys(starts)) await replay({ sessionId, messageIds: sessionId === "switching" ? ["switch"] : [] })
  const ids = (worktreeId: string) => store.links({ worktreeId }).sessions.map(s => s.sessionId)
  expect(ids(a)).toEqual([])
  expect(ids(b)).toEqual([])
  expect(ids(c)).toEqual(["alias", "nested", "switching"])
  expect(ids(d)).toEqual(["moved", "switching"])
  store.close()
})
