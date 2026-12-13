import { capture, delay, ResponseLimitError, TimeoutError } from "./process.ts"

export type Data = Record<string, unknown>
export type Config = { functionId: string; organizationId: string; login: string }

export class AdapterError extends Error {
  readonly retryable: boolean
  constructor(message: string, retryable: boolean, readonly code?: string) {
    super(message)
    this.retryable = retryable
  }
}

export function object(value: unknown): Data {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object")
  return value as Data
}

export function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected a string")
  return value
}

export const segment = (value: unknown) => encodeURIComponent(text(value)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// The zone currently allows one concurrent invoke. Share the slot across all
// Controller instances in this process, not across unrelated SSH operations.
let invoking = false
const waiters = new Set<() => void>()

async function acquireInvoke(signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!invoking) {
    invoking = true
    return
  }
  await new Promise<void>((resolve, reject) => {
    const enter = () => {
      waiters.delete(enter)
      signal?.removeEventListener("abort", abort)
      resolve()
    }
    const abort = () => {
      waiters.delete(enter)
      reject(signal?.reason)
    }
    waiters.add(enter)
    signal?.addEventListener("abort", abort, { once: true })
  })
}

function releaseInvoke() {
  const next = waiters.values().next().value
  if (next) next()
  else invoking = false
}

async function invoke(functionId: string, input: string, signal?: AbortSignal) {
  await acquireInvoke(signal)
  try {
    for (let attempt = 0; ; attempt++) {
      const { code, output, diagnostic } = await capture([
        "yc", "serverless", "function", "invoke", "--id", functionId, "--data-stdin",
      ], { signal, timeout: 35_000, input, allowFailure: true, stderrLimit: 8192 })
      if (code === 0) return output
      const stderr = diagnostic.toString()
      // Retry only the explicit YC pre-admission rejection, not an ambiguous
      // transport failure or an error returned by the controller function.
      if (/\bConcurrent requests zone limit \d+ exceeded\b/i.test(stderr) && /\b(?:429|ResourceExhausted)\b/i.test(stderr)) {
        if (attempt === 3) throw new AdapterError("invoke_busy: YC Workshop zone concurrency quota is full after retrying; retry the same request, preserving its original idempotency key when present, rather than creating a new job", true)
        const base = 250 * 2 ** attempt
        await delay(base + Math.random() * base, signal)
        continue
      }
      const hint = /\b(?:unauthenticated|unauthorized|permission.?denied|forbidden|invalid token)\b/i.test(stderr)
        ? "Check the personal YC profile and its permission to invoke the Workshop function"
        : /\b(?:no such host|connection refused|connection reset|i\/o timeout|network is unreachable)\b/i.test(stderr)
          ? "Check network connectivity from the OpenCode service to YC"
          : "Inspect the corresponding local YC CLI log without sharing its contents"
      throw new AdapterError(`invoke_failed: YC CLI exited with status ${code}; ${hint}`, true)
    }
  } finally {
    releaseInvoke()
  }
}

export class Controller {
  readonly functionId: string
  readonly signal?: AbortSignal
  constructor(functionId: string, signal?: AbortSignal) {
    this.functionId = functionId
    this.signal = signal
  }

  async call(method: string, route: string, options: { body?: Data; query?: Data; key?: unknown; signal?: AbortSignal | null } = {}) {
    const { body = {}, query = {}, key, signal = this.signal } = options
    const budget = AbortSignal.timeout(35_000)
    const invokeSignal = signal ? AbortSignal.any([signal, budget]) : budget
    let stdout: Buffer
    try {
      stdout = await invoke(this.functionId, JSON.stringify({
        httpMethod: method, path: "/v1" + route, queryStringParameters: query,
        headers: key ? { "Idempotency-Key": key } : {}, body: JSON.stringify(body),
      }), invokeSignal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof AdapterError) throw error
      if (budget.aborted || error instanceof TimeoutError) throw new AdapterError("invoke_timeout: Workshop invocation exceeded 35 seconds including queueing and retries", true)
      if (error instanceof ResponseLimitError) throw new AdapterError("invalid_response: Workshop controller response exceeded the local size limit", true)
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new AdapterError("invoke_failed: YC CLI is missing from the OpenCode service PATH", true)
      throw new AdapterError("invoke_failed: Could not run the YC CLI; check the OpenCode service environment", true)
    }
    let status: number, content: Data
    try {
      const response = object(JSON.parse(stdout.toString()))
      if (!Number.isInteger(response.statusCode)) throw new Error("Invalid status")
      status = response.statusCode as number
      content = object(JSON.parse(text(response.body)))
    } catch {
      throw new AdapterError("invalid_response: Invalid controller response", true)
    }
    if (status >= 200 && status < 300) {
      const expected = method === "POST" ? 202 : 200
      if (status !== expected) throw new AdapterError(`invalid_status: Expected HTTP ${expected} for Workshop ${method}`, true)
      return content
    }
    const code = typeof content.code === "string" ? content.code : "request_failed"
    throw new AdapterError(`${code}: ${content.message ?? "Workshop rejected request"}`.slice(0, 1024), content.retryable === true, code)
  }
}

// The controller authorizes ownership against the authenticated principal.
export function resourceIdentity(resource: Data, id?: string) {
  if (typeof resource.id !== "string" || !/^[a-f0-9]{32}$/.test(resource.id) || (id !== undefined && resource.id !== id)) {
    throw new Error("Workshop returned an unexpected resource identity")
  }
  return resource
}
