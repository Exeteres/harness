import { createHash, randomUUID } from "node:crypto"
import type { ComparisonInput, ProviderFailure, ProviderInfo, ProviderMethod, ProviderMethods, Worktree } from "../../shared/provider.ts"
import { gitProvider } from "./git.ts"
import { createFileActions } from "./actions.ts"
import { externalProvider } from "./external.ts"
import { ProviderError, type Limits } from "./process.ts"
import { reviewPath } from "./paths.ts"
export { ProviderError }

export type GitOptions = Limits & { git?: string[]; base?: string }
export type RegistryOptions = Limits & {
  roots?: () => Promise<string[]>
  gitRoots?: () => string[]
  comparisonOwners?: { bind(token: string, binding: string): void; matches(token: string, binding: string): boolean }
  repositories?: string[]
  providers?: Record<string, { command: string[]; timeoutMs?: number; maxOutputBytes?: number }>
  git?: string[] | false
  base?: string
  migrate?: (trees: Worktree[], complete: boolean, scope?: string) => void
}

export type Registry = <K extends ProviderMethod>(
  method: K, params: ProviderMethods[K][0], signal?: AbortSignal,
) => Promise<ProviderMethods[K][1]>

export function treeKey(providerId: string, repositoryId: string, nativeId: string) {
  if (providerId === "git") return nativeId // already includes both Git identities
  return "wb1:" + createHash("sha256").update(JSON.stringify([providerId, repositoryId, nativeId])).digest("hex")
}

function failure(providerId: string, error: unknown) {
  return error instanceof ProviderError ? new ProviderError(error.code, error.message, error.retryable, providerId)
    : new ProviderError("UNAVAILABLE", "Provider unavailable", true, providerId)
}

