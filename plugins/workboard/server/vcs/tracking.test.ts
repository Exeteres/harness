import { expect, test } from "bun:test"
import { setImmediate } from "node:timers/promises"
import type { ChangedFile, Comparison, Worktree } from "../../shared/provider.ts"
import { createTracking, type TrackingEvent, type TrackingOptions } from "./tracking.ts"

function tree(id: string, providerId = "one"): Worktree {
  return {
    worktreeId: id, nativeWorktreeId: "same", repositoryId: `repo-${id}`, root: `/fixtures/${id}`,
    availability: "available", provider: { id: providerId, name: "Example", modes: ["working", "branch"] },
  }
}

function fixture(initial: Worktree[], overrides: Partial<TrackingOptions> = {}) {
  let now = 0, handle = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const calls: string[] = [], events: TrackingEvent[] = []
  const watches = new Map<string, (path?: string) => void>()
  const state = { trees: initial, snapshot: "first", paths: ["src/a.ts", "b.ts"] }
  const clock = {
    now: () => now,
    after(ms: number, run: () => void) {
      const key = ++handle
      timers.set(key, { at: now + ms, run })
      return () => timers.delete(key)
    },
  }
  async function advance(ms = 0) {
    const end = now + ms
    await setImmediate()
    while (timers.size) {
      const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (timer.at > end) break
      timers.delete(key)
      now = timer.at
      timer.run()
      await setImmediate()
    }
    now = end
  }
  const tracker = createTracking({
    clock, providerIds: [...new Set(initial.map(t => t.provider!.id))],
    async inventory(id) { return { worktrees: state.trees.filter(t => t.provider!.id === id) } },
    async resolve({ worktreeId, mode }) {
      calls.push(worktreeId)
      return { mode, snapshotId: state.snapshot, comparisonId: `${worktreeId}:${state.snapshot}`, baseRevision: null, headRevision: null }
    },
    async files() { return { files: state.paths.map((path): ChangedFile => ({ path, status: "modified" })) } },
    async diff({ comparisonId, path, context }) { return { patch: `${comparisonId}:${path}:${context}` } },
    watch(t, changed) {
      watches.set(t.root, changed)
      return { update() {}, close() { watches.delete(t.root) } }
    },
    onEvent(event) { events.push(event) },
    ...overrides,
  })
  tracker.start("working")
  return { tracker, state, events, watches, calls, advance, timers,
    complete: () => events.filter(e => e.type === "complete"),
    patches: () => events.filter(e => e.type === "diff").map(e => e.diff.patch),
  }
}

test("discovery does not restart global progress when a late provider reports its mounted roots", async () => {
  const late = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const mounted = [tree("a"), tree("b"), tree("c")]
  const f = fixture([...mounted, tree("other", "two")], {
    concurrency: 1,
    async inventory(id) {
      if (id === "two") { await late.promise; return { worktrees: [tree("other", "two")] } }
      return { worktrees: [...mounted, { ...tree("offline"), availability: "unavailable" }] }
    },
    async files({ comparisonId }) {
      if (comparisonId.startsWith("b:")) await finish.promise
      return { files: [] }
    },
  })
  expect(f.tracker.progress()).toEqual({ stage: "discovering", done: 0, total: 0 })
  await f.advance()
  expect(f.tracker.progress()).toEqual({ stage: "discovering", done: 0, total: 0 })
  late.resolve()
  await f.advance()
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 0 })
  finish.resolve()
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  await f.tracker.stop()
})

test("one denominator spans slow pages, a queued root, deduplicated edits and periodic reconciliation", async () => {
  const wait = Promise.withResolvers<void>(), probe = Promise.withResolvers<void>(), edit = Promise.withResolvers<void>()
  const updates: string[][] = []
  let edited = false
  const f = fixture([tree("a"), tree("b"), tree("c")], { concurrency: 1, reconcileMs: 2000,
    async warm(t, mode, previous, signal, progress, paths) {
      if (paths) { updates.push([...paths]); edited = true; progress?.(0, 1); await edit.promise }
      else if (previous) {
        if (t.worktreeId !== "b") return
        progress?.(0, 1)
        await probe.promise
      } else if (t.worktreeId === "b") {
        progress?.(65, 130)
        await wait.promise
      }
      signal.throwIfAborted()
      return { files: [], comparison: { mode, comparisonId: t.worktreeId, snapshotId: edited ? "second" : "first",
        baseRevision: null, headRevision: null } }
    },
  })
  await f.advance()
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 0 })
  wait.resolve()
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  for (const path of ["a", "a", "b"]) f.watches.get("/fixtures/a")!(path)
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 0 })
  await f.advance(180)
  expect(updates).toEqual([["a", "b"]])
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 1 })
  edit.resolve()
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  await f.advance(1820)
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 1 })
  probe.resolve()
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  await f.tracker.stop()
})

