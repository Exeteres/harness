import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { modes, type ChangedFile, type Comparison, type ComparisonInput, type Worktree } from "../../shared/provider.ts"
import type { Registry, GitOptions } from "./index.ts"
import { ProviderError, run } from "./process.ts"
import { reviewPath } from "./paths.ts"
import type { Progress } from "./batch.ts"
import type { patchIndex } from "./patch-index.ts"

const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
const stale = () => new ProviderError("COMPARISON_STALE", "Resolve this comparison again")
const statuses: Record<string, ChangedFile["status"]> = {
  A: "added",
  D: "deleted",
  M: "modified",
  T: "modified",
  R: "renamed",
  C: "copied",
  U: "conflicted",
}

// Branches and checkout paths may change. The administrative directory belongs
// to this registration and is recreated when Git reuses a worktree name.
async function identity(directory: string) {
  const { dev, ino, birthtimeNs } = await stat(directory, { bigint: true })
  return { id: hash(String(dev), String(ino), String(birthtimeNs)), created: Number(birthtimeNs / 1_000_000n) }
}

export const gitCommand = ["git"]

// Recheck the checkout registration on cache hits, without computing a tree or
// invoking Git. Linked worktrees point through a gitfile to their own admin dir.
export async function liveRegistration(root: string, worktreeId: string) {
  try {
    const marker = join(root, ".git")
    const info = await stat(marker)
    let admin = marker, common = marker
    if (!info.isDirectory()) {
      if (!info.isFile() || info.size > 4096) return false
      const location = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(marker, "utf8"))
      if (!location) return false
      admin = resolve(root, location[1])
      try { common = resolve(admin, (await readFile(join(admin, "commondir"), "utf8")).trimEnd()) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        common = admin
      }
    }
    const checkout = await identity(admin)
    const repository = common === admin ? checkout : await identity(common)
    return `git:${repository.id}:${checkout.id}` === worktreeId
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ESTALE", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
    throw error
  }
}

// Resolve only the checkout containing the session, never its siblings.
export async function gitRegistration(directory: string, signal?: AbortSignal, git = gitCommand) {
  const { stdout, status } = await run([...git, "-C", directory, "rev-parse", "--path-format=absolute",
    "--git-common-dir", "--absolute-git-dir", "--show-toplevel"], { signal, accept: [128], env: { GIT_OPTIONAL_LOCKS: "0" } })
  if (status) return
  const [common, admin, root, ...extra] = stdout.replace(/\n$/, "").split("\n")
  if (!common || !admin || !root || extra.length) throw stale()
  const [repository, checkout] = await Promise.all([identity(common), identity(admin)])
  const repositoryId = `git:${repository.id}`
  return { repositoryId, worktreeId: `${repositoryId}:${checkout.id}`, common, root, created: checkout.created }
}

function parseFiles(names: string, stats: string, untracked: Set<string>) {
  const fields = names.split("\0")
  const counts = stats.split("\0")
  const files: ChangedFile[] = []
  let j = 0
  for (let i = 0; fields[i];) {
    const raw = fields[i++]
    const status = statuses[raw.slice(raw.lastIndexOf(" ") + 1)[0]]
    const moved = status === "renamed" || status === "copied"
    const oldPath = moved ? fields[i++] : undefined
    const path = fields[i++]
    const [added, deleted] = counts[j++].split("\t")
    if (moved) j += 2
    const binary = added === "-"
    files.push({
      path,
      fingerprint: raw,
      ...(oldPath !== undefined && { oldPath }),
      status: status === "added" && untracked.has(path) ? "untracked" : status,
      binary,
      ...(binary ? {} : { additions: Number(added), deletions: Number(deleted) }),
    })
  }
  return files
}

type Warm = Pick<ReturnType<ReturnType<typeof patchIndex>["begin"]>, "save" | "reuse"> & {
  previous?: string
  hints?: ReadonlySet<string>
  changed?: Progress
  publish(comparison: Comparison, files: ChangedFile[]): void
}

