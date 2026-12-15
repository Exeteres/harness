import { Rpc } from "@opencode/plugin/rpc"
import { modes } from "../shared/provider.ts"
import { rpcId, type Method } from "../shared/rpc.ts"
import { recovery } from "./errors.ts"
import { maxAttachmentBytes } from "./attachments.ts"

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object" as const, properties, required, additionalProperties: false,
})
const text = { type: "string" }
const id = { ...text, minLength: 1 }
const positive = { type: "integer", minimum: 1 }
const offset = { type: "integer", minimum: 0 }
const side = { enum: ["old", "new", "meta"] }
const status = { enum: ["open", "resolved"] }
const limit = { ...positive, maximum: 500 }
const comparison = { repositoryId: id, worktreeId: id, mode: { enum: modes } }
const file = { repositoryId: id, worktreeId: id, path: id }
const revision = { type: ["string", "null"] }
const session = object({ server: id, sessionId: id })
const deliveryKey = { issueId: id, messageId: id }
const attempt = { ...deliveryKey, requestId: id }
const anchor = object({
  ...comparison, providerId: id, snapshotId: id, baseRevision: revision, headRevision: revision,
  path: id, oldPath: id, side, startLine: positive, endLine: positive,
  startColumn: offset, endColumn: offset, excerpt: id, before: text, after: text,
  segments: { type: "array", minItems: 1, maxItems: 500, items: object({ side, line: positive, startColumn: offset, endColumn: offset, text }) },
}, [...Object.keys(comparison), "providerId", "snapshotId", "baseRevision", "headRevision", "path", "side", "startLine", "endLine", "excerpt", "segments"])

const create = { requestId: id, body: id, worktreeId: id, anchor }
const reply = { requestId: id, issueId: id, body: id }
const compose = { body: text, source: object({ server: id, sessionId: id, messageId: id }, ["server", "sessionId"]),
  target: session, attachmentIds: { type: "array", items: id, maxItems: 10 },
  parts: { type: "array", maxItems: 500, items: object({ type: { enum: ["text", "file", "reference"] },
    text, attachmentId: id, issueId: id, messageId: id }, ["type"]) } }
export const agentInputs = {
  transition: object({ requestId: id, issueId: id, expectedVersion: positive }),
  create: object({ ...create, parts: compose.parts }, ["requestId", "body"]),
  reply: object({ ...reply, parts: compose.parts }, Object.keys(reply)),
}
export const inputs = {
  storageInfo: object({}),
  links: object({ worktreeId: id }),
  observeHistory: object({ sessionId: id, messageIds: { type: "array", items: id, maxItems: 100 } }),
  uploadAttachment: object({ requestId: id, name: id, mime: id, size: { ...offset, maximum: maxAttachmentBytes },
    base64: { ...text, maxLength: 4 * Math.ceil(maxAttachmentBytes / 3) } }),
  readAttachment: object({ id }),
  claimDelivery: object(attempt),
  reconcileDelivery: object({ ...deliveryKey, target: session, promptId: id }),
  finishDelivery: object({ ...attempt, state: { enum: ["sent", "failed", "unknown"] }, error: text }, [...Object.keys(attempt), "state"]),
  list: object({ worktreeId: id, status, cursor: id, limit, query: text }, []),
  get: object({ issueId: id }),
  create: object({ ...create, ...compose }, ["requestId", "body"]),
  reply: object({ ...reply, ...compose }, Object.keys(reply)),
  setStatus: object({ requestId: id, issueId: id, expectedVersion: positive, status }),
  changes: object({ after: offset, limit }, ["after"]),
  describe: object({ providerId: id }, []),
  providers: object({}),
  track: object({ clientId: { ...id, maxLength: 256 }, mode: comparison.mode, after: id, refresh: { type: "boolean" },
    stale: object({ worktreeId: id, comparisonId: id }) }, ["clientId", "mode"]),
  worktrees: object({ directory: id, providerId: id }, []),
  resolve: object(comparison),
  files: object({ comparisonId: id }),
  diff: object({ comparisonId: id, path: id, context: offset }),
  inspect: object(file),
  prepareDiscard: object(file),
  discard: object({ ...file, token: id, confirmed: { enum: [true] } }),
} satisfies Record<Method, unknown>

