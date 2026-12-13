import { randomUUID } from "node:crypto"
import { mkdtemp, open, type FileHandle } from "node:fs/promises"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { AdapterError, Controller, object, resourceIdentity, segment, text, type Config, type Data } from "./api.ts"
import { buildTimings, outputLimit, positive, renew, strings, terminal } from "./build.ts"
import { previewStderr } from "./preview-errors.ts"
import { capture, ConnectionError, delay, running, start, stop, TimeoutError } from "./process.ts"
import { exists, remove, stateDirectory } from "./source.ts"
import { connect, shellJoin, type Connection } from "./ssh.ts"

const budget = 32 * 1024 * 1024
const deviceCommands = new Set(["shell", "exec-out", "logcat", "install", "install-multiple", "uninstall", "push", "pull", "get-state", "get-serialno", "dumpsys"])

async function read(file: FileHandle, length: number, position = 0) {
  const buffer = Buffer.allocUnsafe(length)
  let size = 0
  while (size < length) {
    const { bytesRead } = await file.read(buffer, size, length - size, position + size)
    if (!bytesRead) break
    size += bytesRead
  }
  return buffer.subarray(0, size)
}

export async function adbResult(stdout: FileHandle, stderr: FileHandle, exitCode: number, overflow = false) {
  const data = await read(stdout, outputLimit + 1), err = await read(stderr, outputLimit + 1)
  const result = { exitCode, stdout: "", stderr: err.subarray(0, outputLimit).toString(), truncated: overflow || err.length > outputLimit }
  let binary: boolean
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    binary = /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoder.decode(data, { stream: data.length > outputLimit }))
  } catch { binary = true }
  if (!binary) return { ...result, stdout: data.subarray(0, outputLimit).toString(), truncated: result.truncated || data.length > outputLimit }
  const file = join(await stateDirectory(), `adb-${randomUUID()}.bin`)
  const out = await open(file, "wx", 0o600)
  try {
    for (let position = 0; position < budget;) {
      const chunk = await read(stdout, Math.min(1024 * 1024, budget - position), position)
      if (!chunk.length) break
      await out.writeFile(chunk)
      position += chunk.length
    }
  } catch (error) {
    await remove(file)
    throw error
  } finally { await out.close() }
  return { ...result, file, truncated: result.truncated || (await stdout.stat()).size > budget }
}

async function withAdb<T>(connection: Connection, adb: string, use: (env: NodeJS.ProcessEnv, directory: string) => Promise<T>, onStart: () => void) {
  onStart()
  const { signal, endpoint } = connection
  if (!endpoint) throw new Error("Workshop did not supply an Android tunnel")
  const directory = await mkdtemp("/tmp/ws-adb-")
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ADB_") && !["ANDROID_SERIAL", "ANDROID_ADB_SERVER_PORT", "ANDROID_ADB_SERVER_ADDRESS"].includes(name)))
    const socket = join(directory, "adb")
    env.ADB_SERVER_SOCKET = `localfilesystem:${socket}`
    env.ADB = adb
    signal.throwIfAborted()
    const server = start([adb, "-L", env.ADB_SERVER_SOCKET, "nodaemon", "server"], { env })
    try {
      const deadline = performance.now() + 60_000
      while (running(server.child) && connection.alive && performance.now() < deadline) {
        if (await exists(socket)) {
          await capture([adb, "connect", endpoint], { signal, env, timeout: 8000, allowFailure: true })
          const devices = await capture([adb, "devices"], { signal, env, timeout: 5000, allowFailure: true })
          const targets = devices.output.toString().split(/\r?\n/).slice(1).filter((line) => line.trim()).map((line) => line.trim().split(/\s+/))
          if (!devices.code && targets.length === 1 && targets[0][0] === endpoint && targets[0][1] === "device") return await use(env, directory)
        }
        await delay(1000, signal)
      }
      throw new ConnectionError("ADB could not verify the leased device through Workshop SSH")
    } finally { await stop(server) }
  } finally { await remove(directory) }
}

type AdbUse = (env: NodeJS.ProcessEnv, directory: string, connection: Connection, heartbeat: () => Promise<void>, lease: Data) => Promise<Data | undefined>

