import { createHash } from "node:crypto"
import { constants as fs } from "node:fs"
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, writeFile, type FileHandle } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { capture } from "./process.ts"

export function relative(value: unknown) {
  if (typeof value !== "string" || /[\0\\]/.test(value) || value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid relative Workshop transport path")
  }
  return value
}

export async function stateDirectory() {
  const root = join(process.env.XDG_STATE_HOME || join(process.env.HOME || homedir(), ".local/state"), "workshop")
  await mkdir(root, { recursive: true, mode: 0o700 })
  return root
}

export async function jobDirectory(key: unknown) {
  if (typeof key !== "string" || !/^[a-f0-9-]{36}$(?![\s\S])/.test(key)) throw new Error("Invalid local task key")
  return join(await stateDirectory(), key)
}

export const exists = async (path: string) => !!await lstat(path).catch((error) => {
  if (error.code !== "ENOENT") throw error
})
export const remove = (path: string) => rm(path, { recursive: true, force: true })

const git = async (cwd: string, signal: AbortSignal, ...args: string[]) => (await capture(["git", "-C", cwd, ...args], { signal, timeout: 60_000, limit: 64 * 1024 * 1024 })).output

export async function checkoutRoot(directory: string, signal: AbortSignal) {
  return realpath(utf8.decode(await git(directory, signal, "rev-parse", "--show-toplevel")).replace(/\n$/, ""))
}

const excluded = new Set([".git", ".env", ".highstate", ".ssh", ".aws", ".kube", ".terraform", "secrets", "credentials"])
const included = (path: string) => !path.split("/").some((part) => excluded.has(part) || part.startsWith(".env.") || /\.(pem|key|p12|pfx|db|sqlite|sqlite3)$/.test(part))
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex")

// Linux /proc/self/fd anchors each lookup in its already-open parent, like openat.
async function openSource(root: FileHandle, path: string, trackedLink: boolean) {
  const parts = path.split("/")
  let parent = root
  try {
    for (const part of parts.slice(0, -1)) {
      const child = await open(`/proc/self/fd/${parent.fd}/${part}`, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW)
      if (parent !== root) await parent.close()
      parent = child
    }
    const leaf = `/proc/self/fd/${parent.fd}/${parts.at(-1)}`
    try {
      return await open(leaf, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
    } catch (error) {
      if (!trackedLink || (error as NodeJS.ErrnoException).code !== "ELOOP") throw error
      return utf8.decode(await readlink(leaf, { encoding: "buffer" }))
    }
  } finally {
    if (parent !== root) await parent.close()
  }
}

type Entry = { digest: string; executable: boolean; path: string }

// Resolve against the regular-file snapshot, never the live checkout. Copy only
// already captured files so ignore rules and the worker's link-free format hold.
async function materializeLink(tree: string, path: string, target: string, entries: Entry[], signal: AbortSignal) {
  const invalid = () => new Error(`Workshop cannot snapshot ${JSON.stringify(path)}: tracked symlink must point to captured source inside the checkout`)
  if (!target || target.startsWith("/") || /[\0\\]/.test(target)) throw invalid()
  const parts = path.split("/").slice(0, -1)
  const components = target.split("/")
  for (const [index, part] of components.entries()) {
    if (part === "..") {
      if (!parts.length) throw invalid()
      parts.pop()
    } else if (part && part !== ".") {
      parts.push(part)
    }
    const candidate = parts.join("/")
    if (candidate && !included(candidate)) throw invalid()
    if (part && part !== "." && part !== ".." && index < components.length - 1 && !(await lstat(join(tree, candidate)).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
    }))?.isDirectory()) throw invalid()
  }
  const source = parts.join("/")
  if (!source || path.startsWith(`${source}/`)) throw invalid()
  const matches = entries.filter((entry) => entry.path === source || entry.path.startsWith(`${source}/`))
  if (!matches.length) throw invalid()
  const aliases = []
  for (const entry of matches) {
    signal.throwIfAborted()
    const alias = path + entry.path.slice(source.length)
    const local = join(tree, alias)
    await mkdir(dirname(local), { recursive: true, mode: 0o700 })
    await copyFile(join(tree, entry.path), local, fs.COPYFILE_EXCL)
    await chmod(local, entry.executable ? 0o755 : 0o644)
    aliases.push({ ...entry, path: alias })
  }
  return aliases
}

