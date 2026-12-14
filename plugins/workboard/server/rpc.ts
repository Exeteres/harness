import { Rpc } from "@opencode/plugin/rpc"
import { modes } from "../shared/provider.ts"
import { rpcId, type Method } from "../shared/rpc.ts"
import { recovery } from "./errors.ts"

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object" as const, properties, required, additionalProperties: false,
})
const text = { type: "string" }
const id = { ...text, minLength: 1 }
const positive = { type: "integer", minimum: 1 }
const offset = { type: "integer", minimum: 0 }
const side = { enum: ["old", "new"] }
const status = { enum: ["open", "resolved"] }
const limit = { ...positive, maximum: 500 }
const comparison = { repositoryId: id, worktreeId: id, mode: { enum: modes } }
const revision = { type: ["string", "null"] }
const session = object({ server: id, sessionId: id })
const link = object({ worktreeId: id, session, requestId: id })
const deliveryKey = { issueId: id, messageId: id }
const attempt = { ...deliveryKey, requestId: id }
const anchor = object({
  ...comparison, providerId: id, snapshotId: id, baseRevision: revision, headRevision: revision,
  path: id, oldPath: id, side, startLine: positive, endLine: positive,
  startColumn: offset, endColumn: offset, excerpt: id, before: text, after: text,
  segments: { type: "array", minItems: 1, items: object({ side, line: positive, startColumn: offset, endColumn: offset, text }) },
}, [...Object.keys(comparison), "providerId", "snapshotId", "baseRevision", "headRevision", "path", "side", "startLine", "endLine", "excerpt"])

const create = { requestId: id, body: id, worktreeId: id, anchor }
const reply = { requestId: id, issueId: id, body: id }
export const agentInputs = {
  create: object(create, ["requestId", "body"]),
  reply: object(reply),
}
export const inputs = {
  storageInfo: object({}),
  links: object({ worktreeId: id }), link, unlink: link,
  claimDelivery: object(attempt),
  reconcileDelivery: object({ ...deliveryKey, target: session, promptId: id }),
  finishDelivery: object({ ...attempt, state: { enum: ["sent", "failed", "unknown"] }, error: text }, [...Object.keys(attempt), "state"]),
  list: object({ worktreeId: id, status, cursor: id, limit, query: text }, []),
  get: object({ issueId: id }),
  create: object({ ...create, source: session, target: session }, ["requestId", "body"]),
  reply: object({ ...reply, source: session, target: session }, Object.keys(reply)),
  setStatus: object({ requestId: id, issueId: id, expectedVersion: positive, status }),
  changes: object({ after: offset, limit }, ["after"]),
  describe: object({}),
  worktrees: object({ directory: id }),
  resolve: object(comparison),
  files: object({ comparisonId: id }),
  diff: object({ comparisonId: id, path: id, context: offset }),
} satisfies Record<Method, unknown>

const output = { type: "object" as const, additionalProperties: true }
const errors = Object.fromEntries(Object.entries(recovery).map(([type, action]) =>
  [type, object({ recovery: { enum: [action] } })])) as Record<keyof typeof recovery, ReturnType<typeof object>>
const methods = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, { input, output, errors }])) as
  Record<Method, { input: ReturnType<typeof object>; output: typeof output; errors: typeof errors }>

export const Workboard = Rpc.define({
  id: rpcId, methods,
  events: {
    changed: { schema: object({ seq: positive, issueId: id, version: positive, worktreeId: id }, ["seq", "issueId", "version"]) },
    linksChanged: { schema: inputs.links },
    deliveryChanged: { schema: object(deliveryKey) },
  },
})
