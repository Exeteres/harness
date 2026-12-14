import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "./store.ts"
import { openDatabase } from "./database.ts"
import type { Actor, Anchor } from "../shared/types.ts"

const directory = () => mkdtempSync(join(tmpdir(), "workboard-"))
const user: Actor = { kind: "user" }
const agent: Actor = { kind: "agent", sessionId: "ses_1", agent: "reviewer", messageId: "msg_1", toolCallId: "call_1" }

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
