import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises"
import { isAbsolute, join, posix, relative as relativePath, resolve } from "node:path"
import { AdapterError, object, resourceIdentity, segment, text, type Config, type Controller, type Data } from "./api.ts"
import { delay, running, start, stop } from "./process.ts"
import { checkoutRoot, exists, jobDirectory, relative, remove, snapshot, stateDirectory } from "./source.ts"
import { artifactFileLimit, connect, type Connection } from "./ssh.ts"

export const terminal = new Set(["succeeded", "failed", "interrupted", "cancelled", "expired", "released"])
export const outputLimit = 8192

export function buildTimings(task: Data) {
  const phases = object(task.phaseAt ?? {}), result = object(task.result ?? {})
  const elapsed = (from: unknown, to: unknown) => typeof from === "number" && typeof to === "number"
    ? Math.max(0, Math.round((to - from) * 1000)) : null
  return { queue: elapsed(phases.queued, phases.ready), build: elapsed(result.started, result.finished) }
}

export function positive(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error("Expected a positive integer")
  return value
}

export function strings(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Expected an array")
  return value.map(text)
}

function userPath(value: unknown) {
  const path = text(value)
  if (!path.length || path.includes("\0")) throw new Error("Expected a nonempty path without NUL")
  return path
}

function remoteDirectory(value: unknown) {
  const path = userPath(value)
  if (!posix.isAbsolute(path)) throw new Error("remoteCwd must be an absolute worker path")
  return path
}

export async function selectCheckout(directory: string, cwd: unknown, signal: AbortSignal) {
  const path = userPath(cwd ?? ".")
  const base = isAbsolute(path) ? undefined : await checkoutRoot(directory, signal)
  const requested = base === undefined ? path : `${base}/${path}`
  const target = await realpath(requested)
  const outside = (relative: string) => relative === ".." || relative.startsWith("../") || isAbsolute(relative)
  // Reaching a different checkout via an explicit path is allowed, not via an
  // implicit symlink escape from an otherwise checkout-local relative path.
  if (base !== undefined && !outside(relativePath(base, resolve(requested))) && outside(relativePath(base, target))) {
    throw new Error("Relative task cwd resolves outside the checkout through a symlink; use an explicit checkout path")
  }
  const root = await checkoutRoot(target, signal)
  const checkoutCwd = relativePath(root, target)
  if (outside(checkoutCwd)) throw new Error("Task cwd is outside the selected Git checkout")
  return { directory: root, checkoutCwd: checkoutCwd || "." }
}

export async function prepare(job: Data, signal: AbortSignal) {
  const input = object(job.input)
  strings(input.artifacts ?? []).map(artifactPattern)
  if (input.remoteCwd !== undefined) remoteDirectory(input.remoteCwd)
  const command = text(input.command)
  if (!command.trim() || command.includes("\0")) throw new Error("Expected a nonempty build command")
  positive(input.timeoutSeconds ?? 1800)
  const selected = await selectCheckout(text(job.directory), input.cwd, signal)
  const local = await jobDirectory(job.key)
  await snapshot(selected.directory, local, signal)
  if (input.remoteCwd === undefined && !(await stat(join(local, "tree", selected.checkoutCwd)).catch(() => null))?.isDirectory()) {
    await remove(local)
    throw new Error("Task cwd is not a directory in the captured checkout")
  }
  return selected
}

export async function create(api: Controller, job: Data, signal: AbortSignal) {
  const input = object(job.input), timeoutSeconds = positive(input.timeoutSeconds ?? 1800)
  const local = await jobDirectory(job.key)
  const sourceDigest = await snapshot(text(job.directory), local, signal)
  try {
    const request = { key: job.key, body: { sessionId: job.sessionId, kind: "build", sourceDigest, timeoutSeconds } }
    for (let attempt = 0; ; attempt++) {
      try {
        const task = resourceIdentity(await api.call("POST", "/tasks", request))
        return { taskId: text(task.id), state: task.state ?? "queued" }
      } catch (error) {
        if (!(error instanceof AdapterError && error.retryable) || attempt >= 2) throw error
        await delay(500 * 2 ** attempt, signal)
      }
    }
  } catch (error) {
    if (error instanceof AdapterError && !error.retryable) await remove(local)
    throw error
  }
}