const array = (items: unknown) => ({ type: "array", items })
const flag = { type: "boolean" }
const record = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object" as const, properties, required, additionalProperties: true,
})
const attachment = { id, name: id, mime: id, size: offset, sha256: id }
const delivery = record({ target: session, promptId: id, state: { enum: ["pending", "sending", "sent", "failed", "unknown"] }, updatedAt: offset })
const author = record({ kind: { enum: ["user", "agent"] } })
const message = record({ id, issueId: id, sequence: positive, author, createdAt: offset, body: text,
  parts: array(record({ type: { enum: ["text", "file", "reference"] } })), attachments: array(object(attachment)), delivery },
  ["id", "issueId", "sequence", "author", "createdAt", "body", "parts"])
const summary = { id, number: positive, origin: { enum: ["board", "review"] }, root: message, status, statusBy: author,
  version: positive, replyCount: offset, createdAt: offset, statusAt: offset, updatedAt: offset }
const issue = record({ ...summary, replies: array(message), statusHistory: array(record({ status, author, createdAt: offset, version: positive })) })
const descriptor = record({ id, name: id, modes: array({ enum: modes }) })
const tree = record({ repositoryId: id, worktreeId: id, root: id, provider: descriptor })
const failures = array(object({ providerId: id, code: id, message: id, retryable: flag }))
const resolved = record({ comparisonId: id, mode: comparison.mode, baseRevision: revision, headRevision: revision, snapshotId: id })
const files = array(record({ path: id, status: id, binary: flag }))
const change = record({ seq: positive, issueId: id, version: positive })
const outputs = {
  storageInfo: record({ pluginDataDir: id }),
  links: object({ worktreeId: id, sessions: array(session) }), observeHistory: object({ observed: offset, incomplete: { type: "boolean" } }, ["observed"]),
  uploadAttachment: object(attachment), readAttachment: object({ ...attachment, base64: text }),
  claimDelivery: object({ claimed: flag, delivery, text, files: array(object({ name: id, uri: id })) }, ["claimed", "delivery"]),
  finishDelivery: delivery, reconcileDelivery: delivery,
  list: object({ issues: array(record(summary)), seq: offset, next: id }, ["issues", "seq"]),
  get: issue, create: issue, reply: issue, setStatus: issue,
  changes: object({ changes: array(change), next: offset, hasMore: flag }),
  providers: object({ providerIds: array(id) }), describe: descriptor,
  track: object({ rows: array(object({ tree, comparison: resolved, files, error: text, removed: flag }, ["tree"])),
    next: id, more: flag, reset: flag, complete: flag, errors: failures, remaining: offset,
    progress: object({ stage: { enum: ["discovering", "indexing", "loading", "finalizing"] }, done: offset, total: offset }),
  }, ["rows", "next", "more", "reset", "complete", "errors"]),
  worktrees: object({ worktrees: array(tree), errors: failures }, ["worktrees"]),
  resolve: resolved,
  files: object({ files }),
  diff: record({ format: { enum: ["unified"] }, patch: text, binary: flag, truncated: flag }),
  inspect: record({ canDiscard: flag }),
  prepareDiscard: object({ token: id, expiresAt: positive, paths: array(id), commands: array(id), description: id }),
  discard: object({ discarded: { enum: [true] } }),
} satisfies Record<Method, unknown>
const errors = Object.fromEntries(Object.entries(recovery).map(([type, action]) =>
  [type, object({ recovery: { enum: [action] }, code: id, providerId: id, retryable: { type: "boolean" } }, ["recovery"])])) as Record<keyof typeof recovery, ReturnType<typeof object>>
const methods = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, { input, output: outputs[name as Method], errors }])) as
  Record<Method, { input: ReturnType<typeof object>; output: ReturnType<typeof record>; errors: typeof errors }>

export const Workboard = Rpc.define({
  id: rpcId, methods,
  events: {
    reviewChanged: { schema: object({ revision: id }) },
    changed: { schema: object({ seq: positive, issueId: id, version: positive, worktreeId: id }, ["seq", "issueId", "version"]) },
    linksChanged: { schema: inputs.links },
    deliveryChanged: { schema: object(deliveryKey) },
  },
})