test("uneven cross-provider manifests count actual indexed files, not roots or pages", async () => {
  const list = Promise.withResolvers<void>(), page = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const sizes = [1, 1, 7, 39, 320, 740]
  const trees = sizes.map((_, i) => tree(String(i), i < 3 ? "one" : "two"))
  const f = fixture([...trees, { ...tree("offline"), availability: "unavailable" }], {
    async warm(t, mode, _, signal, progress) {
      const total = sizes[Number(t.worktreeId)]
      if (total === 740) {
        await list.promise
        progress?.(0, total)
        await page.promise
        progress?.(64, total)
        await finish.promise
      }
      signal.throwIfAborted()
      return { files: Array.from({ length: total }, (_, i) => ({ path: String(i), status: "added" as const })),
        comparison: { mode, comparisonId: t.worktreeId, snapshotId: "s", baseRevision: null, headRevision: null } }
    },
  })
  await f.advance()
  expect(f.complete()).toHaveLength(5)
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 0 })
  list.resolve()
  await f.advance()
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 368, total: 1108 })
  page.resolve()
  await f.advance()
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 432, total: 1108 })
  finish.resolve()
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  await f.tracker.stop()
})

test("a failed read settles before backoff; a retry is active only until cancelled", async () => {
  let attempts = 0
  const retry = Promise.withResolvers<void>()
  const f = fixture([tree("a")], { async files() {
    if (!attempts++) throw new Error("transient")
    await retry.promise
    return { files: [] }
  } })
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  await f.advance(1000)
  expect(f.tracker.progress()).toEqual({ stage: "indexing", done: 0, total: 0 })
  f.state.trees = []
  f.tracker.setMode("branch")
  await f.advance()
  expect(f.tracker.progress()).toBeUndefined()
  retry.resolve()
  await f.tracker.stop()
  expect(f.tracker.progress()).toBeUndefined()
})

test("preloads every mounted checkout without expansion and tracks membership in a large inventory", async () => {
  const trees = Array.from({ length: 1095 }, (_, i) => tree(String(i)))
  for (const t of trees.slice(2)) t.availability = "unavailable"
  const f = fixture(trees)
  await f.advance()
  expect(f.calls).toEqual(["0", "1"])
  expect(f.watches.size).toBe(2)
  expect(f.patches().sort()).toEqual(["0:first:b.ts:4", "0:first:src/a.ts:4", "1:first:b.ts:4", "1:first:src/a.ts:4"])
  const retired = f.watches.get(trees[0].root)!
  f.state.trees = [{ ...trees[0], availability: "missing" }, trees[1], tree("2")]
  await f.advance(8000)
  retired()
  expect([...f.watches.keys()].sort()).toEqual([trees[1].root, trees[2].root])
  f.state.trees = [tree("0"), tree("1")]
  await f.advance(8000)
  expect(f.calls).toEqual(["0", "1", "2", "0"])
  expect(f.events.filter(e => e.type === "remove").length).toBe(2)
  await f.tracker.stop()
  expect(f.watches.size + f.timers.size).toBe(0)
})

test("coalesces edits and reconciles new and deleted paths even without a watch event", async () => {
  const f = fixture([tree("a")], { reconcileMs: 1000 })
  await f.advance()
  const dirty = f.watches.get("/fixtures/a")!
  f.state.snapshot = "edit"
  for (let i = 0; i < 100; i++) dirty()
  await f.advance(179)
  expect(f.calls.length).toBe(1)
  await f.advance(1)
  expect(f.patches().slice(-2)).toEqual(["a:edit:src/a.ts:4", "a:edit:b.ts:4"])
  await f.advance(1000)
  expect(f.calls.length).toBe(3)
  expect(f.complete()).toHaveLength(2)
  f.state.paths = ["new/deep/file"]
  f.state.snapshot = "added"
  await f.advance(1000)
  expect(f.patches().at(-1)).toBe("a:added:new/deep/file:4")
  f.state.paths = []
  f.state.snapshot = "clean"
  await f.advance(1000)
  expect(f.complete().at(-1)?.comparison.snapshotId).toBe("clean")
  expect(f.events.filter(e => e.type === "files").at(-1)?.files).toEqual([])
  await f.tracker.stop()
})

