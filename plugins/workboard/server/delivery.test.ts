import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "./database.ts"
import { createStore } from "./store.ts"

const directory = () => mkdtempSync(join(tmpdir(), "workboard-delivery-"))
const user = { kind: "user" } as const
const source = { server: "local", sessionId: "ses_origin" }
const target = { server: "other", sessionId: "ses_origin" }

test("session observations retain earliest visits across switches, duplicate events and restart", () => {
  const dir = directory()
  const store = createStore(dir)
  store.observeSession("a", source, 10)
  store.observeSession("a", target, 20)
  store.observeSession("b", source, 30)
  store.observeSession("a", source, 40)
  expect(store.links({ worktreeId: "a" }).sessions).toEqual([source, target])
  store.observeSession("a", target, 5)
  store.close()
  const reopened = createStore(dir)
  expect(reopened.links({ worktreeId: "a" }).sessions).toEqual([target, source])
  expect(reopened.links({ worktreeId: "b" }).sessions).toEqual([source])
  expect(reopened.notices(0).map(n => n.worktreeId)).toEqual(["a", "a", "b", "a"])
  reopened.close()
})

test("attachment-only reviews and replies survive restart and prepare identical bytes for retry", async () => {
  const dir = directory()
  const store = createStore(dir)
  const upload = { requestId: "upload", name: "a.txt", mime: "text/plain", size: 2, base64: "aGk=" }
  const file = await store.uploadAttachment(upload)
  const second = await store.uploadAttachment({ ...upload, requestId: "other", name: "b.txt" })
  store.migrate([{ worktreeId: "tree", nativeWorktreeId: "tree", repositoryId: "repo", root: "/tree",
    provider: { id: "git", name: "Git", modes: [] } }], true)
  const input = { requestId: "create", body: "", attachmentIds: [file.id], worktreeId: "tree" }
  expect(() => store.create({ ...input, attachmentIds: ["missing"] }, user)).toThrow("unavailable")
  expect(() => store.create({ ...input, attachmentIds: [file.id, file.id] }, user)).toThrow("distinct")
  const issue = store.create(input, user)
  expect(store.create(input, user).root.attachments).toEqual([file])
  const reply = store.reply({ issueId: issue.id, requestId: "reply", body: "", attachmentIds: [second.id, file.id], target }, user)
  const key = { issueId: issue.id, messageId: reply.replies[0].id, requestId: "attempt" }
  const result = await store.claimDelivery(key)
  if (!result.claimed) throw new Error("Missing claim")
  expect(result.files).toEqual([second, file].map(f => ({ name: f.name, uri: "data:text/plain;base64,aGk=" })))
  expect(await store.claimDelivery(key)).not.toHaveProperty("files")
  store.finishDelivery({ ...key, state: "failed", error: "Unsupported file" })
  store.close()
  const reopened = createStore(dir)
  expect(reopened.get(key).replies[0].attachments).toEqual([second, file])
  expect(await reopened.readAttachment(file)).toEqual({ ...file, base64: upload.base64 })
  expect(await reopened.claimDelivery({ ...key, requestId: "retry" })).toMatchObject({ files: result.files, text: result.text })
  reopened.close()
})

test("exclusive claims return frozen text once per attempt, retrying a failed send never duplicates the message", async () => {
  const dir = directory()
  const store = createStore(dir)
  store.migrate([{ worktreeId: "tree", nativeWorktreeId: "tree", repositoryId: "repo", root: "/tree",
    provider: { id: "git", name: "Git", modes: [] } }], true)
  const input = { requestId: "create", body: "root", source, worktreeId: "tree", anchor: {
    worktreeId: "tree", repositoryId: "repo", providerId: "git", snapshotId: "snapshot",
    path: "test.ts", baseRevision: "base", headRevision: null, mode: "working", side: "new",
    startLine: 3, endLine: 3, excerpt: "original code",
    segments: [{ side: "new" as const, line: 3, startColumn: 0, endColumn: 13, text: "original code" }].slice(),
  } } as const
  const { id: issueId, root } = store.create(input, user)
  expect(root.author).toEqual({ kind: "user", ...source })
  expect(root.delivery).toBeUndefined()
  const agent = { kind: "agent", sessionId: "ses_other", agent: "reviewer" } as const
  const reply = { issueId, target, requestId: "reply", body: "explicit send" }
  expect(() => store.reply(reply, agent)).toThrow("Only user")
  store.reply({ issueId, requestId: "first", body: "prior context" }, agent)
  const message = store.reply(reply, user).replies[1]
  expect(message.author).toEqual(user)
  expect(message.delivery).toMatchObject({ state: "pending", target })
  expect(message.delivery?.promptId).toMatch(/^msg_[a-z0-9]+$/)
  expect(store.links({ worktreeId: "tree" }).sessions).toEqual([])
  const key = { issueId, messageId: message.id }
  const attempt = { ...key, requestId: "attempt" }
  const first = await store.claimDelivery(attempt)
  if (!first.claimed) throw new Error("First claim lost")
  const other = createStore(dir)
  const loser = { ...key, requestId: "loser" }
  for (const claim of [attempt, loser]) {
    const result = await other.claimDelivery(claim)
    expect(result.claimed).toBe(false)
    expect(result).not.toHaveProperty("text")
  }
  expect(() => other.finishDelivery({ ...loser, state: "sent" })).toThrow("own")
  const failed = { ...attempt, state: "failed", error: "Target disappeared" } as const
  expect(other.finishDelivery(failed).error).toBe(failed.error)
  expect(store.finishDelivery(failed)).toEqual(other.get({ issueId }).replies[1].delivery!)
  store.reply({ issueId, body: "later reply", requestId: "later" }, agent)
  store.close()
  other.close()
  const restarted = createStore(dir)
  expect((await restarted.claimDelivery(loser)).claimed).toBe(false)
  const retry = { ...key, requestId: "retry" }
  const second = await restarted.claimDelivery(retry)
  if (!second.claimed) throw new Error("Retry lost")
  expect(second.delivery.promptId).toBe(first.delivery.promptId)
  expect(second.text).toBe(first.text)
  for (const text of [issueId, message.id, "original code", "root", "prior context", "explicit send"]) expect(second.text).toContain(text)
  expect(second.text).not.toContain("later reply")
  expect(second.text).not.toContain("workboard.get")
  expect(() => restarted.finishDelivery(failed)).toThrow("own")
  restarted.finishDelivery({ ...retry, state: "sent" })
  expect((await restarted.claimDelivery({ ...key, requestId: "again" })).claimed).toBe(false)
  expect(restarted.reply(reply, user).replies[1].delivery?.state).toBe("sent")
  expect(restarted.get({ issueId }).replies).toHaveLength(3)
  expect(restarted.watermark()).toBe(4)
  restarted.close()
})

