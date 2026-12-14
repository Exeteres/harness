import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, mkdir, open, unlink, type FileHandle } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { WorkboardError } from "./errors.ts"

export const maxAttachmentBytes = 5 * 1024 * 1024
const maxHeaderBytes = 1024
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = constants
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

export type Attachment = { id: string; name: string; mime: string; size: number; sha256: string }
export type AttachmentUpload = { requestId: string; name: string; mime: string; size: number; base64: string }

function invalid(message: string): never {
  throw new WorkboardError("invalid_input", message)
}

function validate({ name, mime, size }: Pick<Attachment, "name" | "mime" | "size">) {
  if (typeof name !== "string" || !name.trim() || name === "." || name === ".." ||
      Buffer.byteLength(name) > 255 || /[\\/:\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name)) {
    invalid("Expected a filename without a directory or control characters")
  }
  if (typeof mime !== "string" || mime.length > 127 || !/^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/i.test(mime)) {
    invalid("Expected an attachment MIME type without parameters")
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > maxAttachmentBytes) invalid("Invalid attachment size")
}

function decode(input: AttachmentUpload) {
  validate(input)
  const { base64, size, requestId } = input
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256) invalid("Invalid upload request ID")
  if (typeof base64 !== "string" || base64.length !== 4 * Math.ceil(size / 3)) invalid("Attachment size mismatch")
  const bytes = Buffer.from(base64, "base64")
  if (bytes.length !== size || bytes.toString("base64") !== base64) invalid("Expected canonical base64 matching attachment size")
  return bytes
}

// Store metadata and bytes together. Publishing one complete record with link()
// gives concurrent processes no partial reads and no last-writer-wins updates.
export function createAttachmentStore(pluginDataDir: string) {
  if (!isAbsolute(pluginDataDir)) invalid("Expected an absolute Rune plugin data directory")
  const directory = join(pluginDataDir, "attachments")

  async function access<T>(run: (root: string, dir: FileHandle) => Promise<T>) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const dir = await open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    try {
      if ((await dir.stat()).mode & 0o077) await dir.chmod(0o700)
      // Pin the open directory on Linux even if its pathname is replaced.
      const root = process.platform === "linux" ? `/proc/self/fd/${dir.fd}` : directory
      return await run(root, dir)
    } finally {
      await dir.close()
    }
  }

  async function load(root: string, id: string) {
    const file = await open(join(root, id), O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => {
      throw new WorkboardError("not_found", "Attachment unavailable")
    })
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > maxAttachmentBytes + maxHeaderBytes || (info.mode & 0o077)) invalid("Invalid attachment file")
      // Read at most the checked size plus one, including if the file grows.
      const record = Buffer.alloc(info.size + 1)
      let offset = 0
      while (offset < record.length) {
        const { bytesRead } = await file.read(record, offset, record.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const start = record.indexOf(10) + 1
      if (offset !== info.size || start < 2 || start > maxHeaderBytes) invalid("Damaged attachment record")
      let meta: Attachment
      try {
        meta = JSON.parse(record.toString("utf8", 0, start - 1))
      } catch {
        invalid("Damaged attachment metadata")
      }
      const bytes = record.subarray(start, offset)
      if (!meta || meta.id !== id || meta.size !== bytes.length || hash(bytes) !== meta.sha256) invalid("Attachment integrity check failed")
      validate(meta)
      const { name, mime, size, sha256 } = meta
      return { metadata: { id, name, mime, size, sha256 }, bytes }
    } finally {
      await file.close()
    }
  }

  async function upload(input: AttachmentUpload): Promise<Attachment> {
    const bytes = decode(input)
    const { requestId, name, mime, size } = input
    const id = `att_${hash(requestId)}`
    const metadata = { id, name, mime, size, sha256: hash(bytes) }
    const header = Buffer.from(JSON.stringify(metadata) + "\n")
    if (header.length > maxHeaderBytes) invalid("Attachment metadata too large")
    return access(async (root, dir) => {
      const temp = join(root, `.${randomUUID()}`)
      const file = await open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      try {
        await file.writeFile(Buffer.concat([header, bytes]))
        await file.sync()
        try {
          await link(temp, join(root, id))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
          const previous = await load(root, id)
          if (previous.metadata.name !== name || previous.metadata.mime !== mime || previous.metadata.sha256 !== metadata.sha256) {
            throw new WorkboardError("request_conflict", "Upload request ID already used for a different attachment")
          }
        }
        return metadata
      } finally {
        await file.close()
        await unlink(temp)
        await dir.sync()
      }
    })
  }

  function lookup({ id }: { id: string }) {
    if (typeof id !== "string" || !/^att_[a-f0-9]{64}$/.test(id)) invalid("Invalid attachment ID")
    return access(root => load(root, id))
  }

  return {
    upload,
    async stat(key: { id: string }) { return (await lookup(key)).metadata },
    async read(key: { id: string }) {
      const { metadata, bytes } = await lookup(key)
      return { ...metadata, base64: bytes.toString("base64") }
    },
  }
}
