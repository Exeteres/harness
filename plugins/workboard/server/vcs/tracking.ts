import { watch, type FSWatcher } from "node:fs"
import { lstat, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { Progress } from "./batch.ts"
import type { ChangedFile, Comparison, Mode, ProviderFailure, ProviderMethods, Worktree } from "../../shared/provider.ts"
import { reviewPath } from "./paths.ts"
import type { ReviewProgress } from "../../shared/rpc.ts"
import { comparisonStale } from "../../shared/comparison.ts"

type Read<K extends keyof ProviderMethods> = (input: ProviderMethods[K][0], signal: AbortSignal) => Promise<ProviderMethods[K][1]>
type Scope = { tree: Worktree; mode: Mode; generation: number }
type Listing = ProviderMethods["worktree.list"][1]
type Diff = ProviderMethods["comparison.diff"][1]
export type TrackedListing = { comparison: Comparison; files: ChangedFile[]; error?: string }
type Warm = (tree: Worktree, mode: Mode, previous: string | undefined, signal: AbortSignal, changed?: Progress,
  hints?: ReadonlySet<string>) => Promise<TrackedListing | undefined>
type Changed = (path?: string) => void
type Reads = {
  resolve: Read<"comparison.resolve">
  files: Read<"comparison.files">
  diff: Read<"comparison.diff">
}
export type TrackingEvent =
  | { type: "inventory"; providerId: string; worktrees: Worktree[]; errors: ProviderFailure[] }
  | ({ type: "invalidate" | "remove"; recovering?: boolean } & Scope)
  | ({ type: "files"; comparison: Comparison; files: ChangedFile[] } & Scope)
  | ({ type: "diff"; comparison: Comparison; path: string; context: number; diff: Diff } & Scope)
  | ({ type: "complete"; comparison: Comparison } & Scope)
  | ({ type: "error"; providerId: string; error: unknown; path?: string } & Partial<Scope>)

type Monitor = { update(files: ChangedFile[]): void; close(): void }
type Clock = { now(): number; after(ms: number, run: () => void): () => void }
export type TrackingOptions = ({ warm: Warm } & Partial<Reads> | { warm?: undefined } & Reads) & {
  providerIds: readonly string[]
  dataDirectory?: string
  onProgress?: (listed: boolean) => void
  inventory(providerId: string, signal: AbortSignal): Promise<Listing>
  release?(comparisonId: string): void
  onEvent(event: TrackingEvent): void
  context?: number
  concurrency?: number
  inventoryMs?: number
  reconcileMs?: number
  debounceMs?: number
  watch?: (tree: Worktree, changed: Changed) => Monitor | Promise<Monitor>
  clock?: Clock
}

const system: Clock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

// Directory watches survive atomic saves. Never recursively enumerate a checkout:
// watch the root, Git control directories and a bounded set of changed parents.
// The staggered comparison pass also covers unwatched paths and dropped events.
function monitors(directory?: string) {
  const internal = (path: string) => directory && (path === directory || path.startsWith(directory + "/"))
  let count = 0
  return async (tree: Worktree, changed: Changed): Promise<Monitor> => {
    const fixed = new Map<string, FSWatcher>(), parents = new Map<string, FSWatcher>()
    function drop(group: Map<string, FSWatcher>, path: string) {
      const handle = group.get(path)
      if (!handle) return
      group.delete(path)
      count--
      handle.close()
    }
    function add(group: Map<string, FSWatcher>, path: string, metadata = false) {
      if (internal(path) || count >= 2048 || fixed.has(path) || parents.has(path)) return
      try {
        const handle = watch(path, { persistent: false, recursive: false }, (_, file) => {
          if (file && internal(join(path, file))) return
          if (!file || (metadata ? /^(HEAD|index|packed-refs|commondir|gitdir|config|worktrees|refs)$/.test(file)
            : file === ".git" || reviewPath(file))) {
            const hint = file && !metadata && relative(root, join(path, file))
            changed(hint && reviewPath(hint) ? hint : undefined)
          }
        })
        handle.on("error", () => { if (group.get(path) === handle) drop(group, path) })
        group.set(path, handle)
        count++
      } catch { /* missing directories and watch limits use reconciliation */ }
    }
    const root = tree.root
    if (tree.provider?.id === "git") {
      const marker = join(root, ".git")
      try {
        const info = await lstat(marker)
        let admin = marker, common = marker
        if (info.isFile() && info.size <= 4096) {
          const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(marker, "utf8"))
          if (match) {
            admin = resolve(root, match[1])
            common = dirname(admin).endsWith("/worktrees") ? dirname(dirname(admin)) : admin
          }
        }
        add(fixed, admin, true)
        add(fixed, common, true)
        add(fixed, join(common, "refs/heads"))
        if (tree.branch && reviewPath(tree.branch)) add(fixed, dirname(join(common, "refs/heads", tree.branch)))
        add(fixed, join(common, "refs/remotes/origin"))
      } catch { /* a checkout may disappear during discovery */ }
    }
    add(fixed, root)
    return {
      update(files) {
        const wanted = new Set<string>()
        for (const { path } of files) {
          const parent = dirname(join(root, path))
          if (parent !== root) wanted.add(parent)
          if (wanted.size === 16) break
        }
        for (const path of parents.keys()) if (!wanted.has(path)) drop(parents, path)
        for (const path of wanted) add(parents, path)
      },
      close() {
        for (const group of [fixed, parents]) for (const path of group.keys()) drop(group, path)
      },
    }
  }
}

