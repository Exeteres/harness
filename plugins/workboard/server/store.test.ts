import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "./store.ts"
import { openDatabase } from "./database.ts"
import { treeKey } from "./vcs/index.ts"
import type { Actor, Anchor } from "../shared/types.ts"

const directory = () => mkdtempSync(join(tmpdir(), "workboard-"))
const user: Actor = { kind: "user" }
const agent: Actor = { kind: "agent", sessionId: "ses_1", agent: "reviewer", messageId: "msg_1", toolCallId: "call_1" }

test("scoped migration preserves original captures, message order, retry identity and status history", async () => {
  const dir = directory()
  const store = createStore(dir)
  const tree = { provider: { id: "example", name: "Display", modes: [] }, repositoryId: "r", nativeWorktreeId: "w",
    worktreeId: treeKey("example", "r", "w"), root: "/old" }
  const anchor: Anchor = { providerId: "example", repositoryId: "r", worktreeId: "w", mode: "working", snapshotId: "provider-token",
    segments: [{ side: "new", line: 1, startColumn: 0, endColumn: 4, text: "line" }],
    baseRevision: null, headRevision: null, path: "test", side: "new", startLine: 1, endLine: 1, excerpt: "line", before: "before" }
  const input = { worktreeId: "w", requestId: "old", body: "review", anchor }
  store.migrate([{ ...tree, worktreeId: "w" }], true)
  const issue = store.create(input, user)
  const file = await store.uploadAttachment({ requestId: "file", name: "file.txt", mime: "text/plain", size: 2, base64: "aGk=" })
  const parts = [{ type: "text" as const, text: "a" }, { type: "file" as const, attachmentId: file.id },
    { type: "reference" as const, issueId: issue.id }, { type: "text" as const, text: "b" }]
  store.reply({ issueId: issue.id, requestId: "reply", body: "ab", parts, attachmentIds: [file.id],
    source: { server: "local", sessionId: "source", messageId: "msg" } }, user)
  store.setStatus({ issueId: issue.id, requestId: "done", status: "resolved", expectedVersion: 2 }, agent)
  store.visits.record("source", "start", 20, { ...tree, providerId: "example", worktreeId: "w" })
  store.observeSession("w", { server: "local", sessionId: "unknown" }, 10)
  const legacy = openDatabase(dir)
  legacy.run("DELETE FROM worktrees")
  legacy.close()
  const reader = createStore(dir)
  const before = reader.list({}).seq
  store.migrate([tree], false, "example")
  store.migrate([tree], true)
  expect(reader.changes({ after: before }).changes).toEqual([{ issueId: issue.id, version: 3, seq: before + 1, worktreeId: tree.worktreeId }])
  expect(reader.list({ query: "review" }).issues[0].worktreeId).toBe(tree.worktreeId)
  expect(reader.links({ worktreeId: "w" }).sessions).toEqual([{ server: "local", sessionId: "unknown" }])
  expect(reader.create({ body: "next", requestId: "next" }, user).number).toBe(before + 2)
  reader.close()
  store.close()
  const reopened = createStore(dir)
  const saved = reopened.get({ issueId: issue.id })
  expect(saved).toMatchObject({ number: issue.number, origin: "review", worktreeId: tree.worktreeId,
    anchor: { ...anchor, worktreeId: tree.worktreeId }, snapshot: { capturedContext: anchor } })
  expect(saved.snapshot?.contentHash).toMatch(/^[a-f0-9]{64}$/)
  expect(saved.snapshot?.fingerprint).toEqual(issue.snapshot!.fingerprint)
  expect(saved.replies[0]).toMatchObject({ parts, source: { server: "local", sessionId: "source", messageId: "msg" } })
  expect(saved.statusHistory.map(s => s.status)).toEqual(["open", "resolved"])
  expect(saved.statusHistory[1]).toMatchObject({ author: agent, createdAt: saved.resolvedAt })
  expect(reopened.create(input, user).id).toBe(issue.id)
  expect(reopened.links(tree).sessions).toEqual([{ server: "local", sessionId: "source" }])
  reopened.close()
})