// Python's canonical manifest used ensure_ascii=true; retain the digest for existing jobs.
const asciiJSON = (value: unknown) => JSON.stringify(value).replace(/[\x7f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)

export async function snapshot(directory: string, destination: string, signal: AbortSignal) {
  const manifest = join(destination, "manifest.json")
  if (await exists(manifest)) return sha(await readFile(manifest))
  const root = await checkoutRoot(directory, signal)
  const list = async (...args: string[]) => (await git(root, signal, "ls-files", "-z", ...args)).toString("latin1").split("\0")
  const files = new Set(await list("--others", "--exclude-standard"))
  const trackedLinks = new Set<string>()
  for (const record of await list("--cached", "--stage")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    const name = record.slice(tab + 1)
    files.add(name)
    if (record.startsWith("120000 ")) trackedLinks.add(name)
  }
  for (const file of await list("--cached", "--ignored", "--exclude-standard")) files.delete(file)
  const ignore = join(root, ".workshopignore")
  if (await exists(ignore) && (await lstat(ignore)).isFile()) {
    for (const scope of ["--cached", "--others"]) {
      for (const file of await list(scope, "--ignored", `--exclude-from=${ignore}`)) files.delete(file)
    }
  }
  if ((await git(root, signal, "ls-files", "--unmerged", "-z")).length) throw new Error("Resolve Git conflicts before synchronizing")
  const staged = await mkdtemp(join(dirname(destination), ".snapshot-"))
  try {
    await mkdir(join(staged, "tree"), { mode: 0o700 })
    const entries: Entry[] = []
    const links = new Map<string, string>()
    const rootFd = await open(root, fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW)
    try {
      for (const name of [...files].sort()) {
        signal.throwIfAborted()
        if (!name) continue
        const path = relative(utf8.decode(Buffer.from(name, "latin1")))
        if (!included(path)) continue
        let input
        try { input = await openSource(rootFd, path, trackedLinks.has(name)) } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === "ENOENT") continue
          if (code === "ELOOP" || code === "ENOTDIR") {
            throw new Error(`Workshop cannot snapshot ${JSON.stringify(path)}: source paths must not traverse symlinks and parent components must be directories`, { cause: error })
          }
          throw error
        }
        if (typeof input === "string") {
          links.set(path, input)
          continue
        }
        try {
          const before = await input.stat({ bigint: true })
          if (!before.isFile()) throw new Error(`Only regular source files are supported: ${path}`)
          const executable = !!(before.mode & 0o111n)
          const local = join(staged, "tree", path)
          await mkdir(dirname(local), { recursive: true, mode: 0o700 })
          const output = await open(local, "wx", 0o600)
          const hash = createHash("sha256")
          try {
            const buffer = Buffer.allocUnsafe(1024 * 1024)
            while (true) {
              signal.throwIfAborted()
              const { bytesRead } = await input.read(buffer)
              if (!bytesRead) break
              const chunk = buffer.subarray(0, bytesRead)
              hash.update(chunk)
              for (let offset = 0; offset < bytesRead;) offset += (await output.write(chunk, offset, bytesRead - offset)).bytesWritten
            }
          } finally { await output.close() }
          const after = await input.stat({ bigint: true })
          if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) throw new Error(`Source changed during capture: ${path}`)
          await chmod(local, executable ? 0o755 : 0o644)
          entries.push({ digest: hash.digest("hex"), executable, path })
        } finally { await input.close() }
      }
    } finally { await rootFd.close() }
    const aliases: Entry[] = []
    for (const [path, target] of links) aliases.push(...await materializeLink(join(staged, "tree"), path, target, entries, signal))
    entries.push(...aliases)
    if (aliases.length) entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    await writeFile(join(staged, "manifest.json"), asciiJSON(entries), { mode: 0o600 })
    signal.throwIfAborted()
    try { await rename(staged, destination) } catch (error) { if (!await exists(manifest)) throw error }
    return sha(await readFile(manifest))
  } finally { await remove(staged) }
}
