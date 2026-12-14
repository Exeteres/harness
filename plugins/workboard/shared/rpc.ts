import type { ProviderMethods } from "./provider.ts"
import type {
  Change, ClaimDelivery, CreateIssue, Delivery, DeliveryClaim, DeliveryKey, EditLink, FinishDelivery,
  Issue, IssueSummary, Reply, SessionLinks, SetStatus, Status,
} from "./types.ts"

export const rpcId = "workboard"
export type Events = {
  changed: Change
  linksChanged: { worktreeId: string }
  deliveryChanged: DeliveryKey
}

// Tuples describe [input, output]. No worktreeId means the global board.
// List seq is the snapshot watermark. Changes are global and ordered by seq.
export type Methods = {
  storageInfo: [Record<string, never>, { pluginDataDir: string }]
  // Unique (worktreeId, server, sessionId), ordered by first link. Linking an
  // existing pair preserves its position. Unlinking affects that pair only.
  links: [{ worktreeId: string }, SessionLinks]
  link: [EditLink, SessionLinks]
  unlink: [EditLink, SessionLinks]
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
  worktrees: ProviderMethods["worktree.list"]
  resolve: ProviderMethods["comparison.resolve"]
  files: ProviderMethods["comparison.files"]
  diff: ProviderMethods["comparison.diff"]
}
export type Method = keyof Methods
export type Input<K extends Method> = Methods[K][0]
export type Output<K extends Method> = Methods[K][1]
export type Client = { [K in Method]: (input: Input<K>) => Promise<Output<K>> }
