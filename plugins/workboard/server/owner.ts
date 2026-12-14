import { constants } from "node:fs"
import { open, readFile, readdir, readlink } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { OpenCode } from "@opencode/client"
import { fallback, Service, type Info } from "@opencode/client/service"

// Match only the current process's listening socket. An HTTP challenge alone
// cannot establish ownership before the first authenticated request.
async function ownsListener(port: number) {
  if (process.platform !== "linux" || !Number.isInteger(port) || port < 1 || port > 65535) return false
  const sockets = new Set<string>()
  for (const line of (await readFile("/proc/self/net/tcp", "utf8")).trim().split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/)
    const [address, hex] = fields[1].split(":")
    if (fields[3] === "0A" && parseInt(hex, 16) === port && (address === "0100007F" || address === "00000000"))
      sockets.add(`socket:[${fields[9]}]`)
  }
  if (sockets.size !== 1) return false
  for (const fd of await readdir("/proc/self/fd")) {
    if (sockets.has(await readlink(`/proc/self/fd/${fd}`).catch(() => ""))) return true
  }
  return false
}

async function registration(version: string): Promise<Info | undefined> {
  // Service.discover probes before returning the origin. Validate the official
  // registration locally first so no request can leave the owning server.
  const path = process.env.OPENCODE_DESKTOP_SERVER_CHANNEL === "local" ? join(dirname(fallback()), "service-local.json") : fallback()
  if (!isAbsolute(path)) return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 16384 || (stat.mode & 0o077)) return
    const info: Info = JSON.parse(await file.readFile("utf8"))
    if (info.pid === process.pid && info.version === version && typeof info.url === "string" && typeof info.password === "string") return info
  } finally { await file.close() }
}

export async function ownerClient(signal: AbortSignal, version: string) {
  const args = process.argv
  if (!args.includes("serve") || !version) return
  const option = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
  const managed = args.includes("--service")
  const info = managed ? await registration(version) : undefined
  if (!managed && option("--hostname") !== "127.0.0.1") return
  const origin = managed ? info?.url : `http://127.0.0.1:${option("--port")}`
  const match = origin?.match(/^http:\/\/(?:127\.0\.0\.1|0\.0\.0\.0):([1-9]\d{0,4})\/?$/)
  if (!match) return
  const port = Number(match[1])
  const baseUrl = `http://127.0.0.1:${port}`
  const password = managed ? info?.password : process.env.OPENCODE_SERVER_PASSWORD
  if (!password || !await ownsListener(port)) return
  const client = OpenCode.make({ baseUrl,
    headers: Service.headers({ url: baseUrl, auth: { type: "basic", username: "opencode", password } }),
    fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== baseUrl || url.username || url.password || init?.method !== "GET") throw new Error("Invalid owner request")
      return fetch(url, { ...init, proxy: "", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) })
    }, { preconnect: fetch.preconnect }),
  })
  const server = await client.server.info({ signal })
  if (server.pid !== process.pid || server.version !== version) return
  return client
}
