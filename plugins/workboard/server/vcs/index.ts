import type { ComparisonInput, ProviderInfo, ProviderMethod, ProviderMethods, Worktree } from "../../shared/provider.ts"
import { gitProvider } from "./git.ts"
import { externalProvider } from "./external.ts"
import { ProviderError, type Limits } from "./process.ts"
export { ProviderError }

export type RegistryOptions = Limits & {
  roots?: () => Promise<string[]>
  repositories?: string[]
  command?: string[]
  git?: string[]
  base?: string
}

export type Registry = <K extends ProviderMethod>(
  method: K,
  params: ProviderMethods[K][0],
  signal?: AbortSignal,
) => Promise<ProviderMethods[K][1]>

export function createRegistry(options: RegistryOptions = {}): Registry {
  const git = gitProvider(options)
  const external = options.command?.length ? externalProvider(options.command, options) : undefined
  const owners = new Map<string, Registry>()
  const metadata = new Map<Registry, ProviderInfo>()
  async function describe(provider: Registry, signal?: AbortSignal) {
    const info = metadata.get(provider) ?? await provider("provider.describe", {}, signal)
    metadata.set(provider, info)
    return info
  }
  return (async (method: ProviderMethod, params: ProviderMethods[ProviderMethod][0], signal?: AbortSignal) => {
    if (method === "provider.describe") return describe(external ?? git, signal)
    if (method === "comparison.resolve") {
      const input = params as ComparisonInput
      const provider = owners.get(input.worktreeId)
      if (!provider) throw new ProviderError("COMPARISON_STALE", "Discover this worktree again")
      const result = await provider(method, input, signal)
      // Provider tokens are opaque and can collide, even with Git's prefix.
      return provider === git ? result : { ...result, comparisonId: `external:${result.comparisonId}` }
    }
    if (method === "comparison.files" || method === "comparison.diff") {
      const input = params as ProviderMethods[typeof method][0]
      if (external && input.comparisonId.startsWith("external:")) {
        return external(method, { ...input, comparisonId: input.comparisonId.slice("external:".length) }, signal)
      }
      return git(method, input, signal)
    }
    const { directory } = params as ProviderMethods["worktree.list"][0]
    const roots = new Set([directory, ...(options.repositories ?? []), ...((await options.roots?.()) ?? [])])
    const trees = new Map<string, Worktree>()
    let failure: unknown
    for (const provider of external ? [git, external] : [git]) {
      const discovered = new Set<string>()
      for (const root of roots) {
        if (!root || discovered.has(root)) continue
        let worktrees: Worktree[], info: ProviderInfo
        try {
          worktrees = (await provider("worktree.list", { directory: root }, signal)).worktrees
          if (!worktrees.length) continue
          info = await describe(provider, signal)
        } catch (error) {
          signal?.throwIfAborted()
          failure = error
          if ((error as NodeJS.ErrnoException).code === "ENOENT") break
          continue
        }
        for (const tree of worktrees) {
          const owner = owners.get(tree.worktreeId)
          if (owner && owner !== provider) throw new ProviderError("DUPLICATE_ID", "Conflicting provider worktree IDs")
          owners.set(tree.worktreeId, provider)
          trees.set(tree.worktreeId, { ...tree, provider: info })
          discovered.add(tree.root)
        }
      }
    }
    if (!trees.size && failure) throw failure instanceof ProviderError ? failure : new ProviderError("UNAVAILABLE", "Worktree discovery failed")
    return { worktrees: [...trees.values()] }
  }) as Registry
}
