import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import type { ActionMethods, ActionTarget, ConfirmDiscard, DiscardPlan, FileState } from "../../shared/actions.ts"
import type { Worktree } from "../../shared/provider.ts"
import { gitCommand, gitRegistration } from "./git.ts"
import type { GitOptions } from "./index.ts"
import { ProviderError, run } from "./process.ts"
import { reviewPath } from "./paths.ts"

const lifetime = 5 * 60_000
const maxSize = 32 * 1024 * 1024
const stale = () => new ProviderError("DISCARD_STALE", "The file, index or branch changed. Review a new discard plan.")
const denied = () => new ProviderError("ACCESS_DENIED", "Discard requires an unprotected regular file of at most 32 MiB")
const invalid = () => new ProviderError("INVALID_RESPONSE", "Invalid file action response")
const unavailable = () => new ProviderError("WORKTREE_UNAVAILABLE", "Rediscover the selected worktree")

function safe(path: string) {
  return reviewPath(path) && !/[\x00-\x1f\x7f]/.test(path)
}

// Missing files are expected for deletions. Never follow a link, including a dangling one.
async function workingFile(root: string, path: string) {
  if (!safe(path)) throw denied()
  let name = root
  const parts = path.split("/")
  for (const [i, part] of parts.entries()) {
    name = join(name, part)
    const info = await lstat(name).catch(error => {
      if (error.code === "ENOENT") return undefined
      throw denied()
    })
    if (!info) return null
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.size > maxSize) throw denied()
  }
  if (await realpath(name) !== name) throw denied()
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxSize) throw denied()
    const hash = createHash("sha256")
    const buffer = Buffer.alloc(65536)
    let total = 0
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      total += bytesRead
      if (total > maxSize) throw denied()
      hash.update(buffer.subarray(0, bytesRead))
    }
    if (total !== info.size) throw stale()
    return [info.mode, hash.digest("hex")]
  } finally {
    await file.close()
  }
}

// Restrict eligibility to tracked changes. A full status is necessary because a
// path-limited status can turn one staged rename into a deletion or an addition.
function change(status: string, path: string) {
  const records = status.split("\0")
  for (let i = 0; records[i]; i++) {
    const xy = records[i].slice(0, 2), name = records[i].slice(3)
    const oldPath = /[RC]/.test(xy) ? records[++i] : undefined
    if (name !== path && !(xy.includes("R") && oldPath === path)) continue
    if (oldPath && !safe(oldPath)) throw denied()
    const kind = xy.includes("U") || xy === "AA" || xy === "DD" ? "conflicted" :
      xy.includes("R") ? "renamed" : xy.includes("C") ? "copied" :
      xy.startsWith("A") ? "added" : xy.includes("D") ? "deleted" : "modified"
    return { xy, name, oldPath, kind } as const
  }
}

type Preview = Omit<DiscardPlan, "token" | "expiresAt">
type Snapshot = { state: FileState; plan?: Preview & { guard: string; args: string[] } }