export function adbPool(lifetime?: AbortSignal) {
  type Entry = { stop: AbortController; ready: Promise<Parameters<AdbUse>>; users: number; timer?: ReturnType<typeof setTimeout> }
  const entries = new Map<string, Entry>()
  lifetime?.addEventListener("abort", () => { for (const entry of entries.values()) entry.stop.abort() }, { once: true })
  return async (config: Config, job: Data, adb: string, signal: AbortSignal, stage: (value: string) => void) => {
    const key = JSON.stringify([config.functionId, config.organizationId, config.login, job.device, job.screen ?? null])
    let entry = entries.get(key)
    if (!entry) {
      const stop = new AbortController(), ready = Promise.withResolvers<Parameters<AdbUse>>()
      const current: Entry = { stop, ready: ready.promise, users: 0 }
      entries.set(key, current)
      void runAndroid(new Controller(config.functionId, stop.signal), config, job, false, stop.signal, adb, stage,
        async (...connection) => {
          ready.resolve(connection)
          try {
            while (connection[2].alive) {
              await delay(10_000, stop.signal)
              if (connection[2].alive) await connection[3]()
            }
            return {}
          } finally {
            stop.abort()
          }
        }).catch(ready.reject).finally(() => {
          clearTimeout(current.timer)
          if (entries.get(key) === current) entries.delete(key)
          stop.abort()
        })
      entry = current
    }
    clearTimeout(entry.timer)
    entry.users++
    const cancelled = Promise.withResolvers<never>()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      signal.throwIfAborted()
      const [env, directory, connection] = await Promise.race([entry.ready, cancelled.promise])
      const commandSignal = AbortSignal.any([signal, entry.stop.signal])
      commandSignal.throwIfAborted()
      if (!connection.alive) throw new ConnectionError("Workshop ADB connection closed before dispatch")
      const result = await runAdbCommand(env, directory, connection, adb, strings(job.args), text(job.device), false, commandSignal, async () => {}, stage, () => {})
      if (!result) throw new ConnectionError("Workshop ADB connection closed")
      return result
    } finally {
      signal.removeEventListener("abort", abort)
      if (--entry.users === 0 && entries.get(key) === entry) {
        entry.timer = setTimeout(() => entry.stop.abort(), 300_000)
        entry.timer.unref()
      }
    }
  }
}

export async function android(api: Controller, config: Config, job: Data, preview: boolean, signal: AbortSignal, adb: string, pool?: ReturnType<typeof adbPool>) {
  if (preview) return runAndroid(api, config, job, true, signal, adb)
  const timeout = positive(job.timeoutSeconds ?? 60) * 1000
  if (timeout > 300_000) throw new Error("ADB timeout must be between 1 and 300 seconds")
  if (pool) {
    if (!deviceCommands.has(strings(job.args)[0])) throw new Error("Expected a device-scoped ADB subcommand")
    return withAdbDeadline(300_000, signal, (deadlineSignal, stage) => pool(config, job, adb, deadlineSignal, stage), timeout)
  }
  return withAdbDeadline(300_000, signal, (deadlineSignal, stage) =>
    runAndroid(new Controller(config.functionId, deadlineSignal), config, job, false, deadlineSignal, adb, stage), timeout)
}

