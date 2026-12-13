import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"

export const delay = (ms: number, signal?: AbortSignal) => sleep(ms, undefined, { signal })
export class TimeoutError extends Error {}
export class ConnectionError extends Error {}
export class ResponseLimitError extends Error {}

export function start(argv: string[], options: SpawnOptions = {}) {
  const child = spawn(argv[0], argv.slice(1), { stdio: "ignore", ...options })
  let done = false
  const closed = new Promise<number>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => {
      done = true
      resolve(code ?? (signal === "SIGTERM" ? 143 : 137))
    })
  })
  void closed.catch(() => {})
  return { child, closed, get done() { return done } }
}

export async function stop(proc: ReturnType<typeof start>) {
  if (!proc.done) proc.child.kill("SIGTERM")
  const timer = setTimeout(() => { if (!proc.done) proc.child.kill("SIGKILL") }, 3000)
  try { await proc.closed } catch { /* spawn failure */ } finally { clearTimeout(timer) }
}

export async function capture(argv: string[], options: {
  signal?: AbortSignal; timeout: number; input?: string | Buffer; limit?: number;
  env?: NodeJS.ProcessEnv; allowFailure?: boolean; discard?: boolean; stderrLimit?: number;
  onDiagnostic?: (chunk: Buffer) => void;
}) {
  const { signal, timeout, input, limit = 1024 * 1024, env, allowFailure, discard, stderrLimit = 0 } = options
  signal?.throwIfAborted()
  const diagnostic = Buffer.alloc(stderrLimit)
  let diagnosticSize = 0
  const proc = start(argv, { env, stdio: [input === undefined ? "ignore" : "pipe", discard ? "ignore" : "pipe", stderrLimit ? "pipe" : "ignore"] })
  proc.child.stderr?.on("data", (chunk: Buffer) => {
    diagnosticSize += chunk.copy(diagnostic, diagnosticSize, 0, Math.min(chunk.length, stderrLimit - diagnosticSize))
    options.onDiagnostic?.(chunk)
  })
  const chunks: Buffer[] = []
  let size = 0
  let rejectFailure: (error: unknown) => void = () => {}
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject })
  const abort = () => rejectFailure(signal?.reason)
  signal?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => rejectFailure(new TimeoutError(`${argv[0]} timed out`)), timeout)
  proc.child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length
    if (size > limit) rejectFailure(new ResponseLimitError(`${argv[0]} exceeded its response limit`))
    else chunks.push(chunk)
  })
  proc.child.stdin?.on("error", () => {})
  proc.child.stdin?.end(input)
  try {
    const code = await Promise.race([proc.closed, failure])
    signal?.throwIfAborted()
    if (code && !allowFailure) throw new Error(`${argv[0]} exited with status ${code}`)
    return { code, output: Buffer.concat(chunks), diagnostic: diagnostic.subarray(0, diagnosticSize) }
  } finally {
    signal?.removeEventListener("abort", abort)
    clearTimeout(timer)
    await stop(proc)
  }
}

export function running(child: ChildProcess) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null
}