// Match the NUL-delimited raw records, never the quoted patch headers. Hunk
// content has a prefix, so only a new file can start a line with `diff --git `.
function splitPatches(files: ChangedFile[], limit: number, save: Warm["save"]) {
  const marker = Buffer.from("\ndiff --git ")
  let tail = Buffer.alloc(0), size = 0, index = 0, header = true, second = false
  let chunks: Buffer[] = []
  function append(part: Buffer) {
    size += part.length
    if (size <= limit) chunks.push(part)
    else chunks = []
  }
  function finish() {
    const file = files[index]
    if (!file) throw stale()
    // A type change is emitted as a deletion followed by an addition.
    if (!second && file.fingerprint!.endsWith(" T")) { second = true; return }
    const truncated = size > limit
    const patch = truncated ? "" : Buffer.concat(chunks).toString("utf8")
    if (!truncated && !patch.startsWith("diff --git ")) throw stale()
    save(file, { format: "unified", patch, binary: !!file.binary, truncated })
    index++; second = false; chunks = []; size = 0
  }
  return {
    consume(chunk: Uint8Array) {
      let data = Buffer.concat([tail, chunk])
      if (header) {
        const end = data.indexOf("\0\0")
        if (end < 0) {
          if (data.length > limit) throw new ProviderError("OUTPUT_LIMIT", "Git metadata too large")
          tail = data; return
        }
        const raw = data.toString("utf8", 0, end).split("\0")
        let i = 0
        for (const file of files) {
          if (!file.fingerprint!.endsWith(`:${raw[i++]}`) || (file.oldPath && raw[i++] !== file.oldPath) || raw[i++] !== file.path) throw stale()
        }
        if (i !== raw.length) throw stale()
        header = false
        data = data.subarray(end + 2)
      }
      let start = 0
      for (let at = data.indexOf(marker); at >= 0; at = data.indexOf(marker, start)) {
        append(data.subarray(start, at + 1))
        finish()
        start = at + 1
      }
      const cut = Math.max(start, data.length - marker.length + 1)
      append(data.subarray(start, cut))
      tail = Buffer.from(data.subarray(cut))
    },
    end() {
      if (header) throw stale()
      append(tail); finish()
      if (index !== files.length) throw stale()
    },
  }
}