test("ordered cross-side UTF-16 excerpts survive reopening with no checkout", () => {
  const dir = directory()
  const store = createStore(dir)
  const anchor: Anchor = {
    worktreeId: "gone", repositoryId: "repo", providerId: "git", snapshotId: "snapshot",
    path: "b", oldPath: "a", baseRevision: "base", headRevision: "head", mode: "branch",
    side: "old", startLine: 80, endLine: 3, startColumn: 1, endColumn: 2,
    before: "prefix", after: "suffix", excerpt: "🌱\nbl",
    segments: [
      { side: "old", line: 80, startColumn: 1, endColumn: 3, text: "a🌱" },
      { side: "new", line: 3, startColumn: 0, endColumn: 2, text: "blue" },
    ],
  }
  const input = { worktreeId: "gone", requestId: "review", body: "check", anchor }
  expect(() => store.create(input, user)).toThrow("Unknown worktree")
  store.migrate([{ worktreeId: "gone", nativeWorktreeId: "gone", repositoryId: "repo", root: "/gone",
    provider: { id: "git", name: "Git", modes: [] }, availability: "missing" }], true)
  expect(() => store.create({ ...input, worktreeId: "other" }, user)).toThrow("worktree")
  const broken = structuredClone(input)
  broken.anchor.segments![0].startColumn = 2
  expect(() => store.create(broken, user)).toThrow("segment")
  const { id } = store.create(input, user)
  store.create({ requestId: "global", body: "elsewhere" }, user)
  store.close()
  const reopened = createStore(dir)
  expect(reopened.get({ issueId: id }).anchor).toEqual(anchor)
  expect(reopened.list({}).issues).toHaveLength(2)
  expect(reopened.list({ worktreeId: "gone" }).issues.map(i => i.id)).toEqual([id])
  expect(reopened.list({ worktreeId: "other" }).issues).toHaveLength(0)
  reopened.close()
  const db = openDatabase(dir)
  db.run("UPDATE issues SET excerptSha256 = 'bad' WHERE id = ?", [id])
  db.close()
  const corrupted = createStore(dir)
  expect(() => corrupted.get({ issueId: id })).toThrow("checksum")
  corrupted.close()
})

test("idempotent writes, explicit transitions and reconnect across connections", () => {
  const dir = directory()
  const a = createStore(dir)
  const b = createStore(dir)
  const create = { requestId: "create", body: "Original" }
  const issue = a.create(create, agent)
  const issueId = issue.id
  const transition = { requestId: "close", issueId, expectedVersion: 1, status: "resolved" as const }
  b.setStatus(transition, user)
  const reply = a.reply({ requestId: "reply", issueId, body: "Пример привета" }, agent)
  expect(reply.status).toBe("resolved")
  expect(reply.statusBy).toEqual(user)
  expect(reply.replies[0].author).toEqual(agent)
  expect(b.create(create, { ...agent, toolCallId: "retry" })).toEqual(issue)
  expect(() => a.create(create, user)).toThrow("request ID")
  expect(() => a.setStatus({ ...transition, requestId: "new" }, user)).toThrow("reload")
  const current = b.setStatus({ requestId: "open", issueId, expectedVersion: 3, status: "open" }, agent)
  expect(current.statusBy).toEqual(agent)
  expect(a.list({ query: "Пример прив", status: "open" }).issues[0].id).toBe(issueId)
  expect(a.list({ query: '" OR *' }).issues).toHaveLength(0)
  expect(a.list({ query: "Orig", status: "resolved" }).issues).toHaveLength(0)
  expect(a.changes({ after: 0, limit: 2 })).toMatchObject({ next: 2, hasMore: true })
  expect(b.changes({ after: 2 }).changes.map(c => c.version)).toEqual([3, 4])
  a.close()
  b.close()
  const db = openDatabase(dir)
  expect(db.query("SELECT status FROM changes WHERE status IS NOT NULL ORDER BY seq").values()).toEqual([["open"], ["resolved"], ["open"]])
  db.close()
})

test("paging preserves the initial watermark even if the next issue changes", () => {
  const store = createStore(directory())
  const first = store.create({ requestId: "1", body: "first" }, user)
  store.create({ requestId: "2", body: "second" }, user)
  const page = store.list({ limit: 1, status: "open" })
  store.setStatus({ requestId: "3", issueId: first.id, expectedVersion: 1, status: "resolved" }, agent)
  const next = store.list({ cursor: page.next, status: "open" })
  expect(next.seq).toBe(page.seq)
  expect(next.issues[0]).toMatchObject({ id: first.id, version: 1, status: "open" })
  expect(() => store.list({ cursor: page.next, status: "resolved" })).toThrow("cursor")
  store.close()
})

test("concurrent first launch migrates once and serializes independent processes", async () => {
  const dir = directory()
  const workers = Array.from({ length: 4 }, (_, i) => Bun.spawn([process.execPath, "-e", `
    import { createStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).pathname)}
    const store = createStore(${JSON.stringify(dir)})
    const actor = { kind: "user" }
    const issue = store.create({ requestId: "shared", body: "thread" }, actor)
    for (let j = 0; j < 5; j++) store.reply({ issueId: issue.id, requestId: "${i}:" + j, body: "reply" }, actor)
    store.close()
  `], { stderr: "inherit" }))
  expect(await Promise.all(workers.map(w => w.exited))).toEqual([0, 0, 0, 0])
  const store = createStore(dir)
  expect(store.list({}).issues).toMatchObject([{ version: 21, replyCount: 20 }])
  expect(store.watermark()).toBe(21)
  store.close()
})