export async function withAdbDeadline(timeout: number, caller: AbortSignal, run: (signal: AbortSignal, stage: (value: string) => void) => Promise<Data>, executionTimeout?: number) {
  caller.throwIfAborted()
  const controller = new AbortController()
  const signal = AbortSignal.any([caller, controller.signal])
  let stage = "creating the Android lease"
  let deadline = performance.now() + timeout
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    const remaining = deadline - performance.now()
    if (remaining <= 0) controller.abort()
    else timer = setTimeout(arm, Math.min(Math.ceil(remaining), 2_147_483_647))
  }
  let onAbort!: () => void
  const stopWaiting = new Promise<Data>((resolve, reject) => {
    onAbort = () => {
      if (caller.aborted) reject(caller.reason)
      else resolve({ exitCode: 124, stdout: "", stderr: `Android ADB timed out while ${stage}`, truncated: false })
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
  arm()
  try {
    // The losing operation still owns its finally block, including a late lease response.
    return await Promise.race([stopWaiting, run(signal, (value) => {
      stage = value
      if (value === "running the ADB command" && executionTimeout !== undefined && !signal.aborted) {
        deadline = performance.now() + executionTimeout
        executionTimeout = undefined
        clearTimeout(timer)
        arm()
      }
    })])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}

export async function androidInstall(api: Controller, config: Config, job: Data, signal: AbortSignal, adb: string, progress?: (status: string) => void) {
  const ref = object(job.artifactRef), taskId = text(ref.taskId), path = text(ref.path), digest = text(job.sha256)
  if (!/^[a-f0-9]{32}$/.test(taskId) || !/^[a-f0-9]{64}$/.test(digest) || !path.endsWith(".apk") || path.includes("\0") || path.split("/").some(part => ["", ".", ".."].includes(part))) {
    throw new Error("Expected task ID, workspace-relative APK path, and SHA-256")
  }
  const seconds = positive(job.timeoutSeconds ?? 300)
  if (seconds > 300) throw new Error("Installation timeout must not exceed 300 seconds")
  const task = resourceIdentity(await api.call("GET", `/tasks/${taskId}`), taskId)
  if (task.state !== "succeeded") throw new Error("APK source task has not succeeded")
  const helper = "/usr/local/lib/workshop/android-install.py"
  progress?.("checking APK readability before requesting an Android lease")
  await connect(config, object(task.ssh), signal, async connection => {
    const checked = await connection.shell(shellJoin([helper, "--check", taskId, path]), undefined, 15, signal)
    if (checked.exitCode !== 0) throw new Error(`Could not check APK ${path}: ${checked.stderr}`)
    const result = object(JSON.parse(checked.stdout))
    if (result.exitCode !== 0) throw new Error(`APK ${path}: ${result.stderr}`)
  })
  return withAdbDeadline(300_000, signal, (setup, stage) =>
    runAndroid(new Controller(config.functionId, setup), config, { ...job, args: ["get-state"] }, false, setup, adb, stage,
      async (_env, _dir, connection, _renew, lease) => {
        if (object(task.ssh).generation !== object(lease.ssh).generation) throw new Error("APK workspace belongs to a different worker generation")
        const host = text(object(lease.adbTarget).privateHost)
        stage("running the ADB command")
        let pending = ""
        const result = await connection.shell(shellJoin([helper, taskId, path, digest, host, String(seconds)]), undefined, seconds + 10, setup, chunk => {
          const lines = (pending + chunk.toString()).split("\n")
          pending = (lines.pop() ?? "").slice(-128)
          for (const line of lines) {
            const phase = /^workshop-apk:(verify|connect|transfer|install)$/.exec(line)?.[1]
            if (phase) progress?.(phase)
          }
        })
        if (result.exitCode !== 0) return { ...result, phase: "worker-install" }
        const installed = object(JSON.parse(result.stdout))
        return { ...installed, taskId, phaseAt: task.phaseAt, timingsMs: { ...buildTimings(task), ...object(installed.timingsMs ?? {}) } }
      }), (seconds + 15) * 1000)
}

async function runAndroid(api: Controller, config: Config, job: Data, preview: boolean, signal: AbortSignal, adb: string, stage = (_value: string) => {}, serve?: AdbUse) {
  const name = text(job.device)
  if (!/^[a-z][a-z0-9-]{0,31}$(?![\s\S])/.test(name)) throw new Error("Invalid Workshop Android name")
  const body: Data = { sessionId: job.sessionId, purpose: preview ? "preview" : "adb" }
  if (job.screen !== undefined) {
    const screen = object(job.screen)
    if (!("width" in screen) || !("height" in screen) || Object.keys(screen).some((key) => !["width", "height", "densityDpi"].includes(key))) throw new Error("Invalid screen dimensions")
    body.screen = Object.fromEntries(Object.entries(screen).map(([key, value]) => [key, positive(value)]))
  }
  const args = strings(job.args ?? [])
  if (!preview && !deviceCommands.has(args[0])) throw new Error("Expected a device-scoped ADB subcommand (not server, transport, or forwarding management)")
  // Let lease creation finish if the tool is cancelled after submission so finally can release it.
  signal.throwIfAborted()
  let lease = resourceIdentity(await new Controller(config.functionId).call("POST", `/android/${segment(name)}/leases`, { key: job.key, body }))
  const leaseId = text(lease.id), route = `/android/leases/${segment(leaseId)}`
  try {
    let deadline = performance.now() + 600_000
    while (performance.now() < deadline) {
      signal.throwIfAborted()
      if (terminal.has(text(lease.state))) throw new Error(`Android lease ended: ${lease.state}`)
      if (lease.ssh && lease.adbTarget) {
        stage("connecting to the Workshop worker")
        const ssh = object(lease.ssh), generation = ssh.generation
        let started = false
        try {
          const result = await connect(config, ssh, signal, (connection) => withAdb(connection, adb, async (env, directory) => {
            stage("renewing the Android lease")
            await renew(api, connection, leaseId, generation, signal)
            started = !!serve
            const heartbeat = async () => renew(api, connection, leaseId, generation, signal)
            return serve ? await serve(env, directory, connection, heartbeat, lease)
              : await runAdbCommand(env, directory, connection, adb, args, name, preview, signal, heartbeat, stage, () => { started = true })
          }, () => stage("waiting for the leased ADB device")), object(lease.adbTarget))
          if (result) return result
          deadline = performance.now() + 120_000
        } catch (error) {
          signal.throwIfAborted()
          if (started && !preview) throw error
          if (!(error instanceof ConnectionError || error instanceof TimeoutError || (error instanceof AdapterError && error.retryable))) throw error
        }
      }
      stage("waiting for the Android lease")
      await delay(lease.state === "queued" ? 5000 : 3000, signal)
      try {
        const queued = lease.state === "queued"
        lease = resourceIdentity(await api.call(queued ? "PUT" : "GET", queued ? `${route}/advance` : route), leaseId)
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof AdapterError && error.retryable)) throw error
      }
    }
    throw new TimeoutError("Workshop Android device did not become reachable")
  } finally {
    stage("releasing the Android lease")
    const cleanup = new Controller(config.functionId)
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await cleanup.call("DELETE", `/leases/${segment(leaseId)}`); break } catch {
        if (attempt < 2) await delay(1000)
      }
    }
  }
}

