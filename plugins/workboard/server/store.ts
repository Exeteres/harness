import { createHash, randomUUID } from "node:crypto"
import type { Input, Output } from "../shared/rpc.ts"
import type { Actor, Anchor, Attachment, Change, CreateIssue, Issue, IssueSummary, Message, Reply, SetStatus, Status } from "../shared/types.ts"
import { createAttachmentStore } from "./attachments.ts"
import type { Worktree } from "../shared/provider.ts"
import type { Registration } from "./observations.ts"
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
  parts: string | null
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
const contentHash = ({ before, excerpt, after, segments }: Anchor) => digest({ before, excerpt, after, rows: segments?.map(s => s.text) })

function validateAnchor(anchor: Anchor, worktreeId?: string) {
  if (!worktreeId || anchor.worktreeId !== worktreeId) throw new WorkboardError("invalid_input", "Anchor worktree mismatch")
  for (const path of [anchor.path, anchor.oldPath]) {
    if (path !== undefined && (!path || path.startsWith("/") || path.split("/").includes("..") || path.includes("\0"))) {
      throw new WorkboardError("invalid_input", "Expected a worktree-relative path")
    }
  }
  if (!anchor.excerpt || anchor.excerpt.length > 16000 || !anchor.segments?.length || anchor.segments.length > 500 ||
      anchor.startLine < 1) {
    throw new WorkboardError("invalid_input", "Invalid selection")
  }
  if (anchor.segments) {
    const first = anchor.segments[0]
    const last = anchor.segments.at(-1)
    const previous = { old: 0, new: 0, meta: 0 }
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
  function capture(issueId: string, anchor: Anchor, createdAt: number) {
    db.run("INSERT INTO snapshots VALUES (?, ?, ?, ?, ?)",
      [issueId, JSON.stringify(anchor), digest(anchor), contentHash(anchor), createdAt])
  }
  db.transaction(() => {
    const pending = db.query<{ id: string; anchor: string; createdAt: number }, []>(`SELECT i.id, i.anchor, c.createdAt
      FROM issues i JOIN changes c ON c.issueId = i.id AND c.version = 1 LEFT JOIN snapshots s ON s.issueId = i.id
      WHERE i.anchor IS NOT NULL AND s.issueId IS NULL`).all()
    for (const row of pending) capture(row.id, JSON.parse(row.anchor), row.createdAt)
  }).immediate()
  const uploads = createAttachmentStore(pluginDataDir)
  const metadata = db.query<Attachment, [string]>("SELECT * FROM attachments WHERE id = ?")
  async function uploadAttachment(input: Input<"uploadAttachment">) {
    const file = await uploads.upload(input)
    db.run("INSERT INTO attachments(id, name, mime, size, sha256) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      [file.id, file.name, file.mime, file.size, file.sha256])
    if (digest(metadata.get(file.id)) !== digest(file)) throw new WorkboardError("request_conflict", "Attachment changed")
    return file
  }
  async function readAttachment(input: Input<"readAttachment">) {
    const expected = metadata.get(input.id)
    if (!expected) throw new WorkboardError("not_found", "Attachment unavailable")
    const { base64, ...file } = await uploads.read(input)
    if (digest(expected) !== digest(file)) throw new WorkboardError("invalid_input", "Attachment changed")
    return { ...file, base64 }
  }
  const outbox = deliveryStore(db, readAttachment)
  const recorded = db.query<{ worktreeId: string }, [string, string]>(
    "SELECT worktreeId FROM visits WHERE server = 'local' AND sessionId = ? AND eventKey = ?")
  function reconcile(tree: Registration) {
    if (tree.worktreeId === tree.nativeWorktreeId) return
    // A native ID alone cannot establish ownership, even with one configured provider.
    const rows = db.query<{ server: string; sessionId: string; firstSeen: number }, [string, string, string, string]>(`
      UPDATE visits SET worktreeId = ? WHERE providerId = ? AND repositoryId = ? AND nativeWorktreeId = ?
        AND worktreeId = nativeWorktreeId RETURNING server, sessionId, firstSeen`)
      .all(tree.worktreeId, tree.providerId, tree.repositoryId, tree.nativeWorktreeId)
    for (const row of rows) outbox.observeSession(tree.worktreeId, row, row.firstSeen)
    db.run(`DELETE FROM observations AS o WHERE worktreeId = ? AND EXISTS (
      SELECT 1 FROM visits v WHERE v.worktreeId = ? AND v.server = o.server AND v.sessionId = o.sessionId
        AND v.firstSeen = o.firstSeen AND v.nativeWorktreeId = o.worktreeId)`, [tree.nativeWorktreeId, tree.worktreeId])
  }
  const record = db.transaction((sessionId: string, key: string, time: number, tree: Registration) => {
    const inserted = db.run(`INSERT INTO visits VALUES ('local', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [sessionId, key, time, tree.providerId, tree.repositoryId, tree.nativeWorktreeId, tree.worktreeId])
    if (inserted.changes) outbox.observeSession(tree.worktreeId, { server: "local", sessionId }, time)
    if (inserted.changes) reconcile(tree)
    db.run("DELETE FROM pendingVisits WHERE sessionId = ? AND eventKey = ?", [sessionId, key])
  })
  const migrate = db.transaction((trees: Worktree[], _complete: boolean, scope?: string) => {
    const now = Date.now()
    const stored = new Map(db.query<{ id: string; metadata: string; firstSeenAt: number }, [string | null, string | null]>(
      "SELECT id, metadata, firstSeenAt FROM worktrees WHERE ? IS NULL OR providerId = ?").all(scope ?? null, scope ?? null).map(row => [row.id, row]))
    const save = db.query(`INSERT INTO worktrees VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      metadata = excluded.metadata, lastSeenAt = excluded.lastSeenAt`)
    for (const tree of trees) {
      const key = tree.nativeWorktreeId!
      const previous = stored.get(tree.worktreeId)
      stored.delete(tree.worktreeId)
      tree.firstSeenAt = previous?.firstSeenAt ?? now
      tree.lastSeenAt = now
      save.run(tree.worktreeId, tree.provider!.id, tree.repositoryId, key, JSON.stringify(tree), tree.firstSeenAt, now)
      if (key === tree.worktreeId) continue
      const providerId = tree.provider!.id
      db.run(`UPDATE issues SET worktreeId = ?, anchor = json_set(anchor, '$.worktreeId', ?)
        WHERE worktreeId = ? AND json_extract(anchor, '$.providerId') = ? AND json_extract(anchor, '$.repositoryId') = ?
        AND json_extract(anchor, '$.worktreeId') = worktreeId AND NOT EXISTS (SELECT 1 FROM worktrees WHERE id = ?)`,
        [tree.worktreeId, tree.worktreeId, key, providerId, tree.repositoryId, key])
      reconcile({ providerId, repositoryId: tree.repositoryId, nativeWorktreeId: key, worktreeId: tree.worktreeId })
    }
    for (const row of stored.values()) {
      const previous: Worktree = JSON.parse(row.metadata)
      trees.push({ ...previous, availability: previous.availability === "missing" ? "missing" : "unavailable" })
    }
  })
  const watermark = () => db.query<{ seq: number }, []>("SELECT seq FROM watermark").get()!.seq

  function message(row: Row): Message {
    const delivery = outbox.delivery({ issueId: row.issueId, messageId: row.messageId! })
    const attachments = db.query<Attachment, [string]>(`SELECT id, name, mime, size, sha256 FROM attachments
      JOIN messageAttachments ON attachmentId = id WHERE messageId = ? ORDER BY ordinal`).all(row.messageId!)
    const author: Actor = JSON.parse(row.author)
    const { server, sessionId, messageId } = author
    const parts = row.parts ? JSON.parse(row.parts) : [
      ...(row.body ? [{ type: "text", text: row.body }] : []),
      ...attachments.map(file => ({ type: "file", attachmentId: file.id })),
    ]
    return { id: row.messageId!, issueId: row.issueId, sequence: row.seq, author, parts, body: row.body!, createdAt: row.createdAt,
      ...(sessionId && { source: { ...(server && { server }), sessionId, ...(messageId && { messageId }) } }),
      ...(delivery && { delivery }), ...(attachments.length && { attachments }) }
  }

  function summary(issueId: string, through: number): IssueSummary {
    const scope = db.query<Scope, [string]>("SELECT * FROM issues WHERE id = ?").get(issueId)
    if (!scope) throw new WorkboardError("not_found", "Workboard issue not found")
    const anchor: Anchor | undefined = scope.anchor ? JSON.parse(scope.anchor) : undefined
    if (anchor && excerptHash(anchor) !== scope.excerptSha256) throw new Error("Workboard excerpt checksum mismatch")
    let snapshot: IssueSummary["snapshot"]
    if (anchor) {
      const row = db.query<{ capturedContext: string; fingerprint: string; contentHash: string; createdAt: number }, [string]>(
        "SELECT capturedContext, fingerprint, contentHash, createdAt FROM snapshots WHERE issueId = ?").get(issueId)!
      const original: Anchor = JSON.parse(row.capturedContext)
      if (digest(original) !== row.fingerprint || contentHash(original) !== row.contentHash ||
          digest({ ...anchor, worktreeId: original.worktreeId }) !== row.fingerprint) throw new Error("Workboard snapshot checksum mismatch")
      snapshot = { ...row, id: original.snapshotId, capturedContext: original }
    }
    const root = db.query<Row, [string]>("SELECT * FROM changes WHERE issueId = ? AND version = 1").get(issueId)!
    const status = db.query<Row, [string, number]>(`SELECT * FROM changes WHERE issueId = ? AND seq <= ?
      AND status IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(issueId, through)!
    const activity = db.query<{ updatedAt: number; version: number; replyCount: number }, [string, number]>(`
      SELECT createdAt updatedAt, max(version) version, count(messageId) - 1 replyCount
      FROM changes WHERE issueId = ? AND seq <= ?`).get(issueId, through)!
    return {
      id: issueId, number: root.seq, createdAt: root.createdAt, origin: scope.worktreeId ? "review" : "board",
      ...(status.status === "resolved" && { resolvedAt: status.createdAt }),
      ...(snapshot && { snapshot }),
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
    const statusHistory = rows.filter(row => row.status).map(row => ({ status: row.status!, version: row.version,
      author: JSON.parse(row.author), createdAt: row.createdAt }))
    return { ...issue, statusHistory, replies: rows.filter(row => row.version > 1 && row.body !== null).map(message) }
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
      SELECT seq, issueId, version, worktreeId FROM (
        SELECT seq, issueId, version FROM changes UNION ALL SELECT seq, issueId, version FROM remaps
      ) journal JOIN issues ON issues.id = journal.issueId
      WHERE seq > ? ORDER BY seq LIMIT ?`).all(after, size + 1)
    const changes = rows.slice(0, size).map(({ worktreeId, ...row }) => worktreeId ? { ...row, worktreeId } : row)
    return { changes, next: changes.at(-1)?.seq ?? after, hasMore: rows.length > size }
  }

  const write = db.transaction((input: CreateIssue | Reply | SetStatus, actor: Actor) => {
    const ids = "body" in input ? input.attachmentIds ?? [] : []
    if (!input.requestId.trim() || ("body" in input && !input.body.trim() && !ids.length && !input.parts?.some(p => p.type === "reference")))
      throw new WorkboardError("invalid_input", "Missing request ID or message")
    if (ids.length && actor.kind !== "user") throw new WorkboardError("invalid_input", "Only user messages can attach files")
    if ("source" in input || "target" in input) {
      if (actor.kind !== "user" || !("body" in input)) throw new Error("Only user messages can select a session")
      if (input.source) actor = { ...actor, ...input.source, kind: "user" }
    }
    // Invocation IDs can change on retries; the originating session cannot.
    const fingerprint = digest({ input, kind: actor.kind, sessionId: actor.sessionId, agent: actor.kind === "agent" ? actor.agent : undefined })
    const previous = db.query<Row & { fingerprint: string }, [string]>("SELECT * FROM changes WHERE requestId = ?").get(input.requestId)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new WorkboardError("request_conflict", "Workboard request ID already used for a different operation")
      return detail(previous.issueId, previous.seq)
    }
    const createdAt = Date.now()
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
      let { anchor, worktreeId } = input
      if (anchor) validateAnchor(anchor, worktreeId)
      if (worktreeId) {
        const owner = db.query<{ id: string; providerId: string; repositoryId: string }, [string]>(
          "SELECT id, providerId, repositoryId FROM worktrees WHERE id = ?").get(worktreeId) ?? (anchor &&
          db.query<{ id: string; providerId: string; repositoryId: string }, [string, string, string]>(`SELECT id, providerId, repositoryId
            FROM worktrees WHERE providerId = ? AND repositoryId = ? AND nativeWorktreeId = ?`)
            .get(anchor.providerId, anchor.repositoryId, worktreeId))
        if (!owner) throw new WorkboardError("invalid_input", "Unknown worktree; discover it before creating a review")
        if (anchor && (owner.providerId !== anchor.providerId || owner.repositoryId !== anchor.repositoryId))
          throw new WorkboardError("invalid_input", "Anchor provider or repository mismatch")
        worktreeId = owner.id
        if (anchor) anchor = { ...anchor, worktreeId }
      }
      db.run("INSERT INTO issues(id, worktreeId, anchor, excerptSha256) VALUES (?, ?, ?, ?)",
        [issueId, worktreeId ?? null, anchor ? JSON.stringify(anchor) : null, anchor ? excerptHash(anchor) : null])
      if (input.anchor) capture(issueId, input.anchor, createdAt)
    }
    const messageId = "body" in input ? randomUUID() : null
    const parts = "body" in input ? input.parts : undefined
    if (parts && "body" in input) {
      let text = "", index = 0
      for (const part of parts) {
        if (part.type === "text" && typeof part.text === "string") text += part.text
        else if (part.type === "file" && part.attachmentId && part.attachmentId === ids[index]) index++
        else if (part.type !== "reference" || !part.issueId || !db.query(`SELECT 1 FROM changes WHERE issueId = ?
          AND (? IS NULL OR messageId = ?) LIMIT 1`).get(part.issueId, part.messageId ?? null, part.messageId ?? null))
          throw new WorkboardError("invalid_input", "Invalid message part")
      }
      if (text !== input.body || index !== ids.length) throw new WorkboardError("invalid_input", "Message parts do not match content")
    }
    const result = db.run(`INSERT INTO changes(seq, issueId, version, requestId, fingerprint, createdAt, author, status, messageId, body, parts)
      VALUES ((SELECT seq + 1 FROM watermark), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [issueId, version, input.requestId, fingerprint, createdAt, JSON.stringify(actor),
      status, messageId, "body" in input ? input.body : null, parts ? JSON.stringify(parts) : null])
    if (messageId && ids.length) {
      if (ids.length > 10 || new Set(ids).size !== ids.length) throw new WorkboardError("invalid_input", "Expected up to 10 distinct attachments")
      let total = 0
      ids.forEach((id, ordinal) => {
        const file = metadata.get(id)
        if (!file) throw new WorkboardError("not_found", "Attachment unavailable")
        total += file.size
        if (total > 16 * 1024 * 1024) throw new WorkboardError("invalid_input", "Attachments exceed 16 MiB")
        db.run("INSERT INTO messageAttachments(messageId, ordinal, attachmentId) VALUES (?, ?, ?)", [messageId, ordinal, id])
      })
    }
    const issue = detail(issueId, Number(result.lastInsertRowid))
    if (messageId && "target" in input && input.target) {
      const current = issue.replies.at(-1) ?? issue.root
      current.delivery = outbox.enqueue(issue, messageId, input.target)
    }
    return issue
  })

  return {
    storageInfo: () => ({ pluginDataDir }), list, changes, watermark,
    uploadAttachment, readAttachment,
    links: outbox.links, observeSession: outbox.observeSession,
    visits: {
      has: (sessionId: string, key: string) => !!recorded.get(sessionId, key), record: record.immediate,
      evidence: (sessionId: string, key: string) => db.query<{ identity: string }, [string, string]>(
        "SELECT identity FROM pendingVisits WHERE sessionId = ? AND eventKey = ?").get(sessionId, key)?.identity,
      pending: () => db.query<{ sessionId: string; eventKey: string; directory: string; identity: string; firstSeen: number }, []>(
        "SELECT * FROM pendingVisits ORDER BY firstSeen").all(),
      defer(sessionId: string, key: string, directory: string, identity: string, time: number) {
        db.run(`INSERT INTO pendingVisits SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS
          (SELECT 1 FROM visits WHERE sessionId = ? AND eventKey = ?) ON CONFLICT DO NOTHING`,
          [sessionId, key, directory, identity, time, sessionId, key])
      },
    },
    gitRoots: () => db.query<{ root: string }, []>("SELECT json_extract(metadata, '$.root') root FROM worktrees WHERE providerId = 'git'").all().map(row => row.root),
    migrate: migrate.immediate,
    comparisonOwners: {
      bind(token: string, binding: string) {
        // A null binding quarantines a reused provider token across windows and restarts.
        db.run(`INSERT INTO comparisonOwners VALUES (?, ?) ON CONFLICT(token) DO UPDATE SET binding = NULL
          WHERE comparisonOwners.binding <> excluded.binding`, [token, binding])
      },
      matches(token: string, binding: string) {
        return !!db.query("SELECT 1 FROM comparisonOwners WHERE token = ? AND binding = ?").get(token, binding)
      },
    },
    savedProviders: () => db.query<{ providerId: string }, []>("SELECT DISTINCT providerId FROM worktrees").all().map(row => row.providerId),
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
