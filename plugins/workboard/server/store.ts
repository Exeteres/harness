import { createHash, randomUUID } from "node:crypto"
import type { Input, Output } from "../shared/rpc.ts"
import type { Actor, Anchor, Change, CreateIssue, Issue, IssueSummary, Message, Reply, SetStatus, Status } from "../shared/types.ts"
import { openDatabase } from "./database.ts"
import { deliveryStore } from "./delivery.ts"
import { WorkboardError } from "./errors.ts"

type Row = {
  seq: number
  version: number
  issueId: string
  messageId: string | null
  author: string
  body: string | null
  createdAt: number
  status: Status | null
}
type Scope = { worktreeId: string | null; anchor: string | null; excerptSha256: string | null }

function digest(value: unknown) {
  const json = JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash("sha256").update(json).digest("hex")
}

function pageSize(limit = 50) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new WorkboardError("invalid_input", "Expected a limit between 1 and 500")
  return limit
}

const excerptHash = (anchor: Anchor) => createHash("sha256").update(anchor.excerpt).digest("hex")

function validateAnchor(anchor: Anchor, worktreeId?: string) {
  if (!worktreeId || anchor.worktreeId !== worktreeId) throw new WorkboardError("invalid_input", "Anchor worktree mismatch")
  for (const path of [anchor.path, anchor.oldPath]) {
    if (path !== undefined && (!path || path.startsWith("/") || path.split("/").includes("..") || path.includes("\0"))) {
      throw new WorkboardError("invalid_input", "Expected a worktree-relative path")
    }
  }
  if (!anchor.excerpt || anchor.startLine < 1 || (!anchor.segments && anchor.endLine < anchor.startLine)) {
    throw new WorkboardError("invalid_input", "Invalid selection")
  }
  if (anchor.segments) {
    const first = anchor.segments[0]
    const last = anchor.segments.at(-1)
    const previous = { old: 0, new: 0 }
    const selected = anchor.segments.map(({ side, line, startColumn, endColumn, text }, index) => {
      const valid = (column: number) => Number.isSafeInteger(column) && column >= 0 && column <= text.length &&
        !(column && /[\uD800-\uDBFF]/.test(text[column - 1]) && /[\uDC00-\uDFFF]/.test(text[column]))
      if (line <= previous[side] || !valid(startColumn) || !valid(endColumn) || endColumn < startColumn ||
          (index > 0 && startColumn !== 0) || (index < anchor.segments!.length - 1 && endColumn !== text.length)) {
        throw new WorkboardError("invalid_input", "Invalid selection segment")
      }
      previous[side] = line
      return text.slice(startColumn, endColumn)
    }).join("\n")
    if (first?.side !== anchor.side || first.line !== anchor.startLine || last?.line !== anchor.endLine || selected !== anchor.excerpt ||
        (anchor.startColumn !== undefined && anchor.startColumn !== first.startColumn) ||
        (anchor.endColumn !== undefined && anchor.endColumn !== last.endColumn)) {
      throw new WorkboardError("invalid_input", "Selection does not match excerpt")
    }
  }
}

