import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { modes, type ChangedFile, type Comparison, type ComparisonInput, type Worktree } from "../../shared/provider.ts"
import type { Registry, GitOptions } from "./index.ts"
import { ProviderError, run } from "./process.ts"
import { reviewPath } from "./paths.ts"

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
    const status = statuses[fields[i++][0]]
    const moved = status === "renamed" || status === "copied"
    const oldPath = moved ? fields[i++] : undefined
    const path = fields[i++]
    const [added, deleted] = counts[j++].split("\t")
    if (moved) j += 2
    const binary = added === "-"
    files.push({
      path,
      ...(oldPath !== undefined && { oldPath }),
      status: status === "added" && untracked.has(path) ? "untracked" : status,
      binary,
      ...(binary ? {} : { additions: Number(added), deletions: Number(deleted) }),
    })
  }
  return files
}

type Warm = {
  previous?: string
  publish(comparison: Comparison, files: ChangedFile[]): void
  patch(path: string, context: number, patch: string, binary: boolean, truncated?: boolean): void
}

export function gitProvider(options: GitOptions) {
  const trees = new Map<string, Worktree>()
  const comparisons = new Map<string, ComparisonInput>()

  function client(directory: string, signal?: AbortSignal, env?: Record<string, string>) {
    return async (args: string[], accept?: number[]) => {
      const { stdout, status } = await run(
        [...(options.git ?? gitCommand), "--literal-pathspecs", "-C", directory, ...args],
        {
          ...options,
          signal,
          accept,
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
          for (const path of paths.split("\0")) if (reviewPath(path)) untracked.add(path)
          const tracked = await isolated(["ls-files", "-z", "--modified", "--deleted", "--deduplicate"])
          const selected = [...new Set([...tracked.split("\0").filter(reviewPath), ...untracked])]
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
      if (!expected && !warm) {
        comparisons.set(comparisonId, { ...input })
        if (comparisons.size > 512) comparisons.delete(comparisons.keys().next().value!)
        return comparison
      }
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", from, to]
      const names = await isolated([...args, "--name-status", "-z", "--"])
      const stats = await isolated([...args, "--numstat", "-z", "--"])
      const files = parseFiles(names, stats, untracked).filter(file => reviewPath(file.path) && (!file.oldPath || reviewPath(file.oldPath)))
      if (warm) {
        // Keep one frozen pair of trees alive for the entire scan. Raw -z records
        // identify patches without interpreting quoted or newline-bearing paths.
        async function batch(group: ChangedFile[], context: number): Promise<void> {
          const paths = group.flatMap(f => f.oldPath ? [f.oldPath, f.path] : [f.path])
          let output: string
          try {
            output = await isolated([...args, "--raw", "-z", "--patch", `--unified=${context}`, "--", ...paths])
          } catch (error) {
            if (!(error instanceof ProviderError) || error.code !== "OUTPUT_LIMIT") throw error
            if (group.length === 1) {
              warm!.patch(group[0].path, context, "", !!group[0].binary, true)
              return
            }
            const middle = Math.floor(group.length / 2)
            await batch(group.slice(0, middle), context)
            return batch(group.slice(middle), context)
          }
          const end = output.indexOf("\0\0")
          if (end < 0) throw stale()
          const raw = output.slice(0, end).split("\0")
          const patches = output.slice(end + 2).split(/(?=^diff --git )/m)
          const lookup = new Map(group.map(file => [file.path, file]))
          let i = 0
          for (const patch of patches) {
            const rename = / [RC]\d+$/.test(raw[i++])
            const oldPath = rename ? raw[i++] : undefined
            const path = raw[i++]
            const file = lookup.get(path)
            if (!file || oldPath !== file.oldPath) throw stale()
            lookup.delete(path)
            warm!.patch(path, context, patch.endsWith("\n") ? patch : patch + "\n", !!file.binary)
          }
          if (lookup.size || i !== raw.length) throw stale()
        }
        for (let i = 0; i < files.length; i += 32) {
          const group = files.slice(i, i + 32)
          await batch(group, 3)
          const text = group.filter(f => !f.binary)
          if (text.length) await batch(text, 4)
        }
        if ((await inspect(root, signal))?.worktreeId !== input.worktreeId) throw stale()
        warm.publish(comparison, files)
        return comparison
      }
      if (!diff) return { files }
      const file = files.find((item) => item.path === diff.path)
      if (!file || !Number.isSafeInteger(diff.context) || diff.context < 0 || diff.context > 1_000_000) {
        throw new ProviderError("INVALID_PARAMS", "Invalid comparison path or context")
      }
      const paths = file.oldPath ? [file.oldPath, file.path] : [file.path]
      const patch = await isolated([...args, `--unified=${diff.context}`, "--", ...paths])
      return { format: "unified", patch: patch ? patch + "\n" : "", binary: file.binary, truncated: false }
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
