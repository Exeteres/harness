import type { ActionMethods } from "./actions.ts"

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
    fileActions?: boolean
    comparisonLoad?: boolean
    comparisonUpdate?: boolean
  }
}
export type ProviderFailure = { providerId: string; code: string; message: string; retryable: boolean }
// Host IDs are opaque. Native IDs need only be unique within a provider and repository.
export type Worktree = {
  nativeWorktreeId?: string
  firstSeenAt?: number
  lastSeenAt?: number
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
  fingerprint?: string
  path: string
  oldPath?: string
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted"
  binary?: boolean
  additions?: number
  deletions?: number
}

// One UTF-8 JSON request on stdin through EOF, one response on stdout.
// Paths in comparisons are relative to the worktree root.
export type ProviderMethods = ActionMethods & {
  "provider.describe": [{ providerId?: string }, ProviderInfo]
  "worktree.list": [{ directory?: string; providerId?: string }, { worktrees: Worktree[]; errors?: ProviderFailure[] }]
  "comparison.resolve": [ComparisonInput, Comparison]
  "comparison.files": [{ comparisonId: string }, { files: ChangedFile[] }]
  "comparison.diff": [
    { comparisonId: string; path: string; context: number },
    { patch: string; format?: "unified"; binary?: boolean; truncated?: boolean },
  ]
}
export type ProviderMethod = keyof ProviderMethods
export type BatchMethods = {
  "comparison.load": [ComparisonInput & { context: 4; cursor?: string }, {
    comparison: Comparison; files: (ChangedFile & { binary: boolean })[]
    diffs: ({ path: string } & Required<ProviderMethods["comparison.diff"][1]>)[]
    nextCursor: string | null; totalFiles?: number
  }]
  "comparison.update": [ComparisonInput & { comparisonId: string; snapshotId: string; paths: string[]; context: 4 }, {
    previousSnapshotId: string; comparison: Comparison; files: (ChangedFile & { binary: boolean })[]
    diffs: ({ path: string } & Required<ProviderMethods["comparison.diff"][1]>)[]; removedPaths: string[]
  }]
}
type WireMethods = BatchMethods & Omit<ProviderMethods, "provider.describe" | "worktree.list" | "comparison.files" | "comparison.diff"> & {
  "provider.describe": [Record<string, never>, { name: string; versions: number[];
    capabilities: Required<Omit<NonNullable<ProviderInfo["capabilities"]>, "fileActions" | "comparisonLoad" | "comparisonUpdate">> &
      { fileActions?: boolean; comparisonLoad?: boolean; comparisonUpdate?: boolean } }]
  "worktree.list": [Record<string, never>, { worktrees: { id: string; repositoryId: string; name: string; root: string;
    branch: string | null; availability: NonNullable<Worktree["availability"]> }[] }]
  "comparison.files": [{ comparisonId: string }, { files: (ChangedFile & { binary: boolean })[] }]
  "comparison.diff": [ProviderMethods["comparison.diff"][0], Required<ProviderMethods["comparison.diff"][1]>]
}
export type ProviderRequest<K extends keyof WireMethods = keyof WireMethods> = {
  [M in K]: { version: 1; id: string; method: M; params: WireMethods[M][0] }
}[K]
export type ProviderResponse<K extends keyof WireMethods = keyof WireMethods> = { version: 1; id: string } & (
  | { result: WireMethods[K][1]; error?: never }
  | { error: { code: string; message: string; retryable: boolean }; result?: never }
)
export type Provider = <K extends ProviderMethod>(method: K, params: WireMethods[K][0]) => Promise<WireMethods[K][1]>
