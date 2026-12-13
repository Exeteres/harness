import { createHash } from "node:crypto"
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { object, type Config, type Data } from "./api.ts"
import { capture, ConnectionError, delay, running, start, stop } from "./process.ts"
import { exists, relative, remove } from "./source.ts"

function host(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$(?![\s\S])/.test(value)) throw new Error("Invalid Workshop hostname (expected DNS or IPv4)")
  return value
}

function port(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error("Invalid Workshop port")
  return String(value)
}

async function loopbackPort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  if (!address || typeof address === "string") throw new Error("Could not reserve a loopback port")
  return address.port
}

export function pinnedKey(lines: string, fingerprint: unknown) {
  let sawKey = false
  for (const line of lines.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length !== 3 || !/^(ssh|ecdsa|sk)-[a-zA-Z0-9@.-]+$/.test(parts[1])) continue
    const blob = Buffer.from(parts[2], "base64")
    if (blob.toString("base64") !== parts[2]) continue
    sawKey = true
    const digest = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")
    if (`SHA256:${digest}` === fingerprint) return `workshop-pinned ${parts[1]} ${parts[2]}\n`
  }
  if (!sawKey) throw new Error("Workshop SSH host key scan returned no usable key; check connectivity")
  throw new Error("Workshop SSH host key did not match the controller fingerprint")
}