test("retired loads never publish after an edit, replacement, mode switch or stop", async () => {
  const requests: { signal: AbortSignal; release: () => void }[] = []
  const f = fixture([tree("a")], {
    diff(_, signal) {
      return new Promise(resolve => requests.push({ signal, release: () => resolve({ patch: "obsolete" }) }))
    },
  })
  await f.advance()
  f.watches.get("/fixtures/a")!()
  expect(requests[0].signal.aborted).toBe(true)
  requests[0].release()
  await f.advance(180)
  f.state.trees = [{ ...tree("a"), root: "/replacement", nativeWorktreeId: "new" }]
  await f.advance(8000)
  expect(requests[1].signal.aborted).toBe(true)
  requests[1].release()
  f.tracker.setMode("branch")
  await f.advance()
  expect(requests[2].signal.aborted).toBe(true)
  requests[2].release()
  expect(f.events.filter(e => e.type === "files").at(-1)?.mode).toBe("branch")
  const count = f.events.length
  const stopping = f.tracker.stop()
  expect(requests[3].signal.aborted).toBe(true)
  requests[3].release()
  await stopping
  await f.advance(90000)
  expect(f.events).toHaveLength(count)
  expect(f.patches()).toEqual([])
  expect(f.watches.size + f.timers.size).toBe(0)
})

test("limits active work globally and per provider, including aborted jobs still draining", async () => {
  const pending: (() => void)[] = []
  const trees = ["one", "two", "three"].flatMap(id => [1, 2, 3].map(n => tree(id + n, id)))
  const f = fixture(trees, {
    resolve({ worktreeId, mode }) {
      return new Promise<Comparison>(resolve => pending.push(() => resolve({ mode, comparisonId: worktreeId,
        snapshotId: "s", baseRevision: null, headRevision: null })))
    },
  })
  await f.advance()
  expect(pending.length).toBe(4)
  expect([...f.watches.keys()].filter(k => k.includes("one"))).toHaveLength(2)
  f.tracker.setMode("branch")
  await f.advance()
  expect(pending.length).toBe(4)
  for (let i = 0; i < 13; i++) {
    pending.shift()!()
    await f.advance()
    expect(pending.length).toBeLessThanOrEqual(4)
  }
  expect(f.complete()).toHaveLength(9)
  expect(f.complete().every(e => e.mode === "branch")).toBe(true)
  await f.tracker.stop()
})

test("scoped inventory failures pause uncertain roots without reporting a removal", async () => {
  let failed = false
  const f = fixture([tree("a"), tree("b", "two")], {
    async inventory(id) {
      if (id === "two") return { worktrees: [tree("b", id)] }
      if (failed) return { worktrees: [{ ...tree("a"), availability: "unavailable" }],
        errors: [{ providerId: id, code: "TIMEOUT", retryable: true, message: "timeout" }] }
      return { worktrees: [tree("a")] }
    },
  })
  await f.advance()
  failed = true
  await f.advance(8000)
  expect([...f.watches.keys()]).toEqual(["/fixtures/b"])
  f.tracker.refresh("b")
  await f.advance()
  failed = false
  await f.advance(1000)
  expect(f.events.some(e => e.type === "remove")).toBe(false)
  expect(f.calls.slice(-2)).toEqual(["b", "a"])
  await f.tracker.stop()
})

test("uses the registry's atomic loader, retries partial results and skips unchanged snapshots", async () => {
  let incomplete = true
  const previous: (string | undefined)[] = []
  const f = fixture([tree("a"), tree("b", "two")], {
    async warm(t, mode, snapshot) {
      previous.push(snapshot)
      if (snapshot === "loaded") return
      return {
        comparison: { mode, snapshotId: "loaded", comparisonId: t.worktreeId, baseRevision: null, headRevision: null },
        files: [{ path: "file", status: "modified" }],
        error: incomplete && t.worktreeId === "a" ? "incomplete" : undefined,
      }
    },
  })
  await f.advance()
  expect(f.complete().map(e => e.tree.worktreeId)).toEqual(["b"])
  expect(f.calls).toEqual([])
  const failed = f.events.find(e => e.type === "error")!
  incomplete = false
  await f.advance(1000)
  expect(f.complete().at(-1)?.generation).not.toBe(failed.generation)
  f.watches.get("/fixtures/a")!()
  await f.advance(180)
  expect(previous).toEqual([undefined, undefined, undefined, "loaded"])
  expect(f.complete()).toHaveLength(2)
  await f.tracker.stop()
})