test("message and outbox roll back together; crashed claims become unknown and cannot blindly resend", async () => {
  const dir = directory()
  const db = openDatabase(dir)
  const store = createStore(dir)
  const create = { body: "root", requestId: "1", target }
  db.run("CREATE TRIGGER broken BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'outbox failed'); END")
  expect(() => store.create(create, user)).toThrow("outbox failed")
  expect(store.list({}).issues).toEqual([])
  db.run("DROP TRIGGER broken")
  const issue = store.create(create, user)
  expect(store.list({}).issues[0].root.delivery).not.toHaveProperty("text")
  const key = { issueId: issue.id, messageId: issue.root.id }
  const claim = { ...key, requestId: "attempt" }
  expect((await store.claimDelivery(claim)).claimed).toBe(true)
  store.close()
  db.run("UPDATE deliveries SET updatedAt = 0")
  db.close()
  const reopened = createStore(dir)
  expect(reopened.get({ issueId: issue.id }).root.delivery?.state).toBe("unknown")
  expect((await reopened.claimDelivery({ ...key, requestId: "restart" })).claimed).toBe(false)
  expect(reopened.finishDelivery({ ...claim, state: "sent" }).state).toBe("sent")
  const reply = reopened.reply({ issueId: issue.id, requestId: "two", body: "reply", target }, user)
  const next = { ...key, messageId: reply.replies[0].id, requestId: "next" }
  await reopened.claimDelivery(next)
  reopened.finishDelivery({ ...next, state: "unknown", error: "Disconnected" })
  expect((await reopened.claimDelivery({ ...next, requestId: "blind" })).claimed).toBe(false)
  const proof = { issueId: issue.id, messageId: next.messageId, target, promptId: reply.replies[0].delivery!.promptId }
  expect(() => reopened.reconcileDelivery({ ...proof, target: source })).toThrow("destination")
  expect(() => reopened.reconcileDelivery({ ...proof, target: { ...target, sessionId: "ses_elsewhere" } })).toThrow("destination")
  expect(() => reopened.reconcileDelivery({ ...proof, promptId: "msg_other" })).toThrow("destination")
  expect(reopened.reconcileDelivery(proof).state).toBe("sent")
  expect(reopened.reconcileDelivery(proof).state).toBe("sent")
  expect((await reopened.claimDelivery({ ...next, requestId: "again" })).claimed).toBe(false)
  reopened.close()
})

test("refresh expires an abandoned attempt and a delayed failure cannot undo reconciliation", async () => {
  const dir = directory()
  const store = createStore(dir)
  const issue = store.create({ requestId: "new", body: "message", target }, user)
  const key = { issueId: issue.id, messageId: issue.root.id }
  const claim = { ...key, requestId: "attempt" }
  await store.claimDelivery(claim)
  const db = openDatabase(dir)
  db.run("UPDATE deliveries SET updatedAt = 0")
  db.close()
  expect(store.get({ issueId: issue.id }).root.delivery?.state).toBe("unknown")
  store.reconcileDelivery({ ...key, target, promptId: issue.root.delivery!.promptId })
  expect(store.finishDelivery({ ...claim, state: "failed" }).state).toBe("sent")
  store.close()
})