async function snapshot(tree: Worktree, path: string, options: GitOptions, signal?: AbortSignal): Promise<Snapshot> {
  const { root } = tree
  // An inherited override would make `git -C` act on another checkout or index.
  if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"].some(key => process.env[key] !== undefined)) throw unavailable()
  if (!isAbsolute(root) || await realpath(root).catch(() => null) !== root) throw unavailable()
  const current = await gitRegistration(root, signal, options.git)
  if (!current || current.root !== root || current.worktreeId !== tree.worktreeId || current.repositoryId !== tree.repositoryId) {
    throw unavailable()
  }
  const git = async (args: string[], accept?: number[]) => {
    const result = await run([...(options.git ?? gitCommand), "--literal-pathspecs", "-C", root, ...args], {
      ...options, signal, accept, env: { GIT_OPTIONAL_LOCKS: "0" },
    })
    return result.status ? "" : result.stdout.replace(/\n$/, "")
  }
  const selected = await workingFile(root, path)
  const [branch, head, status] = await Promise.all([
    git(["symbolic-ref", "-q", "HEAD"], [1]),
    git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], [1]),
    git(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--renames"]),
  ])
  const item = change(status, path)
  if (!item) {
    const tracked = await git(["ls-files", "-z", "--", path])
    return { state: { canDiscard: false, ...(selected && !tracked && { workingStatus: "untracked" as const }) } }
  }
  const { name, kind, oldPath, xy } = item
  const state: FileState = { canDiscard: false, workingStatus: kind, ...(oldPath && { oldPath }) }
  if (kind === "conflicted" || xy.includes("T")) return { state }
  const paths = kind === "renamed" ? [name, oldPath!] : [name]
  const contents = await Promise.all(paths.map(p => p === path ? selected : workingFile(root, p)))
  // A new untracked file at a staged deletion or rename source must survive.
  if ((xy.startsWith("D") && contents[0]) || contents[1]) return { state }
  const index = await git(["ls-files", "--stage", "-v", "-z", "--", ...paths])
  const original = head ? await git(["ls-tree", "-l", "-z", head, "--", ...paths]) : ""
  const added = kind === "added" || kind === "copied" || kind === "renamed"
  const restore = kind === "renamed" ? oldPath : added ? undefined : name
  // Do not let a pathspec expand into a directory, submodule or symlink.
  if (index) {
    const staged = /^H 100(?:644|755) ([0-9a-f]+) 0\t/.exec(index)
    if (!staged || index.slice(staged[0].length) !== name + "\0") throw denied()
    const size = Number(await git(["cat-file", "-s", staged[1]]))
    if (!Number.isSafeInteger(size) || size > maxSize) throw denied()
  }
  if (!index && !xy.startsWith("D")) return { state }
  const blob = /^100(?:644|755) blob [0-9a-f]+ +([0-9]+)\t/.exec(original)
  if (restore ? !blob || Number(blob[1]) > maxSize || original.slice(blob[0].length) !== restore + "\0" : !!original) throw denied()
  if (!head && (!branch || !added)) return { state }
  const args = head ? ["restore", `--source=${head}`, "--staged", "--worktree", "--", ...paths] : ["rm", "-f", "--", name]
  const description = kind === "renamed" ? "Remove the moved destination and restore the original path to HEAD." :
    added ? "Remove the newly added file and its staged changes." : "Restore the file and its index entry to HEAD."
  const commands = [["git", "--literal-pathspecs", ...args].map(arg => JSON.stringify(arg)).join(" ")]
  const guard = createHash("sha256").update(JSON.stringify([root, branch, head, index, contents, xy, paths, args])).digest("hex")
  return { state: { ...state, canDiscard: true }, plan: { guard, args, paths, commands, description } }
}

type ActionCall = <K extends keyof ActionMethods>(method: K, input: ActionMethods[K][0], signal?: AbortSignal) => Promise<ActionMethods[K][1]>
type Pending = {
  target: ActionTarget
  root: string
  providerId: string
  expiresAt: number
  guard: string
}