export function gitProvider(options: GitOptions) {
  const trees = new Map<string, Worktree>()
  const comparisons = new Map<string, ComparisonInput>()

  function client(directory: string, signal?: AbortSignal, env?: Record<string, string>) {
    return async (args: string[], accept?: number[], consume?: (chunk: Uint8Array) => void, stdin?: string) => {
      const { stdout, status } = await run(
        [...(options.git ?? gitCommand), "--literal-pathspecs", "-C", directory, ...args],
        {
          ...options,
          signal,
          accept,
          consume,
          stdin,
          env: { GIT_OPTIONAL_LOCKS: "0", ...env },
        },
      )
      return status ? "" : stdout.replace(/\n$/, "")
    }
  }

  async function inspect(root: string, signal?: AbortSignal) {
    return gitRegistration(root, signal, options.git)
  }

  async function list(directory: string, signal?: AbortSignal) {
    const git = client(directory, signal)
    let records: string
    try {
      records = await git(["worktree", "list", "--porcelain", "-z"], [128])
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof ProviderError) || !error.retryable) throw error
      records = await git(["worktree", "list", "--porcelain", "-z"], [128])
    }
    const worktrees = []
    for (const record of records.split("\0\0")) {
      if (!record) continue
      const [location, ...fields] = record.split("\0")
      if (fields.includes("bare") || fields.some((field) => field.startsWith("prunable"))) continue
      const root = location.slice("worktree ".length)
      const ids = await inspect(root, signal)
      if (!ids) continue
      const branch = fields.find((field) => field.startsWith("branch "))?.replace(/^branch refs\/heads\//, "")
      const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5)
      const tree = {
        repositoryId: ids.repositoryId,
        worktreeId: ids.worktreeId,
        id: ids.worktreeId,
        root,
        name: basename(root),
        availability: "available" as const,
        ...(branch && { branch }),
        ...(head && !/^0+$/.test(head) && { headRevision: head }),
      }
      trees.set(tree.worktreeId, tree)
      worktrees.push(tree)
    }
    return { worktrees }
  }

  async function snapshot(
    input: ComparisonInput,
    signal?: AbortSignal,
    expected?: string,
    diff?: { path: string; context: number },
    warm?: Warm,
  ) {
    const tree = trees.get(input.worktreeId)
    if (!tree || tree.repositoryId !== input.repositoryId) throw stale()
    const { root } = tree
    const allowed = (path: string) => reviewPath(path) && !(options.dataDirectory &&
      (join(root, path) === options.dataDirectory || join(root, path).startsWith(options.dataDirectory + "/")))
    const ids = await inspect(root, signal)
    if (ids?.worktreeId !== input.worktreeId) throw stale()
    const git = client(root, signal)
    const { mode } = input
    if (!modes.includes(mode)) throw new ProviderError("INVALID_MODE", "Unsupported comparison mode")
    const revision = (ref: string) =>
      git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], ref === "@{upstream}" ? [1, 128] : [1])
    const headRevision = (await revision("HEAD")) || null
    let baseRevision = headRevision
    if ((mode === "all" || mode === "branch") && headRevision) {
      if (options.base) baseRevision = null
      for (const ref of options.base ? [options.base] : ["origin/HEAD", "main", "master", "@{upstream}"]) {
        const target = await revision(ref)
        if (!target) continue
        baseRevision = await git(["merge-base", target, headRevision])
        break
      }
      if (options.base && !baseRevision) {
        if (expected) throw stale()
        throw new ProviderError("INVALID_BASE", "Unknown base revision")
      }
    }

    // Freeze mutable inputs as Git trees in a private object store. The real
    // index and object database remain untouched, including on cancellation.
    const temp = await mkdtemp(join(tmpdir(), "workboard-"))
    try {
      const index = join(temp, "index")
      const objects = join(temp, "objects")
      await mkdir(objects)
      const isolated = client(root, signal, {
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(await realpath(join(ids.common, "objects"))),
      })
      let from = baseRevision || (await isolated(["mktree"]))
      let to = headRevision || from
      const untracked = new Set<string>()
      if (mode !== "branch") {
        const source = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"])
        try {
          // A newer index makes Git trust same-size edits in the original index tick.
          // Round down before converting to seconds, never forward through a float.
          const { mtimeNs } = await stat(source, { bigint: true })
          await copyFile(source, index)
          const seconds = Number(mtimeNs / 1_000_000_000n)
          await utimes(index, seconds, seconds)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        if (mode === "unstaged") baseRevision = from = await isolated(["write-tree"])
        if (mode !== "staged") {
          const paths = await isolated(["ls-files", "-z", "--others", "--exclude-standard"])
          for (const path of paths.split("\0")) if (allowed(path)) untracked.add(path)
          const tracked = await isolated(["ls-files", "-z", "--modified", "--deleted", "--deduplicate"])
          const selected = [...new Set([...tracked.split("\0").filter(allowed), ...untracked])]
          if (selected.length) {
            const file = join(temp, "paths")
            await Bun.write(file, selected.join("\0") + "\0")
            await isolated(["add", "-A", `--pathspec-from-file=${file}`, "--pathspec-file-nul"])
          }
        }
        to = await isolated(["write-tree"])
      }
      const snapshotId = hash(input.worktreeId, mode, from, to, headRevision ?? "", JSON.stringify([...untracked]))
      const comparisonId = `git:${snapshotId}`
      if (expected && expected !== comparisonId) throw stale()
      const comparison = { comparisonId, snapshotId, mode, baseRevision, headRevision }
      if (warm?.previous === snapshotId) return comparison
      warm?.changed?.()
      if (!expected && !warm) {
        comparisons.set(comparisonId, { ...input })
        if (comparisons.size > 512) comparisons.delete(comparisons.keys().next().value!)
        return comparison
      }
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", from, to]
      const names = await isolated([...args, "--raw", "--no-abbrev", "-z", "--"])
      const stats = await isolated([...args, "--numstat", "-z", "--"])
      const all = parseFiles(names, stats, untracked)
      const files = all.filter(file => allowed(file.path) && (!file.oldPath || allowed(file.oldPath)))
      if (warm) {
        // Full object IDs and modes catch coalesced edits, staging and rename
        // partners even if the watcher reported only one of the affected paths.
        // Ask once for the diff drivers of all affected paths. A custom
        // function pattern cannot be reconstructed from a cropped patch.
        const defaults = new Set<string>()
        if (files.length) {
          const paths = files.map(file => file.oldPath ?? file.path)
          const config = await isolated(["config", "--get-regexp", "^(core\\.(abbrev|quotepath)|diff\\.(algorithm|indentheuristic|mnemonicprefix|noprefix|srcprefix|dstprefix|interhunkcontext|.*\\.(xfuncname|funcname|binary)))$"], [1])
          const attrs = (await isolated(["check-attr", "-z", "--stdin", "diff"], undefined, undefined,
            paths.join("\0") + "\0")).split("\0")
          for (let i = 0; i < paths.length; i++) {
            if (attrs[3 * i] !== paths[i] || attrs[3 * i + 1] !== "diff") throw stale()
            const driver = attrs[3 * i + 2]
            if (["unspecified", "set"].includes(driver)) defaults.add(files[i].path)
            files[i].fingerprint = `${hash(config, driver)}:${files[i].fingerprint}`
          }
        }
        const pending = files.filter(file => !warm.reuse(file))
        const total = warm.previous ? pending.length : files.length
        let done = total - pending.length
        warm.changed?.(done, total)
        const bulk = pending.length === all.length && !warm.hints?.size
        for (let i = 0; i < pending.length;) {
          const group = bulk ? pending : pending.slice(i, i + 20)
          const paths = bulk ? [] : group.flatMap(f => f.oldPath ? [f.oldPath, f.path] : [f.path])
          const stream = splitPatches(group, options.maxBytes ?? 16 * 1024 * 1024, (file, diff) => {
            signal?.throwIfAborted()
            warm.save(file, diff, true, defaults.has(file.path))
            warm.changed?.(++done, total)
          })
          await isolated([...args, "--raw", "--no-abbrev", "-z", "--patch", "--unified=4", "--", ...paths], undefined, stream.consume)
          stream.end()
          i += group.length
        }
        if ((await inspect(root, signal))?.worktreeId !== input.worktreeId) throw stale()
        warm.publish(comparison, files)
        return comparison
      }
      if (!diff) {
        for (const file of files) delete file.fingerprint
        return { files }
      }
      const file = files.find((item) => item.path === diff.path)
      if (!file || !Number.isSafeInteger(diff.context) || diff.context < 0 || diff.context > 1_000_000) {
        throw new ProviderError("INVALID_PARAMS", "Invalid comparison path or context")
      }
      const paths = file.oldPath ? [file.oldPath, file.path] : [file.path]
      const patch = await isolated([...args, `--unified=${diff.context}`, "--", ...paths])
      return { format: "unified" as const, patch: patch ? patch + "\n" : "", binary: file.binary, truncated: false }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  const call = (async (method, params, signal) => {
    switch (method) {
      case "provider.describe":
        return {
          id: "git",
          name: "Git",
          modes: [...modes],
          versions: [1],
          capabilities: {
            comparisonModes: [...modes],
            contextExpansion: true,
            untrackedFiles: true,
            renames: true,
            immutableSnapshots: false,
            fileActions: true,
          },
        }
      case "worktree.list":
        return list((params as { directory: string }).directory, signal)
      case "comparison.resolve":
        return snapshot(params as ComparisonInput, signal)
      case "comparison.files":
      case "comparison.diff": {
        const { comparisonId } = params as { comparisonId: string }
        const input = comparisons.get(comparisonId)
        if (!input) throw stale()
        return snapshot(
          input,
          signal,
          comparisonId,
          method === "comparison.diff" ? (params as { path: string; context: number }) : undefined,
        )
      }
    }
  }) as Registry
  return Object.assign(call, { snapshot })
}
