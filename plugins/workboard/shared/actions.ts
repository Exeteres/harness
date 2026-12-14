import type { ChangedFile, Worktree } from "./provider.ts"

export type ActionTarget = Pick<Worktree, "repositoryId" | "worktreeId"> & { path: string }
export type FileState = {
  canDiscard: boolean
  workingStatus?: ChangedFile["status"]
  oldPath?: string
}
export type DiscardPlan = {
  token: string
  expiresAt: number // Unix milliseconds
  paths: string[]
  commands: string[] // preview only; never evaluated by the client or host
  description: string
}
export type ConfirmDiscard = ActionTarget & { token: string; confirmed: true }

// Optional v1 extension advertised by capabilities.fileActions === true.
// A provider must revalidate the exact prepared state across process boundaries.
export type ActionMethods = {
  "file.inspect": [ActionTarget, FileState]
  "file.prepareDiscard": [ActionTarget, DiscardPlan]
  "file.discard": [ConfirmDiscard, { discarded: true }]
}
