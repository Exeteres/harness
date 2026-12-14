export const modes = ["all", "branch", "working", "staged", "unstaged"] as const
export type Mode = (typeof modes)[number]

export type ProviderInfo = {
  id: string
  name: string
  modes: Mode[]
  versions?: number[]
  capabilities?: {
    comparisonModes: Mode[]
    contextExpansion?: boolean
    untrackedFiles?: boolean
    renames?: boolean
    immutableSnapshots?: boolean
  }
}
// IDs are opaque and stable across processes. Worktree IDs must be globally unique.
export type Worktree = {
  repositoryId: string
  worktreeId: string
  root: string
  name?: string
  availability?: "available" | "unavailable" | "missing"
  provider?: ProviderInfo
  branch?: string
  headRevision?: string
}
export type ComparisonInput = Pick<Worktree, "repositoryId" | "worktreeId"> & { mode: Mode }
export type Comparison = {
  comparisonId: string
  mode: Mode
  baseRevision: string | null
  headRevision: string | null
  snapshotId: string
}
export type ChangedFile = {
  path: string
  oldPath?: string
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted"
  binary?: boolean
  additions?: number
  deletions?: number
}

// One UTF-8 JSON request on stdin through EOF, one response on stdout.
// Paths in comparisons are relative to the worktree root.
export type ProviderMethods = {
  "provider.describe": [Record<string, never>, ProviderInfo]
  "worktree.list": [{ directory: string }, { worktrees: Worktree[] }]
  "comparison.resolve": [ComparisonInput, Comparison]
  "comparison.files": [{ comparisonId: string }, { files: ChangedFile[] }]
  "comparison.diff": [
    { comparisonId: string; path: string; context: number },
    { patch: string; format?: "unified"; binary?: boolean; truncated?: boolean },
  ]
}
export type ProviderMethod = keyof ProviderMethods
export type ProviderRequest<K extends ProviderMethod = ProviderMethod> = {
  [M in K]: { version: 1; id: string; method: M; params: ProviderMethods[M][0] }
}[K]
export type ProviderResponse<K extends ProviderMethod = ProviderMethod> = { version: 1; id: string } & (
  | { result: ProviderMethods[K][1]; error?: never }
  | { error: { code: string; message: string }; result?: never }
)
export type Provider = <K extends ProviderMethod>(method: K, params: ProviderMethods[K][0]) => Promise<ProviderMethods[K][1]>