export function createFileActions(options: GitOptions = {}, providers = new Map<string, ActionCall>()) {
  const trees = new Map<string, Worktree>()
  const plans = new Map<string, Pending>()
  const busy = new Set<string>()

  function register(worktrees: readonly Worktree[]) {
    for (const tree of worktrees) trees.set(tree.worktreeId, tree)
  }

  function select({ worktreeId, repositoryId, path }: ActionTarget) {
    if (!safe(path)) throw denied()
    const tree = trees.get(worktreeId)
    if (!tree || tree.repositoryId !== repositoryId || (tree.availability && tree.availability !== "available")) throw unavailable()
    const providerId = tree.provider?.id ?? "git"
    const capabilities = tree.provider?.capabilities as { fileActions?: boolean } | undefined
    const provider = capabilities?.fileActions && providerId !== "git" ? providers.get(providerId) : undefined
    const remote: ActionCall | undefined = provider && ((method, input, signal) =>
      provider(method, { ...input, worktreeId: tree.nativeWorktreeId ?? worktreeId }, signal))
    return { tree, providerId, remote, target: { worktreeId, repositoryId, path } }
  }

  async function inspect(input: ActionTarget, signal?: AbortSignal): Promise<FileState> {
    const { tree, providerId, remote, target } = select(input)
    if (providerId === "git") return (await snapshot(tree, target.path, options, signal)).state
    if (!remote) return { canDiscard: false }
    const { canDiscard, workingStatus, oldPath } = await remote("file.inspect", target, signal)
    if (typeof canDiscard !== "boolean" || (oldPath !== undefined && !safe(oldPath)) ||
        (canDiscard && (workingStatus === "conflicted" || workingStatus === "untracked")) ||
        (workingStatus !== undefined && !["modified", "added", "deleted", "copied", "renamed", "untracked", "conflicted"].includes(workingStatus))) throw invalid()
    return { canDiscard, ...(workingStatus && { workingStatus }), ...(oldPath && { oldPath }) }
  }

  async function prepareDiscard(input: ActionTarget, signal?: AbortSignal): Promise<DiscardPlan> {
    const { tree, providerId, remote, target } = select(input)
    const token = randomUUID()
    let expiresAt = Date.now() + lifetime
    let preview: Preview, guard: string
    if (remote) {
      const plan = await remote("file.prepareDiscard", target, signal)
      if (typeof plan.token !== "string" || !plan.token || !Number.isSafeInteger(plan.expiresAt) ||
          !Array.isArray(plan.paths) || !plan.paths.includes(target.path) || !plan.paths.every(safe) || plan.paths.length > 2 ||
          !Array.isArray(plan.commands) || !plan.commands.length || !plan.commands.every(c => typeof c === "string" && c) ||
          typeof plan.description !== "string" || !plan.description) throw invalid()
      guard = plan.token
      expiresAt = Math.min(expiresAt, plan.expiresAt)
      preview = { paths: plan.paths, commands: plan.commands, description: plan.description }
    } else {
      if (providerId !== "git") throw new ProviderError("UNSUPPORTED_METHOD", "Provider does not support discard")
      const { plan } = await snapshot(tree, target.path, options, signal)
      if (!plan) throw new ProviderError("NOT_DISCARDABLE", "No safely discardable changes to this file")
      guard = plan.guard
      preview = { paths: plan.paths, commands: plan.commands, description: plan.description }
    }
    const now = Date.now()
    if (expiresAt <= now) throw stale()
    for (const [key, plan] of plans) if (plan.expiresAt <= now) plans.delete(key)
    plans.set(token, { target, root: tree.root, providerId, expiresAt, guard })
    return { ...preview, token, expiresAt }
  }

  async function discard(input: ConfirmDiscard, signal?: AbortSignal): Promise<{ discarded: true }> {
    if (input.confirmed !== true) throw new ProviderError("CONFIRMATION_REQUIRED", "Confirm the discard plan first")
    const plan = plans.get(input.token)
    plans.delete(input.token)
    if (!plan || plan.expiresAt <= Date.now()) throw stale()
    const { tree, providerId, remote, target } = select(input)
    if (target.path !== plan.target.path || target.worktreeId !== plan.target.worktreeId ||
        target.repositoryId !== plan.target.repositoryId || tree.root !== plan.root || providerId !== plan.providerId ||
        busy.has(tree.worktreeId)) throw stale()
    busy.add(tree.worktreeId)
    try {
      if (remote) {
        const result = await remote("file.discard", { ...target, token: plan.guard, confirmed: true }, signal)
        if (result.discarded !== true) throw invalid()
      } else {
        if (providerId !== "git") throw stale()
        const current = await snapshot(tree, target.path, options, signal)
        if (!current.plan || plan.guard !== current.plan.guard || plan.expiresAt <= Date.now()) throw stale()
        await run([...(options.git ?? gitCommand), "--literal-pathspecs", "-C", tree.root, ...current.plan.args], { ...options, signal })
      }
      return { discarded: true }
    } finally {
      busy.delete(tree.worktreeId)
    }
  }

  return { register, inspect, prepareDiscard, discard }
}
