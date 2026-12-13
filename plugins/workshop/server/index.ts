import { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { createRuntime, forwardPorts } from "./runtime/index.ts"
import { capture, delay } from "./runtime/process.ts"
import { jobDirectory } from "./runtime/source.ts"
import { shellJoin } from "./runtime/ssh.ts"

type RecordData = Record<string, unknown>
type TaskInput = {
  command: string
  cwd?: string
  remoteCwd?: string
  timeoutSeconds?: number
  artifacts?: string[]
}
type Job = {
  sessionId: string
  directory: string
  checkoutCwd?: string
  key: string
  taskId?: string
  input: TaskInput
}

const positive = { type: "integer", minimum: 1 }
const text = { type: "string", minLength: 1 }
const device = { ...text, pattern: "^[a-z][a-z0-9-]{0,31}$" }
const object = (properties: RecordData, required: string[]) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
})
const screen = object(
  { width: positive, height: positive, densityDpi: positive },
  ["width", "height"],
)

export default Plugin.define({
  id: "workshop",
  async setup(ctx) {
    const guidance = await readFile(
      new URL("./guidance.md", import.meta.url),
      "utf8",
    )
    const lifetime = new AbortController()
    const call = createRuntime({ configPath: "@config@", adb: "@adb@", lifetime: lifetime.signal })
    const builds = new Map<string, string>()
    async function wake(sessionId: string, shellId: string) {
      const path = `/api/session/${encodeURIComponent(sessionId)}/inbox`
      const options = { signal: lifetime.signal, timeout: 5000 }
      // shell.ended can precede admission of its native completion message.
      for (let attempt = 0; attempt < 12; attempt++) {
        const { output } = await capture(["opencode", "api", "get", path], options)
        const { data } = JSON.parse(output.toString())
        const item = data.find((item: any) => item.type === "synthetic" && item.delivery === "steer"
          && item.payload?.metadata?.source === "shell" && item.payload.metadata.shellID === shellId)
        if (item) {
          const route = `${path}/${encodeURIComponent(item.id)}`
          const patch = (delivery: string) => capture(["opencode", "api", "patch", route, "--data", JSON.stringify({ delivery })], { ...options, allowFailure: true })
          // Already-steer returns 409. Change delivery on the existing item,
          // never enqueue a second completion or touch the goal scheduler.
          if ((await patch("queue")).code === 0) await patch("steer")
          return
        }
        await delay(250, lifetime.signal)
      }
    }
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.shell.ended"], signal: lifetime.signal })) {
        const { sessionID, shell } = event.data
        if (builds.get(shell.command) !== sessionID) continue
        builds.delete(shell.command)
        void wake(sessionID, shell.id).catch(error => {
          if (!lifetime.signal.aborted) console.warn("Workshop could not wake session after build", error)
        })
      }
    })().catch(error => { if (!lifetime.signal.aborted) console.warn("Workshop shell events unavailable", error) })
    async function launch(kind: "build" | "preview" | "forward", job: RecordData & { key: string; sessionId: string }, signal: AbortSignal, targetSession = job.sessionId) {
      const request = `${await jobDirectory(job.key)}.request.json`
      if (kind !== "build") await writeFile(request, JSON.stringify(job), { mode: 0o600, flag: "wx" })
      signal.throwIfAborted()
      const command = [
        kind === "build" ? `# Workshop Task ${job.key.slice(0, 8)}` : kind === "preview" ? `# Workshop Android Preview — ${String(job.device)}` : `# Workshop Port Forward ${job.localPort} → ${job.remotePort}`,
        shellJoin(["@runner@", kind, request]),
      ].join("\n")
      if (kind !== "build") {
        const directory = ctx.location.directory
        await capture(["opencode", "api", "post", `/api/shell?location%5Bdirectory%5D=${encodeURIComponent(directory)}`, "--data", JSON.stringify({
          command, cwd: directory, metadata: kind === "preview" ? { workshop: "preview", device: job.device } : { workshop: "forward" },
        })], { signal, timeout: 15_000, discard: true })
        return
      }
      // The session serializes shell admission with its current turn. Do not
      // await the request from the tool that is occupying that turn.
      builds.set(command, targetSession)
      void capture(["opencode", "api", "post", `/api/session/${encodeURIComponent(targetSession)}/shell`, "--data", JSON.stringify({
        command,
      })], { signal: lifetime.signal, timeout: 300_000, discard: true }).catch(error => {
        if (!lifetime.signal.aborted) console.error("Workshop shell admission failed", { kind, key: job.key, error: String(error) })
      })
    }

    await ctx.session.hook("context", (event) => {
      event.system.push({ type: "text", text: guidance })
    })
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "workshop",
        description: "Remote builds and leased Android devices",
      })
      editor.add({
        name: "port_forward",
        options: { namespace: "workshop", codemode: true },
        description: "Forward TCP from worker loopback (default) or a private IPv4 address reachable from the worker to 127.0.0.1 on the desktop host. Starts a background shell; wait for its ready message. Stop that shell to close the tunnel. Does not keep the worker awake or reconnect after a restart.",
        input: object({ remoteHost: { ...text, description: "RFC 1918 IPv4 address in the VPC; defaults to 127.0.0.1 on the worker." }, remotePort: { ...positive, maximum: 65535 }, localPort: { ...positive, maximum: 65535 } }, ["remotePort"]),
        execute: async (input, context) => {
          const ports = forwardPorts(input as RecordData)
          const endpoint = `127.0.0.1:${ports.localPort}`
          const resource = `${endpoint} -> ${ports.remoteHost}:${ports.remotePort} via Workshop worker`
          await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "workshop_port_forward", resources: [resource], save: [resource] })
          await launch("forward", { ...ports, key: randomUUID(), sessionId: context.sessionID }, AbortSignal.any([context.signal, lifetime.signal]))
          return { content: JSON.stringify({ endpoint, state: "queued" }) }
        },
      })
      editor.add({
        name: "shell",
        options: { namespace: "workshop", codemode: true },
        description: "Run a short non-interactive SSH command on the Workshop worker, waking it and verifying its identity when needed, and wait for its exit code, stdout and stderr. No build task or checkout sync. timeoutSeconds bounds command execution; worker startup can take up to five minutes. Prefer this for debugging; use task for long builds.",
        input: object({ command: text, remoteCwd: text, timeoutSeconds: { ...positive, maximum: 300 } }, ["command"]),
        execute: async (input, context) => {
          const request = input as RecordData
          const command = String(request.command)
          await ctx.permission.assert({
            sessionID: context.sessionID, agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "workshop_task", resources: [command], save: [command],
          })
          return { content: JSON.stringify(await call("shell", request, AbortSignal.any([context.signal, lifetime.signal]))) }
        },
      })
      editor.add({
        name: "task",
        options: { namespace: "workshop", codemode: true },
        description:
          "Queue a build/test from a local Git checkout, including nonignored edits and new files. cwd is a local directory (absolute or relative to the session's Git root); its Git checkout is uploaded. remoteCwd optionally overrides where the command runs with an absolute worker path. Artifacts are worker file paths or globs, relative to the uploaded checkout root or absolute on the worker, and are downloaded only to the task's local artifact directory. OpenCode tracks each build as a separate background shell command and reports its result.",
        input: object(
          {
            command: text,
            cwd: { ...text, description: "Local Git checkout directory or subdirectory; absolute or relative to the session's Git root. Defaults to that root." },
            remoteCwd: { ...text, description: "Absolute working directory on the worker. Defaults to the uploaded location corresponding to cwd." },
            timeoutSeconds: positive,
            artifacts: { type: "array", items: text, description: "Worker file paths or globs, relative to the uploaded checkout root or absolute on the worker. Never specify secrets." },
            downloadArtifacts: { type: "boolean", description: "Set false to leave artifacts on the worker for direct Android installation." },
          },
          ["command"],
        ),
        execute: async (input, context) => {
          const task = input as TaskInput
          const command = task.command
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: {
              type: "tool",
              messageID: context.messageID,
              id: context.id,
            },
            action: "workshop_task",
            resources: [command],
            save: [command],
          })
          const job: Job = {
            sessionId: context.sessionID,
            directory: ctx.location.directory,
            key: randomUUID(),
            input: task,
          }
          const signal = AbortSignal.any([context.signal, lifetime.signal])
          const selected = await call("prepare", job, signal)
          if (typeof selected.directory !== "string" || typeof selected.checkoutCwd !== "string")
            throw new Error("Workshop did not return a captured checkout")
          job.directory = selected.directory
          job.checkoutCwd = selected.checkoutCwd
          const request = `${await jobDirectory(job.key)}.request.json`
          await writeFile(request, JSON.stringify(job), { mode: 0o600, flag: "wx" })
          try {
            const submitted = await call("create", job, signal)
            await launch("build", job, signal)
            return { content: JSON.stringify({ ...submitted, requestId: job.key }) }
          } catch (error) {
            return { content: JSON.stringify({ requestId: job.key, state: "submission_unconfirmed", error: String(error) }) }
          }
        },
      })
      editor.add({
        name: "task_resume",
        options: { namespace: "workshop", codemode: true },
        description: "Resume an interrupted or unconfirmed Workshop submission using its original requestId and captured checkout. Does not create a duplicate task.",
        input: object({ requestId: text }, ["requestId"]),
        execute: async (input, context) => {
          const key = String((input as RecordData).requestId)
          const request = `${await jobDirectory(key)}.request.json`
          const job: Job = JSON.parse(await readFile(request, "utf8"))
          if (job.key !== key) throw new Error("Workshop request key mismatch")
          await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "workshop_task", resources: [job.input.command], save: [job.input.command] })
          const signal = AbortSignal.any([context.signal, lifetime.signal])
          const submitted = await call("create", job, signal)
          await launch("build", job, signal, context.sessionID)
          return { content: JSON.stringify({ ...submitted, requestId: key }) }
        },
      })
      editor.add({
        name: "task_status",
        options: { namespace: "workshop", codemode: true },
        description: "Read the current phase and recorded result of a Workshop task owned by your account, from any session, without connecting to the worker.",
        input: object({ taskId: { ...text, pattern: "^[a-f0-9]{32}$" } }, ["taskId"]),
        execute: async (input, context) => ({ content: JSON.stringify(await call("status",
          { ...(input as RecordData), sessionId: context.sessionID }, AbortSignal.any([context.signal, lifetime.signal]))) }),
      })
      editor.add({
        name: "android_install",
        options: { namespace: "workshop", codemode: true },
        description: "Install a SHA-256 verified APK from a successful task workspace onto a leased Workshop Android device. The APK never passes through the desktop. Returns verification, transfer and installation timings.",
        input: object({ device, screen, artifactRef: object({ taskId: { ...text, pattern: "^[a-f0-9]{32}$" }, path: text }, ["taskId", "path"]),
          sha256: { ...text, pattern: "^[a-f0-9]{64}$" }, timeoutSeconds: { ...positive, maximum: 300 } }, ["device", "artifactRef", "sha256"]),
        execute: async (input, context) => {
          const request = input as RecordData
          const resource = String(request.device)
          await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "workshop_android_adb", resources: [resource], save: [resource] })
          return { content: JSON.stringify(await call("install", { ...request, sessionId: context.sessionID, key: randomUUID() },
            AbortSignal.any([context.signal, lifetime.signal]), status => {
              void Promise.resolve(context.progress?.({ status })).catch(() => {})
            })) }
        },
      })
      editor.add({
        name: "android_adb",
        options: { namespace: "workshop", codemode: true },
        description:
          "Run a device-scoped ADB command on a named Workshop Android device. Startup and connection have a separate five-minute budget; timeoutSeconds bounds command execution (default 60, maximum 300).",
        input: object(
          {
            device,
            args: { type: "array", minItems: 1, items: { type: "string" } },
            screen,
            timeoutSeconds: { ...positive, maximum: 300 },
          },
          ["device", "args"],
        ),
        execute: async (input, context) => {
          const device = (input as RecordData).device as string
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: {
              type: "tool",
              messageID: context.messageID,
              id: context.id,
            },
            action: "workshop_android_adb",
            resources: [device],
            save: [device],
          })
          const result = await call(
            "adb",
            {
              ...(input as RecordData),
              sessionId: context.sessionID,
              key: randomUUID(),
            },
            AbortSignal.any([context.signal, lifetime.signal]),
          )
          return { content: JSON.stringify(result) }
        },
      })
      editor.add({
        name: "android_preview",
        options: { namespace: "workshop", codemode: true },
        description:
          "Open a local scrcpy preview of a named Workshop Android device. Close the window to release the preview lease.",
        input: object({ device, screen }, ["device"]),
        execute: async (input, context) => {
          const data = input as RecordData
          const device = String(data.device)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: {
              type: "tool",
              messageID: context.messageID,
              id: context.id,
            },
            action: "workshop_android_preview",
            resources: [device],
            save: [device],
          })
          await launch("preview", { ...data, sessionId: context.sessionID, key: randomUUID() },
            AbortSignal.any([context.signal, lifetime.signal]))
          return { content: JSON.stringify({ state: "opening", device }) }
        },
      })
    })
    return () => lifetime.abort()
  },
})