test("unmount aborts a pending batch and releases its late handle without publication", async () => {
  const delayed = Promise.withResolvers<void>()
  const released: string[] = []
  let aborted = false
  const f = fixture([tree("a")], {
    async warm(_, mode, __, signal) {
      signal.addEventListener("abort", () => { aborted = true })
      await delayed.promise
      return { comparison: { mode, snapshotId: "old", comparisonId: "late", baseRevision: null, headRevision: null }, files: [] }
    },
    release(id) { released.push(id) },
  })
  await f.advance()
  f.state.trees = []
  await f.advance(8000)
  expect(aborted).toBe(true)
  delayed.resolve()
  await f.advance()
  expect(released).toEqual(["late"])
  expect(f.events.some(e => e.type === "files")).toBe(false)
  await f.tracker.stop()
})

test("a failed file cannot starve the rest of the checkout or publish a complete snapshot", async () => {
  let fail = true
  const f = fixture([tree("a")], {
    async diff({ path }) {
      if (fail && path === "src/a.ts") throw new Error("unavailable")
      return { patch: path }
    },
  })
  await f.advance()
  expect(f.complete()).toHaveLength(0)
  expect(f.patches()).toEqual(["b.ts"])
  fail = false
  await f.advance(1000)
  expect(f.complete()).toHaveLength(1)
  expect(f.patches().slice(-2)).toEqual(["src/a.ts", "b.ts"])
  await f.tracker.stop()
})

test("fallback probes are paced and unsupported modes never start indexing", async () => {
  const trees = Array.from({ length: 8 }, (_, i) => tree(String(i)))
  trees[0].provider!.modes = ["branch"]
  const f = fixture(trees)
  await f.advance()
  expect(f.calls).toHaveLength(7)
  await f.advance(30000)
  expect(f.calls).toHaveLength(9)
  await f.advance(999)
  expect(f.calls).toHaveLength(11)
  await f.advance(501)
  expect(f.calls.slice(7).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7"])
  expect(f.complete()).toHaveLength(7)
  await f.tracker.stop()
})

test("obsolete inventory cannot revive a retired checkout or publish after shutdown", async () => {
  const pending = Promise.withResolvers<{ worktrees: Worktree[] }>()
  let aborted = false
  const f = fixture([tree("a")], {
    inventory(_, signal) {
      signal.addEventListener("abort", () => { aborted = true })
      return pending.promise
    },
  })
  const stopping = f.tracker.stop()
  expect(aborted).toBe(true)
  pending.resolve({ worktrees: [tree("a")] })
  await stopping
  expect(f.events).toEqual([])
  expect(f.timers.size).toBe(0)
})

test("stale reads and watcher bursts converge per checkout with bounded backoff", async () => {
  const a = tree("a"), b = tree("b")
  let failures = 8
  const f = fixture([a, b], {
    async diff({ comparisonId }) {
      if (comparisonId.startsWith("a:") && failures-- > 0) throw Object.assign(new Error("expired"), { code: "COMPARISON_STALE" })
      return { patch: comparisonId }
    }, reconcileMs: 120000,
  })
  await f.advance()
  expect(f.complete().map(e => e.tree.worktreeId)).toEqual(["b"])
  for (const ms of [200, 400, 800, 1600, 3200, 6400, 8000, 8000]) {
    const count = f.calls.length
    f.watches.get(a.root)!("src/a.ts")
    f.tracker.recover("a")
    await f.advance(ms - 1)
    expect(f.calls).toHaveLength(count)
    await f.advance(1)
    expect(f.calls).toHaveLength(count + 1)
  }
  expect(f.events.filter(e => e.type === "error")).toEqual([])
  expect(f.complete().map(e => e.tree.worktreeId)).toEqual(["b", "a"])
  expect(f.tracker.progress()).toBeUndefined()
  await f.tracker.stop()
})