export async function renew(api: Controller, connection: Pick<Connection, "task">, leaseId: unknown, workerGeneration: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  const route = `/leases/${segment(leaseId)}/renew`
  const directory = join(await stateDirectory(), "renew-locks")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, createHash("sha256").update(route).digest("hex"))
  // Keep the lock inode stable across runtimes. The guest has only one proof slot per lease.
  await locked(path, signal, async () => {
    // Let submitted operations settle under the lock, even if the caller cancels.
    const { transportProof } = await connection.task("proof", { leaseId }, null)
    signal.throwIfAborted()
    if (typeof transportProof !== "string" || !/^[a-f0-9]{64}$(?![\s\S])/.test(transportProof)) throw new Error("Workshop worker did not return transport proof")
    await api.call("PUT", route, { body: { workerGeneration, transportProof }, signal: null })
    signal.throwIfAborted()
  })
}

const escape = (part: string) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
export function globMatch(path: string, glob: string) {
  const names = path.split("/"), matchers = glob.split("/").map((part) => {
    if (part === "**") return undefined
    const expression = part.replace(/\[!?[^\]]+\]|[\s\S]/gu, (token) => {
      if (token === "*") return ".*"
      if (token === "?") return "."
      if (token.length > 1 && token.startsWith("[")) {
        const body = token.slice(1, -1).replace(/^!/, "^")
        return `[${body.startsWith("^") && token[1] !== "!" ? "\\" : ""}${body.replace(/[\\[]/g, "\\$&")}]`
      }
      return escape(token)
    })
    try { return new RegExp(`^(?:${expression})$(?![\\s\\S])`, "su") } catch { return /(?!) / }
  })
  let reachable = new Set([0])
  for (const matcher of matchers) {
    const next = new Set<number>()
    if (!matcher) {
      const first = Math.min(...reachable)
      for (let index = first; index <= names.length; index++) next.add(index)
    } else {
      for (const index of reachable) if (index < names.length && matcher.test(names[index])) next.add(index + 1)
    }
    reachable = next
  }
  return reachable.has(names.length)
}

function artifactPattern(value: string) {
  const glob = posix.normalize(userPath(value)).replace(/\/$/, "")
  if (!glob || glob === "." || glob === ".." || glob.startsWith("../")) {
    throw new Error("Expected an artifact file or glob inside the checkout, or an absolute worker path")
  }
  return glob
}

export async function artifacts(connection: Pick<Connection, "command" | "sync"> & Partial<Pick<Connection, "signal">>, workspace: string, patterns: string[], destination: string) {
  return locked(`${destination}.lock`, connection.signal ?? new AbortController().signal,
    () => retrieveArtifacts(connection, workspace, patterns, destination))
}