export function createRegistry(options: RegistryOptions = {}) {
  const gitOptions = { ...options, git: options.git || undefined }
  const providers = new Map<string, Registry>()
  if (options.git !== false) providers.set("git", gitProvider(gitOptions))
  for (const [id, config] of Object.entries(options.providers ?? {})) {
    if (!id || id === "git" || !config.command.length) throw new Error("Invalid review provider configuration")
    providers.set(id, externalProvider(config.command, {
      timeoutMs: config.timeoutMs, maxBytes: config.maxOutputBytes, diagnostics: options.diagnostics,
    }))
  }
  const actions = createFileActions(gitOptions, providers)
  const owners = new Map<string, Worktree>()
  const metadata = new Map<string, ProviderInfo>()
  const comparisons = new Map<string, { providerId: string; repositoryId: string; worktreeId: string; nativeWorktreeId: string;
    nativeId: string; token: string; binding: string; paths?: Set<string> }>()
  const bindings = new Map<string, string | null>()
  const ownership = options.comparisonOwners ?? {
    bind(token: string, binding: string) {
      bindings.set(token, bindings.has(token) && bindings.get(token) !== binding ? null : binding)
    },
    matches: (token: string, binding: string) => bindings.get(token) === binding,
  }
  function lookup(id: string) {
    const provider = providers.get(id)
    if (!provider) throw new ProviderError("UNAVAILABLE", "Unknown review provider", false, id)
    return provider
  }
  async function describe(id: string, signal?: AbortSignal) {
    const cached = metadata.get(id)
    if (cached) return cached
    const info = await lookup(id)("provider.describe", {}, signal)
    const configured = { ...info, id }
    metadata.set(id, configured)
    return configured
  }

  async function discover(directory: string, signal?: AbortSignal, externalOnly = false, scope?: string) {
    const ids = scope ? [scope] : [...providers.keys()].filter(id => !externalOnly || id !== "git")
    const results = await Promise.all(ids.map(async id => {
      const trees = new Map<string, Worktree>()
      const errors: ProviderFailure[] = []
      function report(error: unknown) {
        signal?.throwIfAborted()
        const { code, message, retryable } = failure(id, error)
        errors.push({ providerId: id, code, message, retryable })
      }
      try {
        const provider = lookup(id)
        const info = await describe(id, signal)
        const roots = new Set([directory])
        if (id === "git") {
          for (const root of options.repositories ?? []) roots.add(root)
          for (const root of options.gitRoots?.() ?? []) roots.add(root)
          try { for (const root of await options.roots?.() ?? []) roots.add(root) } catch (error) { report(error) }
        }
        const seen = new Set<string>()
        for (const root of roots) {
          if (id === "git" && (!root || seen.has(root))) continue
          try {
            const result = await provider("worktree.list", { directory: root }, signal)
            for (const tree of result.worktrees) {
              const nativeWorktreeId = tree.worktreeId
              const worktreeId = treeKey(id, tree.repositoryId, nativeWorktreeId)
              if (id !== "git" && trees.has(worktreeId)) {
                trees.clear()
                throw new ProviderError("DUPLICATE_ID", "Duplicate provider checkout identity")
              }
              trees.set(worktreeId, { ...tree, worktreeId, nativeWorktreeId, provider: info })
              seen.add(tree.root)
            }
          } catch (error) { report(error) }
        }
      } catch (error) { report(error) }
      return { trees: [...trees.values()], errors }
    }))
    signal?.throwIfAborted()
    const errors = results.flatMap(result => result.errors)
    const worktrees = results.flatMap(result => result.trees)
    if (!externalOnly) {
      options.migrate?.(worktrees, !scope && !errors.length, scope)
      for (const [key, tree] of owners) if (ids.includes(tree.provider!.id)) owners.delete(key)
      for (const tree of worktrees) owners.set(tree.worktreeId, tree)
      actions.register(worktrees)
    }
    return { worktrees, ...(errors.length ? { errors } : {}) }
  }

  const call = (async (method: ProviderMethod, params: ProviderMethods[ProviderMethod][0], signal?: AbortSignal) => {
    if (method === "worktree.list") {
      const { directory, providerId } = params as ProviderMethods[typeof method][0]
      return discover(directory ?? "", signal, false, providerId)
    }
    let id: string | undefined
    try {
      if (method === "provider.describe") {
        id = (params as ProviderMethods[typeof method][0]).providerId ?? providers.keys().next().value
        if (!id) throw new ProviderError("UNAVAILABLE", "No review providers configured")
        return await describe(id, signal)
      }
      if (method === "comparison.files" || method === "comparison.diff") {
        const input = params as ProviderMethods[typeof method][0]
        const handle = comparisons.get(input.comparisonId)
        if (!handle) throw new ProviderError("COMPARISON_STALE", "Resolve the comparison again")
        id = handle.providerId
        const provider = lookup(id)
        const comparisonId = handle.nativeId
        const validate = () => {
          const tree = owners.get(handle.worktreeId)
          if (comparisons.get(input.comparisonId) !== handle || !tree || tree.provider?.id !== id ||
              tree.repositoryId !== handle.repositoryId || tree.nativeWorktreeId !== handle.nativeWorktreeId ||
              (tree.availability && tree.availability !== "available"))
            throw new ProviderError("COMPARISON_STALE", "Worktree or comparison unavailable")
          if (id !== "git" && !ownership.matches(handle.token, handle.binding))
            throw new ProviderError("COMPARISON_STALE", "Provider reused a comparison token across worktrees or snapshots")
        }
        validate()
        if (method === "comparison.files" || !handle.paths) {
          const result = await provider("comparison.files", { comparisonId }, signal)
          validate()
          const files = result.files.filter(file => reviewPath(file.path) && (!file.oldPath || reviewPath(file.oldPath)))
          handle.paths = new Set(files.map(file => file.path))
          if (method === "comparison.files") return { files }
        }
        const { path, context } = input as ProviderMethods[typeof method][0]
        if (!handle.paths.has(path)) throw new ProviderError("ACCESS_DENIED", "Path unavailable in this comparison")
        const diff = await provider(method, { comparisonId, path, context }, signal)
        validate()
        return diff
      }
      const input = params as ComparisonInput
      const tree = owners.get(input.worktreeId)
      id = tree?.provider?.id
      if (!tree || !id || tree.repositoryId !== input.repositoryId || (tree.availability && tree.availability !== "available"))
        throw new ProviderError(method === "comparison.resolve" ? "COMPARISON_STALE" : "WORKTREE_UNAVAILABLE", "Rediscover this worktree")
      if (method === "file.inspect") return await actions.inspect(params as ProviderMethods[typeof method][0], signal)
      if (method === "file.prepareDiscard") return await actions.prepareDiscard(params as ProviderMethods[typeof method][0], signal)
      if (method === "file.discard") return await actions.discard(params as ProviderMethods[typeof method][0], signal)
      if (!tree.provider!.modes.includes(input.mode)) throw new ProviderError("UNSUPPORTED_MODE", "Unsupported comparison mode")
      const result = await lookup(id)("comparison.resolve", {
        repositoryId: tree.repositoryId, worktreeId: tree.nativeWorktreeId!, mode: input.mode,
      }, signal)
      const token = createHash("sha256").update(JSON.stringify([id, result.comparisonId])).digest("hex")
      const binding = createHash("sha256").update(JSON.stringify([tree.repositoryId, tree.worktreeId,
        tree.nativeWorktreeId, result.snapshotId, result.mode])).digest("hex")
      if (id !== "git") ownership.bind(token, binding)
      const comparisonId = `wb1:${randomUUID()}`
      comparisons.set(comparisonId, { providerId: id, repositoryId: tree.repositoryId, worktreeId: tree.worktreeId,
        nativeWorktreeId: tree.nativeWorktreeId!, nativeId: result.comparisonId, token, binding })
      if (comparisons.size > 2048) comparisons.delete(comparisons.keys().next().value!)
      return { ...result, comparisonId }
    } catch (error) {
      signal?.throwIfAborted()
      throw id ? failure(id, error) : error
    }
  }) as Registry
  return Object.assign(call, { providerIds: [...providers.keys()], externalTrees: (signal: AbortSignal) => discover("", signal, true) })
}
