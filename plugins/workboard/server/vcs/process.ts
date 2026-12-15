const providerError = Symbol.for("workboard.provider.error")

export class ProviderError extends Error {
  // A location can receive an error created by the shared review service's
  // module graph rather than its own copy of this constructor.
  readonly [providerError] = true
  static [Symbol.hasInstance](value: unknown): value is ProviderError {
    return value instanceof Error && providerError in value
  }
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = code === "TIMEOUT" || code === "TRANSPORT_ERROR",
    readonly providerId?: string,
  ) {
    super(message)
  }
}

export type Limits = {
  timeoutMs?: number
  maxBytes?: number
  diagnostics?: (message: string) => void
}

type Options = Limits & {
  signal?: AbortSignal
  stdin?: string
  env?: Record<string, string>
  inheritEnv?: boolean
  accept?: number[]
  consume?: (chunk: Uint8Array) => void
}

export async function run(argv: string[], options: Options = {}) {
  const { signal, timeoutMs = 30_000, maxBytes = 16 * 1024 * 1024 } = options
  signal?.throwIfAborted()
  const child = Bun.spawn(argv, {
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: options.inheritEnv === false ? options.env : { ...process.env, ...options.env },
  })
  let bytes = 0
  async function read(stream: ReadableStream<Uint8Array>) {
    const chunks: Uint8Array[] = []
    for await (const chunk of stream) {
      if (stream === child.stdout && options.consume) { options.consume(chunk); continue }
      bytes += chunk.length
      if (bytes > maxBytes) throw new ProviderError("OUTPUT_LIMIT", "Provider output limit exceeded")
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString("utf8")
  }
  const stopped = Promise.withResolvers<never>()
  const abort = () => stopped.reject(signal!.reason)
  signal?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => stopped.reject(new ProviderError("TIMEOUT", "Provider timed out")), timeoutMs)
  try {
    const [stdout, stderr, status] = await Promise.race([
      Promise.all([read(child.stdout), read(child.stderr), child.exited]),
      stopped.promise,
    ])
    if (stderr && !options.accept?.includes(status)) options.diagnostics?.(stderr)
    if (status !== 0 && !options.accept?.includes(status)) {
      throw new ProviderError("TRANSPORT_ERROR", `Provider exited with status ${status}`)
    }
    return { stdout, status }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    if (child.exitCode === null) child.kill("SIGKILL")
  }
}