async function retrieveArtifacts(connection: Pick<Connection, "command" | "sync">, workspace: string, patterns: string[], destination: string) {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const checkout = new Set<string>(), remote = new Set<string>()
  const normalized = [...new Set(patterns.map(artifactPattern))]
  const checkoutPatterns = normalized.filter((pattern) => !pattern.startsWith("/"))
  const absolutePatterns = normalized.filter((pattern) => pattern.startsWith("/"))
  const hasAbsolute = absolutePatterns.length > 0
  function collect(output: Buffer, prefix: string, matches: (path: string) => boolean, paths: Set<string>) {
    for (const match of utf8.decode(output).split("\0").filter(Boolean)) {
      const path = `${prefix ? prefix + "/" : ""}${match}`
      if (!matches(path)) continue
      relative(match)
      paths.add(relative(path))
      if (checkout.size + remote.size > 100) throw new Error("Workshop artifact count exceeded")
    }
  }
  if (checkoutPatterns.length) {
    for (const path of checkoutPatterns.filter(path => !/[*?\[]/.test(path))) checkout.add(relative(path))
    const globs = checkoutPatterns.filter(path => /[*?\[]/.test(path))
    if (globs.length) {
      const output = await connection.command(["find", workspace, "-type", "f", "-printf", "%P\\0"])
      collect(output, "", (path) => globs.some((glob) => globMatch(path, glob)), checkout)
    }
  }
  for (const pattern of absolutePatterns) {
    const parts = pattern.slice(1).split("/")
    const firstGlob = parts.findIndex((part) => /[*?\[]/.test(part))
    const prefixLength = firstGlob === -1 ? parts.length - 1 : firstGlob
    const prefix = parts.slice(0, prefixLength).join("/")
    const root = `/${prefix}`
    const remaining = parts.slice(prefixLength)
    const depth = remaining.includes("**") ? [] : ["-maxdepth", String(remaining.length)]
    const output = await connection.command(["find", root, ...depth, "-type", "f", "-printf", "%P\\0"])
    collect(output, prefix, (path) => globMatch(`/${path}`, pattern), remote)
  }
  if (!checkout.size && !remote.size) return []
  if (checkout.size + remote.size > 100) throw new Error("Workshop artifact count exceeded")
  const completed = await exists(destination)
  const staged = completed ? destination : `${destination}.partial`
  await mkdir(staged, { mode: 0o700, recursive: true })
  {
    const listing: string[] = []
    let size = 0
    for (const { paths, root, namespace } of [
      { paths: checkout, root: workspace, namespace: hasAbsolute ? "checkout" : "" },
      { paths: remote, root: "/", namespace: "remote" },
    ]) {
      if (!paths.size) continue
      const target = join(staged, namespace)
      if (namespace) await mkdir(target, { mode: 0o700, recursive: true })
      const hashes = new Map<string, string>()
      for (const path of paths) {
        const output = await connection.command(["sha256sum", "--zero", "--", posix.join(root, path)])
        const digest = /^([a-f0-9]{64}) /.exec(output.toString())?.[1]
        if (!digest) throw new Error(`Missing worker SHA-256 for ${path}`)
        hashes.set(path, digest)
      }
      if (!completed) await connection.sync(target, root, [...paths])
      for (const path of paths) {
        let parent = target
        for (const part of path.split("/").slice(0, -1)) {
          parent = join(parent, part)
          if (!(await lstat(parent)).isDirectory()) throw new Error("Artifact path must not traverse symlinks")
        }
        const info = await lstat(join(target, path)).catch(() => null)
        if (!info?.isFile() || info.size > artifactFileLimit) throw new Error("Requested artifact is missing, changed, or exceeds the 256 MiB per-file limit")
        const hash = createHash("sha256")
        for await (const chunk of createReadStream(join(target, path))) hash.update(chunk)
        if (hash.digest("hex") !== hashes.get(path)) throw new Error(`Artifact SHA-256 mismatch: ${path}`)
        size += info.size
        if (size > 1024 * 1024 * 1024) throw new Error("Workshop artifacts exceed the 1 GiB per-task limit")
        listing.push(join(namespace, path))
      }
    }
    if (!completed) await rename(staged, destination)
    return listing.map((path) => join(destination, path))
  }
}

async function locked<T>(path: string, signal: AbortSignal, use: () => Promise<T>) {
  await writeFile(path, "", { flag: "a", mode: 0o600 })
  signal.throwIfAborted()
  // cat echoes the probe only after flock owns the lock; EOF releases it.
  const lock = start(["flock", "--exclusive", "--no-fork", path, "cat"], { stdio: ["pipe", "pipe", "ignore"] })
  lock.child.stdin?.on("error", () => {})
  let acquired = false
  lock.child.stdout?.once("data", () => { acquired = true })
  lock.child.stdin?.write("\n")
  try {
    while (!acquired && running(lock.child)) await delay(50, signal).catch((error) => {
      signal.throwIfAborted()
      throw error
    })
    signal.throwIfAborted()
    if (!acquired || !running(lock.child)) throw new Error("Could not acquire Workshop lock")
    return await use()
  } finally {
    lock.child.stdin?.end()
    await stop(lock)
  }
}

const bounded = (value: unknown) => {
  const data = Buffer.from(typeof value === "string" ? value : "")
  return { text: data.subarray(0, outputLimit).toString(), cut: data.length > outputLimit }
}

const workspacePath = (taskId: string) => `/var/lib/workshop-workspaces/${taskId}`

export function taskLaunch(workspace: string, input: Data, checkoutCwd: unknown) {
  const command = text(input.command)
  if (input.remoteCwd !== undefined) {
    // Keep the privileged runner's workspace bound to the admitted task. Only
    // its unprivileged child changes directory, with the path as an argv value.
    return { workspace, command: ["/bin/bash", "-c", 'cd -P -- "$1" && exec "$BASH" -c "$2"', "workshop", remoteDirectory(input.remoteCwd), command] }
  }
  const cwd = checkoutCwd ?? input.cwd ?? "."
  return { workspace: cwd === "." ? workspace : `${workspace}/${relative(cwd)}`, command: ["/bin/bash", "-c", command] }
}

export async function provisionWorkspace(connection: Pick<Connection, "task">, taskId: string) {
  const response = await connection.task("workspace", { id: taskId })
  if (response.workspace !== workspacePath(taskId)) throw new Error("Workshop returned an unexpected workspace path")
}

export async function step(api: Controller, config: Config, job: Data, signal: AbortSignal) {
  const taskId = text(job.taskId)
  if (!/^[a-f0-9]{32}$(?![\s\S])/.test(taskId)) throw new Error("Invalid task capability")
  const local = await jobDirectory(job.key)
  const workspace = workspacePath(taskId)
  const route = `/tasks/${segment(taskId)}`
  let task = resourceIdentity(await api.call("GET", route), taskId)
  if (task.state === "queued") task = resourceIdentity(await api.call("PUT", `${route}/advance`), taskId)
  const state = text(task.state), input = object(job.input)
  if (terminal.has(state)) {
    let result = object(task.result ?? {}), retrieved: string[] = [], artifactError: string | null = null
    let transfer: number | null = null
    const patterns = input.downloadArtifacts === false ? [] : strings(input.artifacts ?? [])
    if (task.ssh && task.result && (patterns.length || result.stdout === undefined)) {
      await connect(config, object(task.ssh), signal, async (connection) => {
        if (result.stdout === undefined) result = await connection.task("wait", { id: taskId })
        if (patterns.length) {
          const began = performance.now()
          try { retrieved = await artifacts(connection, workspace, patterns, local + "-artifacts") } catch (error) {
            signal.throwIfAborted()
            artifactError = (error instanceof Error ? error.message : String(error)).slice(0, 512)
          } finally { transfer = Math.round(performance.now() - began) }
        }
      })
    } else if (patterns.length) artifactError = "Worker SSH unavailable for artifact retrieval"
    const stdout = bounded(result.stdout), stderr = bounded(result.stderr)
    return { taskId, state, exitCode: result.exitCode ?? null, reason: result.reason ?? task.reason ?? null, stdout: stdout.text, stderr: stderr.text, truncated: !!result.truncated || stdout.cut || stderr.cut, artifacts: retrieved, artifactError, timingsMs: { ...buildTimings(task), artifactRetrieval: transfer } }
  }
  if (task.ssh && (state === "ready" || state === "running")) {
    let observedState = state
    const ssh = object(task.ssh), generation = ssh.generation
    const expired = join(local, `expired-${createHash("sha256").update(text(task.leaseId)).digest("hex")}`)
    if (await exists(expired)) return { taskId, state }
    await connect(config, ssh, signal, async (connection) => {
      const renewTask = async () => {
        try {
          await renew(api, connection, task.leaseId, generation, signal)
          return true
        } catch (error) {
          if (!(error instanceof AdapterError) || error.code !== "expired") throw error
          // The controller can still finalize a task after its lease stops renewing.
          await writeFile(expired, "", { mode: 0o600 })
          return false
        }
      }
      if (!(await renewTask())) return
      if (state !== "ready") return
      await locked(join(local, "upload.lock"), signal, async () => {
        const uploaded = join(local, "uploaded")
        if (!await exists(uploaded)) {
          await provisionWorkspace(connection, taskId)
          await connection.sync(join(local, "tree"), workspace)
          await writeFile(uploaded, String(generation), { mode: 0o600 })
        }
        if (await readFile(uploaded, "utf8") !== String(generation)) throw new Error("Workshop generation changed after source upload; refusing to replay")
        await connection.task("create", { id: taskId, ...taskLaunch(workspace, input, job.checkoutCwd) })
        const current = await connection.task("get", { id: taskId })
        if (current.status === "running") observedState = "running"
        await renewTask()
      })
    })
    return { taskId, state: observedState }
  }
  return { taskId, state }
}
