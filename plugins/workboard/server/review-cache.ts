import { randomUUID } from "node:crypto"
import type { Mode, ProviderFailure } from "../shared/provider.ts"
import type { Input, Output, ReviewRow } from "../shared/rpc.ts"
import { terminalComparison, type createRegistry, type ProviderError } from "./vcs/index.ts"
import { createTracking, type TrackingEvent } from "./vcs/tracking.ts"
import { comparisonStale } from "../shared/comparison.ts"

type Entry = { revision: number; row: ReviewRow }
type View = {
  prefix: string
  entries: Map<string, Entry>
  errors: Map<string, ProviderFailure[]>
  engine: ReturnType<typeof createTracking>
  activity?: string
}

// Keep the last complete listing per checkout. A new server or a retired mode
// changes the cursor namespace, so reconnects cannot skip the new inventory.
export function reviewCache(provider: ReturnType<typeof createRegistry>, providerIds: string[], dataDirectory?: string) {
  const listeners = new Set<() => void>()
  const views = new Map<Mode, View>()
  const clients = new Map<string, { mode: Mode; expires: number }>()
  const retiring = new Set<Promise<void>>()
  let revision = 0, closed = false
  let pending: ReturnType<typeof setTimeout> | undefined
  function notifyProgress(listed: boolean) {
    if (listed && !closed) queueMicrotask(() => {
      if ([...views.values()].some(view => view.engine.progress()?.total)) {
        for (const notify of listeners) notify()
      }
    })
    if (closed || pending) return
    pending = setTimeout(() => {
      pending = undefined
      for (const notify of listeners) notify()
    }, 100)
    pending.unref()
  }

  // Sample on reads and the existing notification tick, never per file. A
  // client that observed a busy page must also be woken when it becomes idle.
  function sample(view: View) {
    const progress = view.engine.progress()
    const activity = progress && `${progress.stage}:${progress.done}:${progress.total}`
    if (activity !== view.activity) { view.activity = activity; revision++ }
    return progress
  }

  function put(view: View, row: ReviewRow) {
    const id = row.tree.worktreeId
    const previous = view.entries.get(id)?.row.comparison
    if (previous && previous !== row.comparison) provider.release(previous.comparisonId)
    // Reinsertion keeps the map ordered by the last revision, without a journal of patches.
    view.entries.delete(id)
    view.entries.set(id, { revision: ++revision, row })
  }

  function activate(mode: Mode) {
    const staged = new Map<string, Extract<TrackingEvent, { type: "files" }>>()
    const generations = new Map<string, number>()
    function discard(id: string) {
      const item = staged.get(id)
      if (item) provider.release(item.comparison.comparisonId)
      staged.delete(id)
    }
    function failures(id: string, errors: ProviderFailure[]) {
      if (JSON.stringify(view.errors.get(id)) !== JSON.stringify(errors)) revision++
      view.errors.set(id, errors)
    }
    function onEvent(event: TrackingEvent) {
      if (event.type === "inventory") {
        failures(event.providerId, event.errors)
        const seen = new Set<string>()
        for (const tree of event.worktrees) {
          const id = tree.worktreeId
          seen.add(id)
          const old = view.entries.get(id)?.row
          if (old && JSON.stringify({ ...old.tree, lastSeenAt: tree.lastSeenAt }) === JSON.stringify(tree)) continue
          if (old && old.tree.root === tree.root && old.tree.repositoryId === tree.repositoryId && old.tree.provider?.id === tree.provider?.id &&
            (generations.has(id) || (event.errors.length && tree.availability !== "available"))) put(view, { ...old, tree })
          else put(view, { tree })
        }
        if (!event.errors.length) for (const [id, { row }] of view.entries) {
          if (row.tree.provider?.id === event.providerId && !seen.has(id) && row.tree.availability === "available")
            put(view, { tree: { ...row.tree, availability: "unavailable" } })
        }
        return
      }
      if (!event.tree) {
        if (event.type === "error") failures(event.providerId, [{ providerId: event.providerId, code: "UNAVAILABLE", message: String(event.error), retryable: true }])
        return
      }
      const id = event.tree.worktreeId
      const old = view.entries.get(id)?.row
      if (event.type === "invalidate" || event.type === "remove") {
        discard(id)
        if (event.type === "invalidate") {
          generations.set(id, event.generation)
          if (event.recovering && old && (old.comparison || old.error)) put(view, { tree: old.tree })
        } else {
          generations.delete(id)
          if (old?.comparison) put(view, { tree: old.tree })
        }
        return
      }
      if (event.generation !== generations.get(id) || !old || old.tree.root !== event.tree.root ||
        old.tree.repositoryId !== event.tree.repositoryId || old.tree.provider?.id !== event.tree.provider?.id) {
        if (event.type === "files") provider.release(event.comparison.comparisonId)
        return
      }
      if (event.type === "files") staged.set(id, event)
      if (event.type === "error") {
        discard(id)
        if (comparisonStale(event.error)) return view.engine.recover(id)
        const error = String(event.error)
        if (terminalComparison(event.error)) {
          if (old.comparison) view.engine.retire(id)
          if (old.comparison || old.error !== error) put(view, { tree: old.tree, error })
        } else if (old.error !== error) put(view, { ...old, error })
      }
      if (event.type === "complete") {
        const item = staged.get(id)
        if (!item || item.generation !== event.generation || item.comparison.comparisonId !== event.comparison.comparisonId) return
        staged.delete(id)
        put(view, { tree: old.tree, comparison: item.comparison, files: item.files })
      }
    }
    const engine = createTracking({ providerIds, dataDirectory, onEvent, warm: provider.warm, release: provider.release,
      onProgress: notifyProgress,
      inventory: (providerId, signal) => provider("worktree.list", { providerId }, signal) })
    const view: View = { prefix: randomUUID() + ":", entries: new Map(), errors: new Map(), engine: { ...engine, async stop() {
      await engine.stop()
      for (const id of staged.keys()) discard(id)
      for (const { row } of view.entries.values()) if (row.comparison) provider.release(row.comparison.comparisonId)
    } } }
    views.set(mode, view)
    engine.start(mode)
  }
  function retire(id: string, mode: Mode, comparisonId: string, reason: ProviderError) {
    const view = views.get(mode), old = view?.entries.get(id)?.row
    if (!view || old?.comparison?.comparisonId !== comparisonId) return
    if (comparisonStale(reason)) view.engine.recover(id)
    else {
      view.engine.retire(id)
      put(view, { tree: old.tree, error: String(reason) })
    }
  }
  provider.retired.add(retire)
  activate("all")

  function reconcile() {
    if (closed) return
    const now = Date.now()
    for (const [id, lease] of clients) if (lease.expires <= now) clients.delete(id)
    const modes = new Set([...clients.values()].map(lease => lease.mode))
    if (!modes.size) modes.add("all")
    for (const [mode, view] of views) if (!modes.has(mode)) {
      views.delete(mode)
      const done = view.engine.stop()
      retiring.add(done)
      void done.finally(() => retiring.delete(done))
    }
    for (const mode of modes) if (!views.has(mode)) activate(mode)
  }

  function track(input: Input<"track">): Output<"track"> {
    if (closed) throw new Error("Review tracking stopped")
    const { clientId, mode, after } = input
    clients.delete(clientId)
    clients.set(clientId, { mode, expires: Date.now() + 60_000 })
    if (clients.size > 256) clients.delete(clients.keys().next().value!)
    reconcile()
    const view = views.get(mode)!
    if (input.refresh) view.engine.refresh()
    else if (input.stale && view.entries.get(input.stale.worktreeId)?.row.comparison?.comparisonId === input.stale.comparisonId)
      view.engine.recover(input.stale.worktreeId)
    const progress = sample(view)
    const cursor = after?.startsWith(view.prefix) ? Number(after.slice(view.prefix.length)) : NaN
    const reset = !Number.isSafeInteger(cursor) || cursor < 0 || cursor > revision
    const rows: ReviewRow[] = []
    let next = revision, remaining = view.entries.size, size = 0
    for (const entry of view.entries.values()) {
      if (rows.length >= 100 || size >= 512 * 1024) break
      remaining--
      if (!reset && entry.revision <= cursor) continue
      rows.push(entry.row)
      size += JSON.stringify(entry.row).length
      next = entry.revision
    }
    // RPC validates the object before JSON encoding. Optional fields must be absent when idle.
    return { rows, next: view.prefix + (remaining ? next : revision), reset, more: remaining > 0, remaining, ...(progress && { progress }),
      complete: !progress && providerIds.every(id => view.errors.has(id)), errors: [...view.errors.values()].flat() }
  }

  return { track, reconcile, listeners, revision() {
      for (const view of views.values()) sample(view)
      return String(revision)
    },
    refresh(id: string, path?: string) { for (const view of views.values()) view.engine.refresh(id, path) },
    disconnect(prefix: string) {
      for (const id of clients.keys()) if (id.startsWith(prefix)) clients.delete(id)
      reconcile()
    },
    rescan() { for (const view of views.values()) view.engine.rescan() },
    async close() {
      closed = true
      clearTimeout(pending)
      provider.retired.delete(retire)
      await Promise.all([...retiring, ...[...views.values()].map(view => view.engine.stop())])
      views.clear()
    },
  }
}
