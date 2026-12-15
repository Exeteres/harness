import type { ChangedFile, Comparison, Mode, ProviderFailure, ProviderMethods, Worktree } from "./provider.ts"
import type {
  Attachment, AttachmentUpload, Change, ClaimDelivery, CreateIssue, Delivery, DeliveryClaim, DeliveryKey, FinishDelivery,
  Issue, IssueSummary, Reply, SessionLinks, SetStatus, Status,
} from "./types.ts"

export const rpcId = "workboard"
export type ReviewRow = { tree: Worktree; comparison?: Comparison; files?: ChangedFile[]; error?: string; removed?: boolean }
export type ReviewProgress = { stage: "discovering" | "indexing" | "loading" | "finalizing"; done: number; total: number }
export type Events = {
  reviewChanged: { revision: string }
  changed: Change
  linksChanged: { worktreeId: string }
  deliveryChanged: DeliveryKey
}

// Tuples describe [input, output]. No worktreeId means the global board.
// List seq is the snapshot watermark. Changes are global and ordered by seq.
export type Methods = {
  storageInfo: [Record<string, never>, { pluginDataDir: string; tracking?: boolean; scopedRecovery?: boolean; autoOpen?: boolean; autoOpenDirectory?: string }]
  // Read-only session history, ordered by first observation in this worktree.
  links: [{ worktreeId: string }, SessionLinks]
  observeHistory: [{ sessionId: string; messageIds: string[] }, { observed: number; incomplete?: boolean }]
  uploadAttachment: [AttachmentUpload, Attachment]
  readAttachment: [{ id: string }, Attachment & { base64: string }]
  // Desktop-only. Persist pending with create/reply. Only a fresh winning
  // claim can dispatch via the target Rune server. Finish with the same
  // attempt requestId. A retry uses a new attempt ID, never a new message.
  claimDelivery: [ClaimDelivery, DeliveryClaim]
  finishDelivery: [FinishDelivery, Delivery]
  // Only after observing this prompt in the destination inbox or history.
  reconcileDelivery: [DeliveryKey & Pick<Delivery, "target" | "promptId">, Delivery]
  list: [
    { worktreeId?: string; status?: Status; query?: string; cursor?: string; limit?: number },
    { issues: IssueSummary[]; seq: number; next?: string },
  ]
  get: [{ issueId: string }, Issue]
  create: [CreateIssue, Issue]
  reply: [Reply, Issue]
  setStatus: [SetStatus, Issue]
  changes: [{ after: number; limit?: number }, { changes: Change[]; next: number; hasMore: boolean }]
  describe: ProviderMethods["provider.describe"]
  providers: [Record<string, never>, { providerIds: string[] }]
  track: [{ clientId: string; mode: Mode; after?: string; refresh?: boolean; stale?: { worktreeId: string; comparisonId: string } },
    { rows: ReviewRow[]; next: string; more: boolean; reset: boolean; complete: boolean; errors: ProviderFailure[];
      progress?: ReviewProgress; remaining?: number }]
  worktrees: ProviderMethods["worktree.list"]
  resolve: ProviderMethods["comparison.resolve"]
  files: ProviderMethods["comparison.files"]
  diff: ProviderMethods["comparison.diff"]
  inspect: ProviderMethods["file.inspect"]
  prepareDiscard: ProviderMethods["file.prepareDiscard"]
  discard: ProviderMethods["file.discard"]
}
export type Method = keyof Methods
export type Input<K extends Method> = Methods[K][0]
export type Output<K extends Method> = Methods[K][1]
export type Client = { [K in Method]: (input: Input<K>) => Promise<Output<K>> }