export function createStore(pluginDataDir: string) {
  const db = openDatabase(pluginDataDir)
  const outbox = deliveryStore(db)
  const watermark = () => db.query<{ seq: number }, []>("SELECT coalesce(max(seq), 0) seq FROM changes").get()!.seq

  function message(row: Row): Message {
    const delivery = outbox.delivery({ issueId: row.issueId, messageId: row.messageId! })
    return { id: row.messageId!, author: JSON.parse(row.author), body: row.body!, createdAt: row.createdAt,
      ...(delivery && { delivery }) }
  }

  function summary(issueId: string, through: number): IssueSummary {
    const scope = db.query<Scope, [string]>("SELECT * FROM issues WHERE id = ?").get(issueId)
    if (!scope) throw new WorkboardError("not_found", "Workboard issue not found")
    const anchor: Anchor | undefined = scope.anchor ? JSON.parse(scope.anchor) : undefined
    if (anchor && excerptHash(anchor) !== scope.excerptSha256) throw new Error("Workboard excerpt checksum mismatch")
    const root = db.query<Row, [string]>("SELECT * FROM changes WHERE issueId = ? AND version = 1").get(issueId)!
    const status = db.query<Row, [string, number]>(`SELECT * FROM changes WHERE issueId = ? AND seq <= ?
      AND status IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(issueId, through)!
    const activity = db.query<{ updatedAt: number; version: number; replyCount: number }, [string, number]>(`
      SELECT createdAt updatedAt, max(version) version, count(messageId) - 1 replyCount
      FROM changes WHERE issueId = ? AND seq <= ?`).get(issueId, through)!
    return {
      id: issueId,
      ...(scope.worktreeId && { worktreeId: scope.worktreeId }),
      ...(anchor && { anchor }),
      root: message(root), ...activity,
      status: status.status!, statusBy: JSON.parse(status.author), statusAt: status.createdAt,
    }
  }

  function detail(issueId: string, through: number): Issue {
    const issue = summary(issueId, through)
    const rows = db.query<Row, [string, number]>(`SELECT * FROM changes WHERE issueId = ?
      AND seq <= ? ORDER BY seq`).all(issueId, through)
    return { ...issue, replies: rows.filter(row => row.version > 1 && row.body !== null).map(message) }
  }

  function list({ worktreeId, status, cursor, query, limit }: Input<"list">): Output<"list"> {
    outbox.expire()
    const size = pageSize(limit)
    const filter = digest({ worktreeId, status, query })
    let seq = watermark()
    let before = seq + 1
    if (cursor !== undefined) {
      const [watermarkText, boundary, signature, ...rest] = cursor.split(":")
      const snapshot = Number(watermarkText)
      before = Number(boundary)
      if (rest.length || signature !== filter || !Number.isSafeInteger(snapshot) || snapshot > seq ||
          !Number.isSafeInteger(before) || before < 1 || before > snapshot) throw new WorkboardError("invalid_input", "Invalid Workboard cursor")
      seq = snapshot
    }
    // Quote each term as literal text so search operators in user input can't
    // change the query or produce invalid FTS syntax.
    const terms = query?.trim().split(/\s+/).filter(Boolean).map(term => `"${term.replaceAll('"', '""')}"*`).join(" AND ")
    const rows = db.query<{ issueId: string; last: number }, (string | number | null)[]>(`
      SELECT i.id issueId, max(c.seq) last FROM issues i JOIN changes c ON c.issueId = i.id
      WHERE c.seq <= ? AND (? IS NULL OR i.worktreeId = ?)
        AND (? IS NULL OR (SELECT status FROM changes WHERE issueId = i.id AND seq <= ?
          AND status IS NOT NULL ORDER BY seq DESC LIMIT 1) = ?)
        ${terms ? "AND i.id IN (SELECT issueId FROM changes JOIN search ON search.rowid = changes.seq WHERE search MATCH ? AND seq <= ?)" : ""}
      GROUP BY i.id HAVING last < ? ORDER BY last DESC LIMIT ?
    `).all(seq, worktreeId ?? null, worktreeId ?? null, status ?? null, seq, status ?? null,
      ...(terms ? [terms, seq] : []), before, size + 1)
    return {
      seq, issues: rows.slice(0, size).map(row => summary(row.issueId, seq)),
      ...(rows.length > size && { next: `${seq}:${rows[size - 1].last}:${filter}` }),
    }
  }

  function changes({ after, limit }: Input<"changes">): Output<"changes"> {
    const size = pageSize(limit)
    const rows = db.query<Omit<Change, "worktreeId"> & { worktreeId: string | null }, [number, number]>(`
      SELECT seq, issueId, version, worktreeId FROM changes JOIN issues ON issues.id = changes.issueId
      WHERE seq > ? ORDER BY seq LIMIT ?`).all(after, size + 1)
    const changes = rows.slice(0, size).map(({ worktreeId, ...row }) => worktreeId ? { ...row, worktreeId } : row)
    return { changes, next: changes.at(-1)?.seq ?? after, hasMore: rows.length > size }
  }

  const write = db.transaction((input: CreateIssue | Reply | SetStatus, actor: Actor) => {
    if (!input.requestId.trim() || ("body" in input && !input.body.trim())) throw new WorkboardError("invalid_input", "Missing request ID or message")
    if ("source" in input || "target" in input) {
      if (actor.kind !== "user" || !("body" in input)) throw new Error("Only user messages can select a session")
      if (input.source) actor = { kind: "user", server: input.source.server, sessionId: input.source.sessionId }
    }
    // Invocation IDs can change on retries; the originating session cannot.
    const fingerprint = digest({ input, kind: actor.kind, sessionId: actor.sessionId, agent: actor.kind === "agent" ? actor.agent : undefined })
    const previous = db.query<Row & { fingerprint: string }, [string]>("SELECT * FROM changes WHERE requestId = ?").get(input.requestId)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new WorkboardError("request_conflict", "Workboard request ID already used for a different operation")
      return detail(previous.issueId, previous.seq)
    }
    let version = 1
    let status: Status | null = null
    const issueId = "issueId" in input ? input.issueId : randomUUID()
    if ("issueId" in input) {
      const current = summary(issueId, watermark())
      version = current.version + 1
      if ("status" in input) {
        if (input.expectedVersion !== current.version) throw new WorkboardError("version_conflict", "Workboard issue changed; reload before changing status")
        if (input.status === current.status) throw new WorkboardError("version_conflict", "Issue already has that status")
        status = input.status
      }
    } else {
      status = "open"
      if (input.anchor) validateAnchor(input.anchor, input.worktreeId)
      db.run("INSERT INTO issues(id, worktreeId, anchor, excerptSha256) VALUES (?, ?, ?, ?)",
        [issueId, input.worktreeId ?? null, input.anchor ? JSON.stringify(input.anchor) : null,
          input.anchor ? excerptHash(input.anchor) : null])
    }
    const messageId = "body" in input ? randomUUID() : null
    const result = db.run(`INSERT INTO changes(issueId, version, requestId, fingerprint, createdAt, author, status, messageId, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [issueId, version, input.requestId, fingerprint, Date.now(), JSON.stringify(actor),
      status, messageId, "body" in input ? input.body : null])
    const issue = detail(issueId, Number(result.lastInsertRowid))
    if (messageId && "target" in input && input.target) {
      const current = issue.replies.at(-1) ?? issue.root
      current.delivery = outbox.enqueue(issue, messageId, input.target)
    }
    return issue
  })

  return {
    storageInfo: () => ({ pluginDataDir }), list, changes, watermark,
    links: outbox.links, link: outbox.link, unlink: outbox.unlink,
    claimDelivery: outbox.claimDelivery, finishDelivery: outbox.finishDelivery,
    reconcileDelivery: outbox.reconcileDelivery,
    latestNotice: outbox.latestNotice, notices: outbox.notices,
    get: ({ issueId }: Input<"get">) => {
      outbox.expire()
      return db.transaction(() => detail(issueId, watermark()))()
    },
    create: (input: CreateIssue, actor: Actor) => write.immediate(input, actor),
    reply: (input: Reply, actor: Actor) => write.immediate(input, actor),
    setStatus: (input: SetStatus, actor: Actor) => write.immediate(input, actor),
    close: () => db.close(),
  }
}
