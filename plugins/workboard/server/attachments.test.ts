import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAttachmentStore, maxAttachmentBytes } from "./attachments.ts"

const directory = () => mkdtempSync(join(tmpdir(), "workboard-attachments-"))
const bytes = Buffer.from([0, 10, 128, 255, 0, 1, 2])
const upload = {
  name: "sample 🌱.bin", mime: "application/octet-stream", requestId: "upload-1",
  size: bytes.length, base64: bytes.toString("base64"),
}

test("immutable binary uploads survive restart and retain private permissions", async () => {
  const root = directory()
  const meta = await createAttachmentStore(root).upload(upload)
  const store = createAttachmentStore(root)
  expect(meta).toMatchObject({ name: upload.name, mime: upload.mime, size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") })
  expect(meta).not.toHaveProperty("base64")
  expect(await store.stat({ id: meta.id })).toEqual(meta)
  expect(await store.read({ id: meta.id })).toEqual({ ...meta, base64: upload.base64 })
  expect(await store.upload(upload)).toEqual(meta)
  const dir = join(root, "attachments")
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(join(dir, meta.id)).mode & 0o777).toBe(0o600)
  await expect(store.upload({ ...upload, name: "changed" })).rejects.toMatchObject({ type: "request_conflict" })
  const changed = Buffer.from(bytes)
  changed[0] = 9
  await expect(store.upload({ ...upload, base64: changed.toString("base64") })).rejects.toMatchObject({ type: "request_conflict" })
  expect((await store.read(meta)).base64).toBe(upload.base64)
})

test("a race between independent uploaders publishes one complete record", async () => {
  const root = directory()
  const workers = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", `
    import { createAttachmentStore } from ${JSON.stringify(new URL("./attachments.ts", import.meta.url).pathname)}
    const store = createAttachmentStore(${JSON.stringify(root)})
    const meta = await store.upload(${JSON.stringify(upload)})
    console.log(meta.id)
  `], { stdout: "pipe", stderr: "inherit" }))
  const exits = await Promise.all(workers.map(worker => worker.exited))
  expect(exits).toEqual([0, 0, 0, 0])
  const ids = await Promise.all(workers.map(async worker => (await new Response(worker.stdout).text()).trim()))
  expect(new Set(ids).size).toBe(1)
  expect(readdirSync(join(root, "attachments"))).toEqual([ids[0]])
  expect((await createAttachmentStore(root).read({ id: ids[0] })).base64).toEqual(upload.base64)
})

test("rejects unsafe names, parameters, paths, noncanonical data and misreported lengths", async () => {
  const store = createAttachmentStore(directory())
  for (const name of ["", "..", "../test", "/etc/example", "x\\y", "a\0b", "x\r\ny", "x\u202ey", "é".repeat(128)]) {
    await expect(store.upload({ ...upload, name })).rejects.toMatchObject({ type: "invalid_input" })
  }
  for (const update of [{ mime: "text/plain;base64,abc" }, { size: -1 }, { size: 2.5 }, { size: bytes.length + 1 },
    { base64: "!".repeat(upload.base64.length) }, { size: 1, base64: "AB==" }, { size: maxAttachmentBytes + 1 }]) {
    await expect(store.upload({ ...upload, ...update })).rejects.toMatchObject({ type: "invalid_input" })
  }
  for (const id of ["../workboard.sqlite3", "file:///example", "/abs", "att_" + "0".repeat(64) + "/..", ""]) {
    await expect(store.read({ id })).rejects.toMatchObject({ type: "invalid_input" })
  }
})

test("refuses symlinks, oversized records and corrupted bytes", async () => {
  const root = directory()
  const store = createAttachmentStore(root)
  const meta = await store.upload(upload)
  const dir = join(root, "attachments")
  const path = join(dir, meta.id)
  const other = directory()
  symlinkSync(dir, join(other, "attachments"))
  await expect(createAttachmentStore(other).read(meta)).rejects.toThrow()
  const id = "att_" + "1".repeat(64)
  symlinkSync(path, join(dir, id))
  await expect(store.read({ id })).rejects.toMatchObject({ type: "not_found" })
  truncateSync(path, maxAttachmentBytes + 4096)
  await expect(store.read(meta)).rejects.toMatchObject({ type: "invalid_input" })
  writeFileSync(path, JSON.stringify(meta) + "\n" + "x".repeat(bytes.length))
  await expect(store.stat(meta)).rejects.toThrow("integrity")
  await expect(store.upload(upload)).rejects.toThrow("integrity")
})
