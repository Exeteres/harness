import { createHash, randomUUID } from "node:crypto"
import type { Comparison, ComparisonInput, Mode, ProviderFailure, ProviderInfo, ProviderMethod, ProviderMethods, Worktree } from "../../shared/provider.ts"
import { gitProvider, liveRegistration } from "./git.ts"
import { createFileActions } from "./actions.ts"
import { externalProvider, type BatchProvider } from "./external.ts"
import { loadBatch, loadLegacy, type Listing } from "./batch.ts"
import { ProviderError, type Limits } from "./process.ts"
import { reviewPath } from "./paths.ts"
export { ProviderError }

export function terminalComparison(error: unknown) {
  return error instanceof ProviderError && ["COMPARISON_STALE", "WORKTREE_UNAVAILABLE", "WORKTREE_MISSING", "IDENTITY_MISMATCH"].includes(error.code)
}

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
  const git = gitProvider(gitOptions)
  if (options.git !== false) providers.set("git", git)
  const adapters = new Map<string, BatchProvider>()
  for (const [id, config] of Object.entries(options.providers ?? {})) {
    if (!id || id === "git" || !config.command.length) throw new Error("Invalid review provider configuration")
    const adapter = externalProvider(config.command, {
      timeoutMs: config.timeoutMs, maxBytes: config.maxOutputBytes, diagnostics: options.diagnostics,
    })
    providers.set(id, adapter)
    adapters.set(id, adapter)
  }
  const actions = createFileActions(gitOptions, providers)
  const owners = new Map<string, Worktree>()
  const published = new Map<string, number>()
  let discovery = 0
  const metadata = new Map<string, ProviderInfo>()
  type Handle = { providerId: string; repositoryId: string; worktreeId: string; nativeWorktreeId: string;
    nativeId: string; token: string; binding: string; paths?: Set<string> }
  const comparisons = new Map<string, Handle>()
  const tracked = new Map<string, Handle & { input: ComparisonInput; listing: Listing; root: string }>()
  const retired = new Set<(worktreeId: string, mode: Mode, comparisonId: string, error: ProviderError) => void>()
  type Diff = ProviderMethods["comparison.diff"][1]
  const patches = new Map<string, { diff: Diff; bytes: number; keys: Set<string> }>()
  const cacheKeys = new Map<string, Set<string>>()
  let bytes = 0
  function evict(key: string) {
    const item = patches.get(key)
    if (!item) return
    bytes -= item.bytes
    item.keys.delete(key)
    patches.delete(key)
  }
  function release(comparisonId: string) {
    tracked.delete(comparisonId)
    for (const key of cacheKeys.get(comparisonId) ?? []) evict(key)
    cacheKeys.delete(comparisonId)
  }
  function rejectCached(comparisonId: string, error: ProviderError) {
    const handle = tracked.get(comparisonId)
    if (!handle) return
    release(comparisonId)
    for (const notify of retired) notify(handle.worktreeId, handle.input.mode, comparisonId, error)
  }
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
  function bind(tree: Worktree, result: Comparison): Handle {
    const id = tree.provider!.id
    const token = createHash("sha256").update(JSON.stringify([id, result.comparisonId])).digest("hex")
    const binding = createHash("sha256").update(JSON.stringify([tree.repositoryId, tree.worktreeId,
      tree.nativeWorktreeId, result.snapshotId, result.mode])).digest("hex")
    if (id !== "git") ownership.bind(token, binding)
    return { providerId: id, repositoryId: tree.repositoryId, worktreeId: tree.worktreeId,
      nativeWorktreeId: tree.nativeWorktreeId!, nativeId: result.comparisonId, token, binding }
  }

  async function warm(tree: Worktree, mode: Mode, previous: string | undefined, signal: AbortSignal, changed?: () => void): Promise<Listing | undefined> {
    for (let attempt = 0; ; attempt++) {
      const comparisonId = `wb1:${randomUUID()}`
      try {
        return await readSnapshot(tree, mode, previous, signal, comparisonId, changed)
      } catch (reason) {
        release(comparisonId)
        signal.throwIfAborted()
        if (attempt || !(reason instanceof ProviderError) || reason.code !== "COMPARISON_STALE" || !reason.retryable) throw reason
      }
    }
  }
  async function readSnapshot(tree: Worktree, mode: Mode, previous: string | undefined, signal: AbortSignal, comparisonId: string, changed?: () => void) {
    const id = tree.provider!.id
    const input = { repositoryId: tree.repositoryId, worktreeId: tree.nativeWorktreeId!, mode }
    const keys = new Set<string>()
    const current = () => {
      signal.throwIfAborted()
      const owner = owners.get(tree.worktreeId)
      if (!owner || owner.provider?.id !== id || owner.nativeWorktreeId !== input.worktreeId || owner.repositoryId !== input.repositoryId ||
        owner.root !== tree.root || (owner.availability && owner.availability !== "available") || !owner.provider.modes.includes(mode))
        throw new ProviderError("COMPARISON_STALE", "Worktree changed during tracking")
    }
    let handle: Handle | undefined, listing: Listing | undefined
    const register = (comparison: Comparison) => {
      current()
      handle = bind(tree, comparison)
      if (id !== "git" && !ownership.matches(handle.token, handle.binding)) throw new ProviderError("COMPARISON_STALE", "Ambiguous comparison token")
    }
    const save = (path: string, context: number, diff: Diff) => {
      signal.throwIfAborted()
      const key = JSON.stringify([comparisonId, path, context])
      const size = 256 + 2 * (key.length + diff.patch.length)
      evict(key)
      keys.add(key)
      cacheKeys.set(comparisonId, keys)
      patches.set(key, { diff, bytes: size, keys })
      bytes += size
      while (bytes > 64 * 1024 * 1024) {
        const first = patches.keys().next().value!
        evict(first)
      }
    }
    current()
    if (id === "git") {
      await git.snapshot(input, signal, undefined, undefined, { previous,
        publish(comparison, files) { register(comparison); changed?.(); listing = { comparison, files } },
        patch(path, context, patch, binary, truncated = false) { save(path, context, { format: "unified", patch, binary, truncated }) },
      })
    } else {
      const caps = tree.provider!.capabilities
      const adapter = lookup(id)
      let resolved: Comparison | undefined
      if (previous || !caps?.comparisonLoad) {
        resolved = await adapter("comparison.resolve", input, signal)
        if (resolved.snapshotId === previous) { register(resolved); return }
        changed?.()
      }
      if (caps?.comparisonLoad) listing = await loadBatch(adapters.get(id)!, input, signal, register, save)
      else {
        resolved ??= await adapter("comparison.resolve", input, signal)
        register(resolved)
        listing = await loadLegacy(adapter, resolved, signal, !!caps?.contextExpansion, save)
      }
    }
    current()
    if (!listing || !handle) return
    if (id !== "git" && !ownership.matches(handle.token, handle.binding)) throw new ProviderError("COMPARISON_STALE", "Comparison changed during tracking")
    listing.comparison = { ...listing.comparison, comparisonId }
    tracked.set(comparisonId, { ...handle, input, listing, root: tree.root, paths: new Set(listing.files.map(file => file.path)) })
    return listing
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
    const request = ++discovery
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
      // A late foreground listing must not resurrect a checkout retired by tracking.
      if (ids.some(id => (published.get(id) ?? 0) > request))
        throw new ProviderError("COMPARISON_STALE", "A newer inventory is available", true, scope)
      options.migrate?.(worktrees, !scope && !errors.length, scope)
      for (const id of ids) if (providers.has(id)) published.set(id, request)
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
        const cached = tracked.get(input.comparisonId)
        const handle = cached ?? comparisons.get(input.comparisonId)
        if (!handle) throw new ProviderError("COMPARISON_STALE", "Resolve the comparison again")
        id = handle.providerId
        const provider = lookup(id)
        const comparisonId = handle.nativeId
        const validate = () => {
          const tree = owners.get(handle.worktreeId)
          if ((tracked.get(input.comparisonId) ?? comparisons.get(input.comparisonId)) !== handle || !tree || tree.provider?.id !== id ||
              (cached && tree.root !== cached.root) ||
              tree.repositoryId !== handle.repositoryId || tree.nativeWorktreeId !== handle.nativeWorktreeId ||
              (tree.availability && tree.availability !== "available"))
            throw new ProviderError("COMPARISON_STALE", "Worktree or comparison unavailable")
          if (id !== "git" && !ownership.matches(handle.token, handle.binding))
            throw new ProviderError("COMPARISON_STALE", "Provider reused a comparison token across worktrees or snapshots")
        }
        validate()
        if (cached && id === "git") {
          const live = await liveRegistration(cached.root, cached.worktreeId)
          signal?.throwIfAborted()
          validate()
          if (!live) {
            const error = new ProviderError("COMPARISON_STALE", "Git checkout registration changed")
            for (const [key, other] of tracked) if (other.worktreeId === cached.worktreeId) rejectCached(key, error)
            throw error
          }
        }
        if (cached && method === "comparison.files") return { files: cached.listing.files }
        if (method === "comparison.files" || !handle.paths) {
          const result = await provider("comparison.files", { comparisonId }, signal)
          validate()
          const files = result.files.filter(file => reviewPath(file.path) && (!file.oldPath || reviewPath(file.oldPath)))
          handle.paths = new Set(files.map(file => file.path))
          if (method === "comparison.files") return { files }
        }
        const { path, context } = input as ProviderMethods[typeof method][0]
        if (!handle.paths.has(path)) throw new ProviderError("ACCESS_DENIED", "Path unavailable in this comparison")
        const hit = cached && patches.get(JSON.stringify([input.comparisonId, path, context]))
        if (hit) return hit.diff
        const diff = cached && id === "git" ? await git.snapshot(cached.input, signal, comparisonId, { path, context })
          : await provider(method, { comparisonId, path, context }, signal)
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
      const comparisonId = `wb1:${randomUUID()}`
      comparisons.set(comparisonId, bind(tree, result))
      if (comparisons.size > 2048) comparisons.delete(comparisons.keys().next().value!)
      return { ...result, comparisonId }
    } catch (error) {
      signal?.throwIfAborted()
      if ((method === "comparison.files" || method === "comparison.diff") && error instanceof ProviderError && terminalComparison(error))
        rejectCached((params as { comparisonId: string }).comparisonId, error)
      throw id ? failure(id, error) : error
    }
  }) as Registry
  return Object.assign(call, { warm, release, retired,
    providerIds: [...providers.keys()], externalTrees: (signal: AbortSignal) => discover("", signal, true) })
}