type Root = Scope & {
  providerId: string
  monitor?: Monitor
  controller?: AbortController
  snapshot?: string
  failures: number
  due: number
  probe: boolean
  hinted?: boolean
  paths?: Set<string>
  broad?: boolean
  suspended?: boolean
  recovery?: { attempts: number; due: number }
}
type Source = { id: string; due: number; failures: number; running: boolean }
const backoff = (failures: number) => Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6))
const identity = (tree: Worktree) => JSON.stringify([tree.provider?.id, tree.repositoryId, tree.nativeWorktreeId,
  tree.worktreeId, tree.root, tree.branch, tree.headRevision, tree.provider?.modes])

// One instance per active review scope. Consumers stage streamed values by
// generation and retain the last complete snapshot separately on transient errors.
export function createTracking(options: TrackingOptions) {
  const { onEvent, clock = system, context = 4, inventoryMs = 8_000, reconcileMs = 30_000,
    debounceMs = 180, watch: observe = monitors(options.dataDirectory) } = options
  const limit = Math.max(1, Math.min(16, Math.floor(options.concurrency || 4)))
  const sources: Source[] = [...new Set(options.providerIds)].map(id => ({ id, due: 0, failures: 0, running: false }))
  const roots = new Map<string, Root>()
  const jobs = new Set<Promise<void>>()
  const loading = new Set<Root>()
  const discovering = new Set<Source>(), changes = new Set<Root>()
  const counts = new Map<Root, { done: number; total?: number }>()
  function busy(root: Root, done = 0, total?: number) {
    const idle = !changes.size && !discovering.size
    const previous = counts.get(root)
    changes.add(root)
    counts.set(root, { done, total })
    if (idle || previous?.done !== done || previous?.total !== total)
      options.onProgress?.(previous?.total === undefined && total !== undefined && total > 0)
  }
  function settle(root: Root, cancelled = false) {
    if (cancelled) counts.delete(root)
    const active = changes.delete(root)
    if (!changes.size && !discovering.size) counts.clear()
    if (active) options.onProgress?.(false)
  }
  // Retain completed manifests until the last job in this cycle settles.
  // A queued or unlisted root makes the global denominator unknown.
  function progress(): ReviewProgress | undefined {
    if (discovering.size) return { stage: "discovering", done: 0, total: 0 }
    if (!changes.size) return
    let done = 0, total = 0
    for (const part of counts.values()) {
      if (part.total === undefined) return { stage: "indexing", done: 0, total: 0 }
      total += part.total
      done += part.done
    }
    if (total && done === total) return { stage: "finalizing", done: 0, total: 0 }
    return { stage: "indexing", done, total }
  }
  const lifetime = new AbortController()
  let mode: Mode | undefined, sequence = 0, nextProbe = 0, probes = 0
  let cancel: (() => void) | undefined
  const active = (root: Root) => !lifetime.signal.aborted && roots.get(root.tree.worktreeId) === root
  const scope = ({ tree, mode, generation }: Scope): Scope => ({ tree, mode, generation })

  function invalidate(root: Root, delay = 0) {
    if (!active(root) || root.suspended) return
    if (root.recovery && root.recovery.due > clock.now()) return
    const due = clock.now() + delay
    if (!root.probe && !root.failures && root.due !== Infinity) {
      root.due = Math.min(root.due, due)
      return
    }
    root.controller?.abort()
    root.generation = ++sequence
    root.snapshot = undefined
    if (changes.has(root)) busy(root)
    root.paths = undefined
    root.broad = false
    root.hinted = false
    root.probe = false
    root.due = due
    root.failures = 0
    onEvent({ type: "invalidate", ...scope(root) })
  }

  // A retired handle is not a missing checkout. Keep its monitor and queue
  // one fresh resolve. A short-lived replacement can expire again on the
  // first wider read, so a successful preload alone doesn't reset backoff.
  function recover(worktreeId: string) {
    const root = roots.get(worktreeId)
    if (!root || !active(root) || root.suspended) return
    const now = clock.now()
    if (root.recovery && root.recovery.due > now) return
    const attempts = root.recovery && now - root.recovery.due < 30_000 ? root.recovery.attempts + 1 : 1
    root.controller?.abort()
    root.generation = ++sequence
    root.snapshot = root.paths = undefined
    root.broad = root.hinted = root.probe = false
    root.failures = 0
    root.due = now + Math.min(8000, 200 * 2 ** Math.min(6, attempts - 1))
    root.recovery = { attempts, due: root.due }
    busy(root)
    onEvent({ type: "invalidate", ...scope(root), recovering: true })
    wake()
  }

  function remove(root: Root) {
    settle(root, true)
    roots.delete(root.tree.worktreeId)
    root.controller?.abort()
    root.monitor?.close()
    onEvent({ type: "remove", ...scope(root) })
  }

  function edit(root: Root, path?: string) {
    if (!active(root) || root.suspended) return
    if (root.snapshot && !root.failures) {
      if (!path || !reviewPath(path)) root.broad = true
      else if (!root.broad) {
        root.paths ??= new Set()
        root.paths.add(path)
        if (root.paths.size > 64) root.broad = true
      }
      root.controller?.abort()
      busy(root)
      root.hinted = true
      root.probe = true
      root.due = clock.now() + debounceMs
    } else invalidate(root, debounceMs)
    wake()
  }

  async function discover(source: Source) {
    const providerId = source.id
    let retry = false
    try {
      const { worktrees, errors = [] } = await options.inventory(providerId, lifetime.signal)
      if (lifetime.signal.aborted || source.due !== Infinity) return
      if (errors.length && errors.every(comparisonStale)) {
        retry = true
        source.failures++
        return
      }
      const mounted = new Map<string, Worktree>()
      for (const tree of worktrees) {
        if (tree.availability && tree.availability !== "available") continue
        if (tree.provider?.id !== providerId || !tree.worktreeId || !tree.repositoryId || !isAbsolute(tree.root))
          throw new Error("Invalid scoped worktree identity")
        const existing = roots.get(tree.worktreeId)
        if (existing && existing.providerId !== providerId) throw new Error("Conflicting provider ownership")
        if (mounted.has(tree.worktreeId)) throw new Error("Duplicate worktree identity")
        mounted.set(tree.worktreeId, tree)
      }
      for (const [id, root] of roots) {
        if (root.providerId !== providerId) continue
        const tree = mounted.get(id)
        // A failed listing can contain synthesized offline entries. Pause those
        // roots without treating a provider outage as a confirmed removal.
        if (!tree && errors.length) {
          root.suspended = true
          settle(root, true)
          root.controller?.abort()
          root.monitor?.close()
          root.monitor = undefined
        } else if (!tree || identity(root.tree) !== identity(tree)) remove(root)
        else if (root.suspended) {
          root.suspended = false
          root.recovery = undefined
          root.due = Infinity
          invalidate(root)
        }
      }
      onEvent({ type: "inventory", providerId, worktrees, errors })
      for (const [id, tree] of mounted) {
        if (roots.has(id) || !mode || !tree.provider!.modes.includes(mode) || lifetime.signal.aborted) continue
        const root: Root = { providerId, tree, mode, generation: 0, due: Infinity, failures: 0, probe: false }
        roots.set(id, root)
        invalidate(root)
      }
      source.failures = errors.length ? source.failures + 1 : 0
    } catch (error) {
      if (!lifetime.signal.aborted) {
        source.failures++
        if (comparisonStale(error)) retry = true
        else onEvent({ type: "error", providerId, error })
      }
    } finally {
      source.running = false
      if (retry) discovering.add(source)
      else if (source.due === Infinity) discovering.delete(source)
      source.due = Math.min(source.due, clock.now() + (source.failures ? backoff(source.failures) : inventoryMs))
    }
  }

  async function load(root: Root, signal: AbortSignal) {
    const { tree, mode, providerId } = root
    const valid = () => active(root) && !signal.aborted
    const fail = (error: unknown, path?: string) => {
      if (!valid()) return
      onEvent({ type: "error", providerId, ...scope(root), error, path })
    }
    let unpublished: string | undefined
    try {
      if (!root.monitor) {
        const monitor = await observe(tree, path => edit(root, path))
        if (!valid()) { monitor.close(); return }
        root.monitor = monitor
      }
      const { repositoryId, worktreeId } = tree
      const previous = root.probe && !root.failures ? root.snapshot : undefined
      let listing: TrackedListing | undefined, comparison: Comparison | undefined
      if (options.warm) {
        // The registry owns pagination, provider probes and its bounded patch
        // cache. Undefined means the previous snapshot is still current.
        listing = await options.warm(tree, mode, previous, signal, (done, total) => {
          if (valid()) busy(root, done, total)
        }, root.broad || !root.paths ? undefined : new Set(root.paths))
        comparison = listing?.comparison
        unpublished = comparison?.comparisonId
      } else {
        comparison = await options.resolve({ repositoryId, worktreeId, mode }, signal)
      }
      if (!valid()) return
      if (comparison && comparison.mode !== mode) throw new Error("Unexpected comparison mode")
      if (previous !== undefined && (!comparison || (!listing && comparison.snapshotId === previous))) {
        if (changes.has(root)) counts.set(root, { done: 0, total: 0 })
        root.due = clock.now() + reconcileMs
        root.failures = 0
        return
      }
      if (!comparison) throw new Error("Missing initial comparison")
      if (!changes.has(root)) busy(root)
      if (root.probe || root.failures) {
        root.generation = ++sequence
        root.probe = false
        onEvent({ type: "invalidate", ...scope(root) })
      }
      if (!valid()) return
      const { comparisonId } = comparison
      const result = listing ?? await options.files!({ comparisonId }, signal)
      if (!valid()) return
      const files = result.files.filter(file => reviewPath(file.path) && (!file.oldPath || reviewPath(file.oldPath)))
      if (!listing) busy(root, 0, files.length)
      root.monitor.update(files)
      onEvent({ type: "files", ...scope(root), comparison, files })
      unpublished = undefined
      if (listing?.error) throw new Error(listing.error)
      let failed = false
      let indexed = 0
      for (const { path } of listing ? [] : files) {
        if (!valid()) return
        try {
          const diff = await options.diff!({ comparisonId, path, context }, signal)
          if (!valid()) return
          onEvent({ type: "diff", ...scope(root), comparison, path, context, diff })
          busy(root, ++indexed, files.length)
        } catch (error) {
          if (comparisonStale(error)) throw error
          fail(error, path)
          failed = true
        }
      }
      if (!valid()) return
      if (failed) {
        root.due = clock.now() + backoff(++root.failures)
        return
      }
      root.snapshot = comparison.snapshotId
      root.probe = true
      root.failures = 0
      root.due = clock.now() + reconcileMs
      const total = counts.get(root)?.total ?? files.length
      counts.set(root, { done: total, total })
      onEvent({ type: "complete", ...scope(root), comparison })
    } catch (error) {
      if (!valid()) return
      if (comparisonStale(error)) return recover(tree.worktreeId)
      if (changes.has(root)) counts.set(root, { done: 0, total: counts.get(root)?.total })
      root.due = clock.now() + backoff(++root.failures)
      fail(error)
    } finally {
      if (valid()) {
        settle(root)
        root.paths = undefined
        root.broad = false
      }
      if (unpublished) options.release?.(unpublished)
    }
  }

  function run(job: Promise<void>) {
    jobs.add(job)
    void job.finally(() => { jobs.delete(job); wake() })
  }

  // Keep discovery independent of slow diffs. Rotate a root to the tail when
  // dispatched so a busy checkout cannot repeatedly jump ahead of its peers.
  function wake() {
    cancel?.()
    if (!mode || lifetime.signal.aborted) return
    const now = clock.now()
    let next = Infinity, scans = sources.filter(source => source.running).length
    for (const source of sources) {
      if (source.running || scans >= 2) continue
      if (source.due > now) { next = Math.min(next, source.due); continue }
      source.running = true
      source.due = Infinity
      scans++
      run(discover(source))
    }
    const running = new Map<string, number>()
    for (const root of loading) {
      running.set(root.providerId, (running.get(root.providerId) ?? 0) + 1)
    }
    for (const [id, root] of roots) {
      if (!root.suspended && root.due <= now && (!root.probe || root.hinted || root.failures) && !changes.has(root)) busy(root)
      if (loading.size >= limit) continue
      const count = running.get(root.providerId) ?? 0
      if (root.suspended || root.controller || count >= 2) continue
      const background = root.probe && !root.hinted
      // Permit two probes together for batch-capable adapters, at most four
      // periodic checks per second regardless of the size of the inventory.
      const due = background && probes >= 2 ? Math.max(root.due, nextProbe) : root.due
      if (due > now) { next = Math.min(next, due); continue }
      if (background) {
        if (now >= nextProbe) { nextProbe = now + 500; probes = 0 }
        probes++
      }
      root.hinted = false
      roots.delete(id)
      roots.set(id, root)
      loading.add(root)
      running.set(root.providerId, count + 1)
      root.due = Infinity
      root.controller = new AbortController()
      run(load(root, root.controller.signal).finally(() => {
        root.controller = undefined
        loading.delete(root)
      }))
    }
    if (!changes.size && !discovering.size) counts.clear()
    if (next !== Infinity) cancel = clock.after(Math.max(0, next - now), wake)
  }

  function setMode(value: Mode) {
    if (lifetime.signal.aborted || mode === value) return
    mode = value
    discovering.clear()
    changes.clear()
    counts.clear()
    for (const root of roots.values()) remove(root)
    for (const source of sources) { source.due = 0; discovering.add(source) }
    wake()
  }
  function refresh(worktreeId?: string, path?: string) {
    if (worktreeId === undefined) {
      counts.clear()
      changes.clear()
      for (const source of sources) { source.due = 0; discovering.add(source) }
      for (const root of roots.values()) invalidate(root)
    } else {
      const root = roots.get(worktreeId)
      if (root && path) return edit(root, path)
      if (root) invalidate(root)
    }
    wake()
  }
  function rescan() {
    for (const source of sources) if (source.id === "git" && !source.running) source.due = 0
    wake()
  }
  // A rejected registration cannot wait for the next inventory tick. Discard
  // the current job and any discovery already in flight for this provider.
  function retire(worktreeId: string) {
    const root = roots.get(worktreeId)
    if (!root || lifetime.signal.aborted) return
    remove(root)
    const source = sources.find(item => item.id === root.providerId)!
    discovering.add(source)
    source.due = 0
    wake()
  }
  async function stop() {
    lifetime.abort()
    discovering.clear()
    changes.clear()
    counts.clear()
    cancel?.()
    for (const root of roots.values()) {
      root.controller?.abort()
      root.monitor?.close()
    }
    roots.clear()
    await Promise.allSettled(jobs)
  }
  return { start: setMode, setMode, refresh, rescan, recover, retire, stop, progress }
}
