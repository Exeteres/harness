import type { ProviderMethods } from "../../shared/provider.ts"
import { ProviderError } from "./process.ts"

type Diff = ProviderMethods["comparison.diff"][1]
type Flight = { handle: string; controller: AbortController; result: Promise<Diff>; readers: number }

// The registry checks host handle identity, checkout ownership,
// registration and path membership before entry and again after each await.
export function contextCache(limit = 8 * 1024 * 1024) {
  const ready = new Map<string, { handle: string; diff: Diff; size: number }>()
  const pending = new Map<string, Flight>()
  let bytes = 0
  function drop(key: string) {
    bytes -= ready.get(key)!.size
    ready.delete(key)
  }
  function release(handle: string) {
    for (const [key, entry] of ready) if (entry.handle === handle) drop(key)
    for (const [key, job] of pending) if (job.handle === handle) {
      pending.delete(key)
      job.controller.abort(new ProviderError("COMPARISON_STALE", "Retired comparison"))
    }
  }
  async function read(handle: string, path: string, context: number, signal: AbortSignal | undefined,
    load: (signal: AbortSignal) => Promise<Diff>): Promise<Diff> {
    signal?.throwIfAborted()
    const key = JSON.stringify([handle, path, context])
    const hit = ready.get(key)
    if (hit) {
      ready.delete(key)
      ready.set(key, hit)
      return { ...hit.diff }
    }
    let job = pending.get(key)
    if (!job) {
      const controller = new AbortController()
      const result = load(controller.signal).then(diff => {
        controller.signal.throwIfAborted()
        const size = 2 * (key.length + diff.patch.length)
        if (size <= limit) {
          while (ready.size >= 128 || bytes + size > limit) drop(ready.keys().next().value!)
          ready.set(key, { handle, diff, size })
          bytes += size
        }
        return diff
      }, error => { controller.signal.throwIfAborted(); throw error }).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key)
      })
      job = { handle, controller, result, readers: 0 }
      pending.set(key, job)
    }
    job.readers++
    let cancel: () => void
    try {
      const diff = !signal ? await job.result : await new Promise<Diff>((resolve, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener("abort", cancel, { once: true })
        job!.result.then(resolve, reject)
      })
      return { ...diff }
    } finally {
      signal?.removeEventListener("abort", cancel!)
      if (!--job.readers && pending.get(key) === job) {
        pending.delete(key)
        job.controller.abort()
      }
    }
  }
  return { read, release }
}
