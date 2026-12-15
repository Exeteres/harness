import { createHash, randomUUID } from "node:crypto"
import type { Comparison, ComparisonInput, Mode, ProviderFailure, ProviderInfo, ProviderMethod, ProviderMethods, Worktree } from "../../shared/provider.ts"
import { gitProvider, liveRegistration } from "./git.ts"
import { createFileActions } from "./actions.ts"
import { externalProvider, type BatchProvider } from "./external.ts"
import { loadBatch, loadFiles, updateBatch, type Listing, type Progress } from "./batch.ts"
import { patchIndex } from "./patch-index.ts"
import { ProviderError, type Limits } from "./process.ts"
import { reviewPath } from "./paths.ts"
import { comparisonStale } from "../../shared/comparison.ts"
import { contextCache } from "./context-cache.ts"
export { ProviderError }

export function terminalComparison(error: unknown) {
  return error instanceof ProviderError && ["COMPARISON_STALE", "WORKTREE_UNAVAILABLE", "WORKTREE_MISSING", "IDENTITY_MISMATCH"].includes(error.code)
}

export type GitOptions = Limits & { git?: string[]; base?: string; dataDirectory?: string }
export type RegistryOptions = Limits & {
  dataDirectory?: string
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
  const owners = new Map<string, Worktree>()
  const published = new Map<string, number>()
  let discovery = 0
  const metadata = new Map<string, ProviderInfo>()
  type Handle = { expired?: boolean; root: string; providerId: string; repositoryId: string; worktreeId: string; nativeWorktreeId: string;
    nativeId: string; token: string; binding: string; paths?: Set<string> }
  const tracked = new Map<string, Handle & { key: string; input: ComparisonInput; listing: Listing }>()
  const snapshots = new Map<string, string>()
  function snapshotKey(tree: Worktree, mode: Mode, snapshotId: string) {
    return JSON.stringify([tree.provider!.id, tree.repositoryId, tree.worktreeId, tree.nativeWorktreeId, tree.root, mode, snapshotId])
  }
  const retired = new Set<(worktreeId: string, mode: Mode, comparisonId: string, error: ProviderError) => void>()
  const patches = patchIndex(options.dataDirectory)
  const contexts = contextCache()
  function checkpointScope(tree: Worktree, mode: Mode) {
    const id = tree.provider!.id
    const config = id === "git" ? [options.git, options.base, options.maxBytes] : options.providers?.[id]
    return createHash("sha256").update(JSON.stringify(["unified:4+3:v1", config, tree.provider,
      tree.repositoryId, tree.nativeWorktreeId, tree.worktreeId, tree.root, mode])).digest("hex")
  }
  function release(comparisonId: string) {
    const handle = tracked.get(comparisonId)
    if (handle && snapshots.get(handle.key) === comparisonId) snapshots.delete(handle.key)
    tracked.delete(comparisonId)
    contexts.release(comparisonId)
    patches.release(comparisonId)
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
    return { root: tree.root, providerId: id, repositoryId: tree.repositoryId, worktreeId: tree.worktreeId,
      nativeWorktreeId: tree.nativeWorktreeId!, nativeId: result.comparisonId, token, binding }
  }

  async function warm(tree: Worktree, mode: Mode, previous: string | undefined, signal: AbortSignal, changed?: Progress,
    hints?: ReadonlySet<string>): Promise<Listing | undefined> {
    for (let attempt = 0; ; attempt++) {
      const comparisonId = `wb1:${randomUUID()}`
      try {
        const listing = await readSnapshot(tree, mode, previous, signal, comparisonId, changed, hints)
        if (!listing) release(comparisonId)
        return listing
      } catch (reason) {
        release(comparisonId)
        signal.throwIfAborted()
        if (attempt || !(reason instanceof ProviderError)) throw reason
        if (hints?.size && ["COMPARISON_STALE", "FULL_LOAD_REQUIRED", "OUTPUT_LIMIT"].includes(reason.code)) {
          previous = undefined
          hints = undefined
        } else if (reason.code !== "COMPARISON_STALE" || !reason.retryable) throw reason
      }
    }
  }
  async function readSnapshot(tree: Worktree, mode: Mode, previous: string | undefined, signal: AbortSignal, comparisonId: string,
    changed?: Progress, hints?: ReadonlySet<string>) {
    const id = tree.provider!.id
    const input = { repositoryId: tree.repositoryId, worktreeId: tree.nativeWorktreeId!, mode }
    const priorId = previous && snapshots.get(snapshotKey(tree, mode, previous))
    const prior = priorId && tracked.get(priorId)
    const index = patches.begin(comparisonId, checkpointScope(tree, mode), prior ? prior.listing.comparison.comparisonId : undefined)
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
      if (id !== "git" && !ownership.matches(handle.token, handle.binding)) throw new ProviderError("IDENTITY_MISMATCH", "Ambiguous comparison token")
    }
    current()
    if (id === "git") {
      await git.snapshot(input, signal, undefined, undefined, { previous, hints, changed, reuse: index.reuse, save: index.save,
        publish(comparison, files) { register(comparison); listing = { comparison, files } },
      })
    } else {
      const caps = tree.provider!.capabilities
      const adapter = lookup(id)
      if (prior && hints?.size && hints.size <= 64 && [...hints].every(reviewPath) && caps?.comparisonLoad && caps.comparisonUpdate &&
          ownership.matches(prior.token, prior.binding)) {
        listing = await updateBatch(adapters.get(id)!, input, signal, prior.listing, prior.nativeId, hints, register, index.save, index.reuse, changed)
      } else {
        let resolved: Comparison | undefined
        if (previous || index.hasCheckpoint || !caps?.comparisonLoad) {
          resolved = await adapter("comparison.resolve", input, signal)
          register(resolved)
          if (resolved.snapshotId === previous) return
          changed?.()
          const files = index.restoreProvider(resolved)
          if (files) listing = { comparison: resolved, files }
        }
        if (!listing) listing = caps?.comparisonLoad
          ? await loadBatch(adapters.get(id)!, input, signal, register, index.save, changed)
          : await loadFiles(adapter, resolved!, signal, !!caps?.contextExpansion, index.save, changed)
      }
    }
    current()
    if (!listing || !handle) return
    index.verify(listing.files)
    if (id !== "git" && !ownership.matches(handle.token, handle.binding)) throw new ProviderError("IDENTITY_MISMATCH", "Ambiguous comparison token")
    index.commit(listing.comparison, listing.files)
    for (const file of listing.files) delete file.fingerprint
    listing.comparison = { ...listing.comparison, comparisonId }
    const key = snapshotKey(tree, mode, listing.comparison.snapshotId)
    tracked.set(comparisonId, { ...handle, key, input, listing, paths: new Set(listing.files.map(file => file.path)) })
    snapshots.set(key, comparisonId)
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
      const stale = errors.find(comparisonStale)
      if (stale) throw new ProviderError("COMPARISON_STALE", stale.message, true, stale.providerId)
      // A late foreground listing must not resurrect a checkout retired by tracking.
      if (ids.some(id => (published.get(id) ?? 0) > request))
        throw new ProviderError("COMPARISON_STALE", "A newer inventory is available", true, scope)
      options.migrate?.(worktrees, !scope && !errors.length, scope)
      for (const id of ids) if (providers.has(id)) published.set(id, request)
      for (const [key, tree] of owners) if (ids.includes(tree.provider!.id)) owners.delete(key)
      for (const tree of worktrees) owners.set(tree.worktreeId, tree)
    }
    return { worktrees, ...(errors.length ? { errors } : {}) }
  }

  // Foreground handles and discard plans belong to one location, even when
  // locations share the same background inventory and immutable patches.
  function location() {
    const comparisons = new Map<string, Handle>()
    const actions = createFileActions(gitOptions, providers)
    return ((method, params, signal) => call(method, params, signal, comparisons, actions)) as Registry
  }
  async function call(method: ProviderMethod, params: ProviderMethods[ProviderMethod][0], signal: AbortSignal | undefined,
    comparisons: Map<string, Handle>, actions: ReturnType<typeof createFileActions>) {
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
          if (handle.expired || (tracked.get(input.comparisonId) ?? comparisons.get(input.comparisonId)) !== handle || !tree || tree.provider?.id !== id ||
              tree.root !== handle.root ||
              tree.repositoryId !== handle.repositoryId || tree.nativeWorktreeId !== handle.nativeWorktreeId ||
              (tree.availability && tree.availability !== "available"))
            throw new ProviderError("COMPARISON_STALE", "Worktree or comparison unavailable")
          if (id !== "git" && !ownership.matches(handle.token, handle.binding))
            throw new ProviderError("COMPARISON_STALE", "Provider reused a comparison token across worktrees or snapshots")
        }
        validate()
        const wide = method === "comparison.diff" && (input as ProviderMethods["comparison.diff"][0]).context > 4
        if ((cached || wide) && id === "git") {
          const live = await liveRegistration(handle.root, handle.worktreeId)
          signal?.throwIfAborted()
          validate()
          if (!live) {
            const error = new ProviderError("COMPARISON_STALE", "Git checkout registration changed")
            for (const [key, other] of tracked) if (other.worktreeId === handle.worktreeId)
              rejectCached(key, new ProviderError("WORKTREE_UNAVAILABLE", error.message))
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
        if (cached && (context === 3 || context === 4)) return patches.read(input.comparisonId, path, context)
        const diff = cached || wide ? await contexts.read(input.comparisonId, path, context, signal, async shared => {
          const result = cached && id === "git" ? await git.snapshot(cached.input, shared, comparisonId, { path, context })
            : await provider(method, { comparisonId, path, context }, shared)
          validate()
          if (!("patch" in result) || typeof result.patch !== "string") throw new ProviderError("INVALID_RESPONSE", "Missing comparison patch")
          return result
        }) : await provider(method, { comparisonId, path, context }, signal)
        signal?.throwIfAborted()
        validate()
        return diff
      }
      const input = params as ComparisonInput
      const tree = owners.get(input.worktreeId)
      id = tree?.provider?.id
      if (!tree || !id || tree.repositoryId !== input.repositoryId || (tree.availability && tree.availability !== "available"))
        throw new ProviderError(method === "comparison.resolve" ? "COMPARISON_STALE" : "WORKTREE_UNAVAILABLE", "Rediscover this worktree")
      if (method.startsWith("file.")) actions.register([tree])
      if (method === "file.inspect") return await actions.inspect(params as ProviderMethods[typeof method][0], signal)
      if (method === "file.prepareDiscard") return await actions.prepareDiscard(params as ProviderMethods[typeof method][0], signal)
      if (method === "file.discard") return await actions.discard(params as ProviderMethods[typeof method][0], signal)
      if (!tree.provider!.modes.includes(input.mode)) throw new ProviderError("UNSUPPORTED_MODE", "Unsupported comparison mode")
      const result = await lookup(id)("comparison.resolve", {
        repositoryId: tree.repositoryId, worktreeId: tree.nativeWorktreeId!, mode: input.mode,
      }, signal)
      const comparisonId = `wb1:${randomUUID()}`
      comparisons.set(comparisonId, bind(tree, result))
      if (comparisons.size > 2048) {
        const oldest = comparisons.keys().next().value!
        comparisons.delete(oldest)
        contexts.release(oldest)
      }
      return { ...result, comparisonId }
    } catch (error) {
      signal?.throwIfAborted()
      if ((method === "comparison.files" || method === "comparison.diff") && error instanceof ProviderError && terminalComparison(error)) {
        const { comparisonId } = params as { comparisonId: string }
        const foreground = comparisons.get(comparisonId)
        if (foreground) {
          foreground.expired = true
          foreground.paths = undefined
          contexts.release(comparisonId)
        } else rejectCached(comparisonId, error)
      }
      throw id ? failure(id, error) : error
    }
  }
  return Object.assign(location(), { warm, release, retired, location,
    providerIds: [...providers.keys()], externalTrees: (signal: AbortSignal) => discover("", signal, true) })
}