async function runAdbCommand(env: NodeJS.ProcessEnv, directory: string, connection: Connection, adb: string, args: string[], name: string, preview: boolean, signal: AbortSignal, renewLease: () => Promise<void>, stage: (value: string) => void, onStart: () => void) {
            signal.throwIfAborted()
            const outputDir = preview ? directory : await mkdtemp(join(directory, "command-"))
            try {
            stage("running the ADB command")
            const stdout = preview ? undefined : await open(join(outputDir, "stdout"), "wx+", 0o600)
            try {
              const stderr = preview ? undefined : await open(join(outputDir, "stderr"), "wx+", 0o600)
              try {
                signal.throwIfAborted()
                const endpoint = connection.endpoint!
                // Preview needs video and input, not the host or guest audio stack.
                const child = start(preview ? ["scrcpy", "--serial", endpoint, "--force-adb-forward", "--no-audio"] : [adb, "-s", endpoint, ...args], { env, stdio: ["ignore", stdout?.fd ?? "ignore", stderr?.fd ?? (preview ? "pipe" : "ignore")] })
                const previewError = preview && child.child.stderr ? previewStderr(child.child.stderr) : undefined
                onStart()
                try {
                  const began = performance.now()
                  let heartbeat = began
                  while (running(child.child)) {
                    signal.throwIfAborted()
                    if (stdout && stderr) {
                      const overflow = Math.max((await stdout.stat()).size, (await stderr.stat()).size) > budget
                      if (overflow) {
                        await stop(child)
                        return await adbResult(stdout, stderr, 125, true)
                      }
                    }
                    if (!connection.alive) {
                      if (preview) return undefined
                      throw new Error("Workshop SSH disconnected; ADB command was not replayed")
                    }
                    if (performance.now() - heartbeat > 10_000) {
                      stage("renewing the Android lease")
                      try { await renewLease() } catch (error) {
                        signal.throwIfAborted()
                        if (preview) return undefined
                        throw new Error("ADB lease could not be renewed; command was not replayed", { cause: error })
                      }
                      stage("running the ADB command")
                      heartbeat = performance.now()
                    }
                    await delay(200, signal)
                  }
                  const code = await child.closed
                  if (stdout && stderr) {
                    const overflow = Math.max((await stdout.stat()).size, (await stderr.stat()).size) > budget
                    return await adbResult(stdout, stderr, overflow ? 125 : code, overflow)
                  }
                  if (!code) return { state: "closed", device: name }
                  if (connection.alive) throw new Error(previewError?.(code) ?? `scrcpy exited with status ${code}`)
                  return undefined
                } finally { await stop(child) }
              } finally { await stderr?.close() }
            } finally { await stdout?.close() }
            } finally { if (!preview) await remove(outputDir) }
}
