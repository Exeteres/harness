import type { Attachment } from "../shared/types.ts"
import type { connect } from "./client.ts"

export type DraftFile = Omit<UiThreadAttachment, "dataUrl"> & {
  requestId: string; uploaded?: string; sha256?: string; dataUrl?: string
}

function payload(file: DraftFile) {
  const prefix = `data:${file.mime};base64,`
  if (!file.dataUrl?.startsWith(prefix)) throw new Error(`Invalid attachment: ${file.name}`)
  const base64 = file.dataUrl.slice(prefix.length)
  const size = base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0)
  if (size > 5 * 1024 * 1024) throw new Error(`${file.name} exceeds 5 MiB. Remove it before sending.`)
  return { requestId: file.requestId, name: file.name, mime: file.mime, size, base64 }
}

export function attachments(ctx: WindowContext, client: ReturnType<typeof connect>, redraw: () => void) {
  const cache = new Map<string, UiThreadAttachment>()
  const loading = new Set<string>()
  const failures = new Map<string, string>()
  const system = ctx.GetService("System")
  let encodedSize = 0

  function cached(id: string) {
    const item = cache.get(id)
    if (item) { cache.delete(id); cache.set(id, item) }
    return item
  }

  function remember(item: UiThreadAttachment) {
    encodedSize -= cache.get(item.id)?.dataUrl.length || 0
    cache.delete(item.id)
    cache.set(item.id, item)
    encodedSize += item.dataUrl.length
    // Keep room for a full ten-file draft. Evicted messages reload on demand,
    // rather than cycling through all attachments on every thread redraw.
    while (cache.size > 64 || encodedSize > 72 * 1024 * 1024) {
      const oldest = cache.values().next().value!
      encodedSize -= oldest.dataUrl.length
      cache.delete(oldest.id)
      failures.set(oldest.id, "Preview unloaded")
    }
  }

  function update(previous: DraftFile[] = [], items: UiThreadAttachment[], rendered: UiThreadAttachment[] = []) {
    return items.map(({ id, name, mime, dataUrl }) => previous.find(f => f.id === id && f.name === name && f.mime === mime &&
      (f.dataUrl ?? rendered.find(p => p.id === id)?.dataUrl ?? (f.uploaded && cached(f.uploaded)?.dataUrl)) === dataUrl)
      || { id, name, mime, dataUrl, requestId: system.RandomId() })
  }

  async function upload(files: DraftFile[], persist: (files: DraftFile[]) => void, previews = restore(files)) {
    if (files.length > 10) throw new Error("Attach up to 10 files per message.")
    if (new Set(files.map(f => f.uploaded || f.requestId)).size !== files.length || new Set(files.map(f => f.id)).size !== files.length)
      throw new Error("Remove duplicate attachments before sending.")
    let total = 0
    for (const [i, file] of files.entries()) {
      const preview = previews[i]
      if (!preview || preview.id !== file.id) throw new Error(`Reload or remove ${file.name} before sending.`)
      total += payload(preview).size
    }
    if (total > 16 * 1024 * 1024) throw new Error("Attachments exceed 16 MiB. Remove files before sending.")
    const ids: string[] = []
    const saved = [...files]
    for (const [i, file] of files.entries()) {
      if (file.uploaded) { ids.push(file.uploaded); continue }
      const { id, sha256 } = await client.call("uploadAttachment", payload(file))
      remember({ id, name: file.name, mime: file.mime, dataUrl: file.dataUrl! })
      saved[i] = { id: file.id, name: file.name, mime: file.mime, requestId: file.requestId, uploaded: id, sha256 }
      persist([...saved])
      ids.push(id)
    }
    return ids
  }

  function load(file: Pick<Attachment, "id"> & { sha256?: string }) {
    if (loading.has(file.id) || !client.feed.ready) return
    loading.add(file.id)
    failures.delete(file.id)
    task.defer(async () => {
      try {
        const { id, name, mime, base64, sha256 } = await client.call("readAttachment", { id: file.id })
        if (id !== file.id || (file.sha256 && sha256 !== file.sha256) || typeof base64 !== "string") throw new Error("Attachment mismatch")
        remember({ id, name, mime, dataUrl: `data:${mime};base64,${base64}` })
      } catch (reason) { failures.set(file.id, String(reason)) }
      finally { loading.delete(file.id); redraw() }
    })
  }

  function display(files: Attachment[]) {
    return files.flatMap(file => {
      const item = cached(file.id)
      if (item) return [item]
      if (!failures.has(file.id)) load(file)
      return []
    })
  }
  function restore(files: DraftFile[]) {
    return files.flatMap(file => {
      const dataUrl = file.dataUrl ?? (file.uploaded && cached(file.uploaded)?.dataUrl)
      if (dataUrl) return [{ ...file, dataUrl }]
      if (file.uploaded && !failures.has(file.uploaded)) load({ id: file.uploaded, sha256: file.sha256 })
      return []
    })
  }
  return { update, upload, display, restore, failures, load }
}
