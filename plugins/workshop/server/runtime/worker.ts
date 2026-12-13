import { AdapterError, object, type Controller, type Data } from "./api.ts"
import { delay } from "./process.ts"

export async function workerSsh(api: Controller, signal: AbortSignal): Promise<Data> {
  try {
    return object((await api.call("GET", "/worker/ssh", { signal })).ssh)
  } catch (error) {
    if (!(error instanceof AdapterError) || error.code !== "worker_unavailable") throw error
  }
  const budget = AbortSignal.timeout(300_000)
  const wake = AbortSignal.any([signal, budget])
  try {
    while (true) {
      wake.throwIfAborted()
      try {
        const result = await api.call("PUT", "/worker/advance", { signal: wake })
        if (result.status === "ready") return object(result.ssh)
        if (!["pending", "bootstrapping", "unreachable"].includes(String(result.status))) {
          throw new AdapterError("worker_unavailable: Workshop worker could not be prepared", true)
        }
      } catch (error) {
        if (!(error instanceof AdapterError) || error.code !== "busy" || !error.retryable) throw error
      }
      await delay(1000, wake)
    }
  } catch (error) {
    signal.throwIfAborted()
    if (budget.aborted) throw new AdapterError("worker_start_timeout: Workshop worker did not become ready within five minutes", true)
    throw error
  }
}