export const shellJoin = (argv: string[]) => argv.map((arg) => `'${arg.replace(/'/g, `'"'"'`)}'`).join(" ")
export const artifactFileLimit = 256 * 1024 * 1024

export class Connection {
  readonly args: string[]
  readonly master: ReturnType<typeof start>
  readonly endpoint?: string
  readonly signal: AbortSignal
  constructor(args: string[], master: ReturnType<typeof start>, endpoint: string | undefined, signal: AbortSignal) {
    this.args = args
    this.master = master
    this.endpoint = endpoint
    this.signal = signal
  }
  get alive() { return running(this.master.child) }

  async command(argv: string[], payload?: Data, signal: AbortSignal | null = this.signal) {
    return (await capture([...this.args, shellJoin(argv)], {
      signal: signal ?? undefined, timeout: 60_000, input: payload === undefined ? undefined : JSON.stringify(payload) + "\n",
    })).output
  }

  async task(action: string, data: Data, signal?: AbortSignal | null) {
    return object(JSON.parse((await this.command(["sudo", "-n", "/usr/local/lib/workshop/tasks.py", "control"], { action, ...data }, signal)).toString()))
  }

  async shell(command: string, cwd: string | undefined, seconds: number, signal = this.signal, onDiagnostic?: (chunk: Buffer) => void) {
    const argv = ["timeout", "--kill-after=5s", `${seconds}s`, "/bin/bash", "-c", command]
    const script = (cwd === undefined ? "" : `cd -- ${shellJoin([cwd])} && `) + `exec ${shellJoin(argv)}`
    const { code, output, diagnostic } = await capture([...this.args, script], {
      signal, timeout: (seconds + 10) * 1000, stderrLimit: 65536, allowFailure: true, onDiagnostic,
    })
    return { exitCode: code, stdout: output.toString(), stderr: diagnostic.toString() }
  }

  async sync(local: string, workspace: string, paths?: string[]) {
    const remote = this.args.at(-1) + ":" + (workspace === "/" ? "/" : workspace + "/")
    const args = ["rsync", "--perms", "--checksum", "--secluded-args", "-e", shellJoin(this.args.slice(0, -1))]
    // Group mode bits are the ACL mask for the separately named worker account.
    if (paths === undefined) args.push("--recursive", "--chmod=ug+rwX,o-rwx", "--delete", local + "/", remote)
    else args.push("--partial-dir=.workshop-rsync-partial", "--from0", "--files-from=-", `--max-size=${artifactFileLimit}`, remote, local + "/")
    await capture(args, { signal: this.signal, timeout: 600_000, discard: true, input: paths?.map((path) => relative(path) + "\0").join("") })
  }
}

export function shellTransport(open = connect, idleMs = 300_000) {
  type Entry = {
    stop: AbortController
    ready: Promise<Connection>
    users: number
    idle?: ReturnType<typeof setTimeout>
  }
  let current: Entry | undefined
  const close = (entry: Entry) => {
    if (current === entry) current = undefined
    clearTimeout(entry.idle)
    entry.stop.abort()
  }
  return {
    dispose() { if (current) close(current) },
    async run(config: Config, lookup: (signal: AbortSignal) => Promise<Data>, command: string, cwd: string | undefined, seconds: number, signal: AbortSignal) {
      signal.throwIfAborted()
      if (!current) {
        const stop = new AbortController()
        const ready = Promise.withResolvers<Connection>()
        const entry: Entry = { stop, ready: ready.promise, users: 0 }
        current = entry
        void lookup(stop.signal).then(ssh => open(config, ssh, stop.signal, async connection => {
          ready.resolve(connection)
          const closed = Promise.withResolvers<void>()
          const release = () => closed.resolve()
          stop.signal.addEventListener("abort", release, { once: true })
          try {
            if (!stop.signal.aborted) await Promise.race([closed.promise, connection.master.closed])
          } finally { stop.signal.removeEventListener("abort", release) }
        })).catch(ready.reject).finally(() => close(entry))
      }
      const entry = current
      clearTimeout(entry.idle)
      entry.users++
      const cancelled = Promise.withResolvers<never>()
      const abort = () => cancelled.reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      try {
        const connection = await Promise.race([entry.ready, cancelled.promise])
        signal.throwIfAborted()
        if (!connection.alive) {
          close(entry)
          throw new ConnectionError("Workshop SSH connection closed before the command could run; retry the request")
        }
        return await connection.shell(command, cwd, seconds, signal)
      } finally {
        signal.removeEventListener("abort", abort)
        if (--entry.users === 0 && current === entry) {
          entry.idle = setTimeout(() => close(entry), idleMs)
          entry.idle.unref()
        }
      }
    },
  }
}

export async function connect<T>(config: Config, ssh: Data, signal: AbortSignal, use: (connection: Connection) => Promise<T>, target?: Data) {
  const address = host(ssh.host), remotePort = port(ssh.port)
  const directory = await mkdtemp("/tmp/ws-") // ControlPath must fit in a Unix socket address.
  try {
    const control = join(directory, "control"), known = join(directory, "known_hosts")
    const keys = await capture(["ssh-keyscan", "-T", "5", "-t", "ed25519", "-p", remotePort, address], { signal, timeout: 10_000, allowFailure: true })
    await writeFile(known, pinnedKey(keys.output.toString(), ssh.hostKeyFingerprint), { mode: 0o600 })
    await capture(["yc", "compute", "ssh", "certificate", "export", "--directory", directory, "--organization-id", config.organizationId, "--login", config.login], { signal, timeout: 60_000, discard: true })
    const certificates = (await readdir(directory)).filter((name) => name.endsWith("-cert.pub"))
    if (certificates.length !== 1) throw new Error("YC did not export exactly one OS Login certificate")
    const certificate = join(directory, certificates[0]), identity = certificate.slice(0, -"-cert.pub".length)
    await chmod(identity, 0o600)
    const common = ["ssh", "-F", "/dev/null", "-S", control, "-p", remotePort, "-l", config.login]
    const options = [
      "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
      "-o", "PreferredAuthentications=publickey", "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${known}`, "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "HostKeyAlias=workshop-pinned", "-o", "UpdateHostKeys=no",
      "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2",
      "-i", identity, "-o", `CertificateFile=${certificate}`,
    ]
    const endpoint = target ? `127.0.0.1:${target.localPort === undefined ? await loopbackPort() : port(target.localPort)}` : undefined
    const forward = target ? ["-L", `${endpoint}:${host(target.privateHost)}:${port(target.port)}`] : []
    const channel = [...common, "-o", "ProxyCommand=false", address]
    signal.throwIfAborted()
    const master = start([...common, ...options, ...forward, "-MNT", address])
    try {
      const deadline = performance.now() + 20_000
      while (running(master.child) && performance.now() < deadline) {
        if (await exists(control) && (await capture([...common, "-O", "check", address], { signal, timeout: 5000, allowFailure: true })).code === 0) {
          return await use(new Connection(channel, master, endpoint, signal))
        }
        await delay(100, signal)
      }
      throw new ConnectionError("Workshop SSH tunnel could not start")
    } finally { await stop(master) }
  } finally { await remove(directory) }
}
