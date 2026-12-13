import { readFile } from "node:fs/promises"
import { isIPv4 } from "node:net"
import { AdapterError, Controller, object, resourceIdentity, text, type Config, type Data } from "./api.ts"
import { adbPool, android, androidInstall } from "./android.ts"
import { buildTimings, create, prepare, step } from "./build.ts"
import { jobDirectory, remove } from "./source.ts"
import { connect, shellTransport } from "./ssh.ts"
import { workerSsh } from "./worker.ts"

export { AdapterError }
export type { Config }
export type Operation = "prepare" | "discard" | "create" | "step" | "adb" | "preview" | "shell" | "forward" | "install" | "status"

export function forwardPorts(job: Data) {
  const remotePort = job.remotePort, localPort = job.localPort ?? remotePort
  for (const value of [localPort, remotePort]) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error("Expected TCP ports between 1 and 65535")
  }
  const remoteHost = job.remoteHost === undefined ? "127.0.0.1" : job.remoteHost
  if (typeof remoteHost !== "string" || !isIPv4(remoteHost) ||
      !(remoteHost === "127.0.0.1" || /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(remoteHost))) {
    throw new Error("Expected worker loopback or a private IPv4 address (RFC 1918)")
  }
  return { localPort: localPort as number, remotePort: remotePort as number, remoteHost }
}

export function createRuntime(options: { config?: Config; configPath?: string; adb?: string; lifetime?: AbortSignal } = {}) {
  const transport = shellTransport()
  const androidTransport = adbPool(options.lifetime)
  options.lifetime?.addEventListener("abort", transport.dispose, { once: true })
  return async function call(operation: Operation, job: Data, signal: AbortSignal, progress?: (status: string) => void): Promise<Data> {
    try {
      signal.throwIfAborted()
      if (operation === "prepare") return await prepare(job, signal)
      if (operation === "discard") { await remove(await jobDirectory(job.key)); return {} }
      const configPath = options.configPath ?? process.env.WORKSHOP_CONFIG
      const values = options.config ?? object(JSON.parse(await readFile(text(configPath), "utf8")))
      const config = { functionId: text(values.functionId), organizationId: text(values.organizationId), login: text(values.login) }
      const api = new Controller(config.functionId, signal)
      switch (operation) {
        case "install": return await androidInstall(api, config, job, signal, text(options.adb ?? process.env.WORKSHOP_ADB), progress)
        case "status": {
          const taskId = text(job.taskId)
          if (!/^[a-f0-9]{32}$/.test(taskId)) throw new Error("Expected a Workshop task ID")
          const task = resourceIdentity(await api.call("GET", `/tasks/${taskId}`), taskId)
          return { taskId, state: task.state, workerStatus: task.workerStatus, workerObservedAt: task.workerObservedAt,
            stateIsLastKnown: task.workerStatus === "unreachable", reason: task.reason, phaseAt: task.phaseAt, result: task.result, timingsMs: buildTimings(task) }
        }
        case "forward": {
          const { localPort, remotePort, remoteHost } = forwardPorts(job)
          const ssh = await workerSsh(api, signal)
          return await connect(config, ssh, signal, async connection => {
            signal.throwIfAborted()
            console.log(`Workshop tunnel ready: ${connection.endpoint} → ${remoteHost}:${remotePort} via worker`)
            const ended = Promise.withResolvers<void>()
            const abort = () => ended.resolve()
            signal.addEventListener("abort", abort, { once: true })
            try {
              if (!signal.aborted) await Promise.race([connection.master.closed, ended.promise])
              if (!signal.aborted) throw new Error("Workshop tunnel disconnected")
              return { state: "closed" }
            } finally { signal.removeEventListener("abort", abort) }
          }, { privateHost: remoteHost, port: remotePort, localPort })
        }
        case "shell": {
          const command = text(job.command)
          const cwd = job.remoteCwd === undefined ? undefined : text(job.remoteCwd)
          const seconds = job.timeoutSeconds ?? 60
          if (!command.trim() || command.includes("\0") || (cwd !== undefined && (!cwd.startsWith("/") || cwd.includes("\0")))) throw new Error("Expected a command and optionally an absolute worker directory")
          if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error("Shell timeout must be between 1 and 300 seconds")
          return await transport.run(config, async (transportSignal) =>
            workerSsh(api, transportSignal),
          command, cwd, seconds, signal)
        }
        case "create": return await create(api, job, signal)
        case "step": return await step(api, config, job, signal)
        case "adb":
        case "preview": return await android(api, config, job, operation === "preview", signal, text(options.adb ?? process.env.WORKSHOP_ADB), androidTransport)
        default: throw new Error("Unknown Workshop operation")
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof AdapterError) throw error
      throw new AdapterError((error instanceof Error ? error.message : String(error)).slice(0, 1024), false)
    }
  }
}

export const call = createRuntime()
