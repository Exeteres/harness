import type { Comparison, ComparisonInput } from "./provider.ts"

// Rune ServerInfo.key ("local" for the built-in server) and session ID form
// one identity. Titles, directories and the currently focused tab are not IDs.
export type SessionRef = { server: string; sessionId: string }
export type SessionLinks = { worktreeId: string; sessions: SessionRef[] }
export type Attachment = { id: string; name: string; mime: string; size: number; sha256: string }
export type AttachmentUpload = { requestId: string; name: string; mime: string; size: number; base64: string }
export type Actor = { name?: string; agentId?: string } & (
  | { kind: "user"; server?: string; sessionId?: string; messageId?: string }
  | { kind: "agent"; agent: string; server?: string; sessionId: string; messageId?: string; toolCallId?: string }
)

// The delivery belongs to one board message, never to the entire issue.
// promptId is the stable destination message ID across all retries.
export type Delivery = {
  target: SessionRef
  readonly promptId: `msg_${string}`
  state: "pending" | "sending" | "sent" | "failed" | "unknown"
  updatedAt: number
  error?: string
}
export type DeliveryKey = { issueId: string; messageId: string }
export type ClaimDelivery = DeliveryKey & { requestId: string }
// Freeze the issue reference, root, anchor and replies through this message
// when creating the delivery. Only the winning claim receives the prompt.
export type DeliveryClaim =
  | { claimed: true; delivery: Delivery; readonly text: string; files?: { name: string; uri: string }[] }
  | { claimed: false; delivery: Delivery }
export type FinishDelivery = ClaimDelivery & { state: "sent" | "failed" | "unknown"; error?: string }

// Ordered selections can cross diff sides. Columns are zero-based UTF-16
// offsets with an exclusive end. Metadata uses the one-based visible patch row.
export type AnchorSegment = {
  side: "old" | "new" | "meta"
  line: number
  startColumn: number
  endColumn: number
  text: string
}

// Persist the original snapshot and excerpt even when the comparison expires.
// Line numbers are one-based and inclusive on the indicated side of the diff.
export type Anchor = ComparisonInput & Omit<Comparison, "comparisonId"> & {
  providerId: string
  path: string
  oldPath?: string
  side: AnchorSegment["side"]
  startLine: number
  endLine: number
  startColumn?: number
  endColumn?: number
  segments?: AnchorSegment[]
  excerpt: string
  before?: string
  after?: string
}

// Timestamps are Unix milliseconds. The first message is the issue itself.
export type MessagePart = { type: "text"; text: string } | { type: "file"; attachmentId: string } |
  { type: "reference"; issueId: string; messageId?: string }
export type Message = { id: string; issueId: string; sequence: number; body: string; parts: MessagePart[]; author: Actor;
  createdAt: number; source?: { server?: string; sessionId?: string; messageId?: string }; editedAt?: number;
  delivery?: Delivery; attachments?: Attachment[] }
export type Status = "open" | "resolved"
export type IssueSummary = {
  id: string
  number: number
  origin: "board" | "review"
  createdAt: number
  resolvedAt?: number
  snapshot?: { id: string; contentHash: string; fingerprint: string; createdAt: number; capturedContext: Anchor }
  worktreeId?: string
  anchor?: Anchor
  root: Message
  replyCount: number
  status: Status
  statusBy: Actor
  statusAt: number
  updatedAt: number
  version: number
}
export type Issue = IssueSummary & { replies: Message[]; statusHistory: { status: Status; author: Actor; createdAt: number; version: number }[] }
export type Change = { seq: number; issueId: string; version: number; worktreeId?: string }

// Derive the actor from the server entry point. Reuse requestId on retries.
// Only an explicit user send sets target. Source records author provenance and
// never implicitly selects a destination or changes existing session links.
export type Compose = { requestId: string; body: string; source?: SessionRef & { messageId?: string }; target?: SessionRef;
  attachmentIds?: string[]; parts?: MessagePart[] }
export type CreateIssue = Compose & { worktreeId?: string; anchor?: Anchor }
export type Reply = Compose & { issueId: string }
export type SetStatus = { requestId: string; issueId: string; status: Status; expectedVersion: number }
