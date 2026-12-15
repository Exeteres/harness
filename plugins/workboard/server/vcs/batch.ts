import type { BatchMethods, ChangedFile, Comparison, ComparisonInput, ProviderMethods } from "../../shared/provider.ts"
import type { BatchProvider } from "./external.ts"
import type { Registry } from "./index.ts"
import { reviewPath } from "./paths.ts"
import { ProviderError } from "./process.ts"

type Save = (file: ChangedFile, diff: ProviderMethods["comparison.diff"][1], expand?: boolean) => void
export type Progress = (done?: number, total?: number) => void
export type Listing = { comparison: Comparison; files: ChangedFile[]; error?: string }
const invalid = () => new ProviderError("INVALID_RESPONSE", "Invalid comparison batch")

export async function loadBatch(provider: BatchProvider, input: ComparisonInput, signal: AbortSignal,
  register: (comparison: Comparison) => void, save: Save, progress?: Progress): Promise<Listing> {
  const files: ChangedFile[] = []
  const seen = new Set<string>(), cursors = new Set<string>()
  let comparison: Comparison | undefined, cursor: string | null = null
  let total: number | undefined
  do {
    signal.throwIfAborted()
    const page: BatchMethods["comparison.load"][1] = await provider("comparison.load", { ...input, context: 4, ...(cursor && { cursor }) }, signal)
    signal.throwIfAborted()
    if (page.comparison.mode !== input.mode) throw invalid()
    if (!comparison) {
      comparison = page.comparison
      total = page.totalFiles
      register(comparison)
    } else if (comparison.comparisonId !== page.comparison.comparisonId || comparison.snapshotId !== page.comparison.snapshotId ||
      comparison.headRevision !== page.comparison.headRevision || comparison.baseRevision !== page.comparison.baseRevision) {
      throw new ProviderError("COMPARISON_STALE", "Comparison changed during pagination", true)
    }
    for (const [i, file] of page.files.entries()) {
      const { path, patch, binary, truncated } = page.diffs[i]
      if (path !== file.path || seen.has(path) || binary !== file.binary) throw invalid()
      seen.add(path)
      if (!reviewPath(path) || (file.oldPath && !reviewPath(file.oldPath))) continue
      files.push(file)
      save(file, { format: "unified", patch, binary, truncated })
    }
    cursor = page.nextCursor
    if (total !== page.totalFiles || (total !== undefined && (cursor ? seen.size >= total : seen.size !== total))) throw invalid()
    if (total !== undefined || !cursor) progress?.(files.length, files.length + (total ?? seen.size) - seen.size)
    if (cursor) {
      if (cursors.has(cursor) || !page.files.length || cursors.size >= 10000) throw invalid()
      cursors.add(cursor)
    }
  } while (cursor)
  return { comparison, files }
}

export async function updateBatch(provider: BatchProvider, input: ComparisonInput, signal: AbortSignal,
  prior: Listing, comparisonId: string, paths: ReadonlySet<string>, register: (comparison: Comparison) => void,
  save: Save, retain: (file: ChangedFile, confirmed: boolean) => boolean, progress?: Progress): Promise<Listing | undefined> {
  const { snapshotId } = prior.comparison
  const page = await provider("comparison.update", { ...input, comparisonId, snapshotId, paths: [...paths], context: 4 }, signal)
  signal.throwIfAborted()
  const { comparison, removedPaths, diffs } = page
  if (page.previousSnapshotId !== snapshotId || comparison.mode !== input.mode)
    throw new ProviderError("COMPARISON_STALE", "Delta based on another snapshot")
  if (comparison.snapshotId === snapshotId) {
    if (removedPaths.length || diffs.length || comparison.baseRevision !== prior.comparison.baseRevision ||
      comparison.headRevision !== prior.comparison.headRevision) throw invalid()
    register(comparison)
    return
  }
  register(comparison)
  progress?.(0, page.files.length)
  const files = new Map(prior.files.map(file => [file.path, file]))
  const changed = new Set<string>()
  for (const path of removedPaths) {
    if (!reviewPath(path) || !files.delete(path)) throw invalid()
    changed.add(path)
  }
  for (const [i, file] of page.files.entries()) {
    const diff = diffs[i]
    if (diff.path !== file.path || changed.has(file.path) || !reviewPath(file.path) ||
      (file.oldPath && !reviewPath(file.oldPath))) throw invalid()
    changed.add(file.path)
    files.set(file.path, file)
    save(file, diff)
    progress?.(i + 1, page.files.length)
  }
  for (const file of files.values()) if (!changed.has(file.path) && !retain(file, true)) throw invalid()
  return { comparison, files: [...files.values()] }
}

export async function loadFiles(provider: Registry, comparison: Comparison, signal: AbortSignal, expand: boolean, save: Save,
  progress?: Progress): Promise<Listing> {
  const { comparisonId } = comparison
  const result = await provider("comparison.files", { comparisonId }, signal)
  const files = result.files.filter(f => reviewPath(f.path) && (!f.oldPath || reviewPath(f.oldPath)))
  signal.throwIfAborted()
  let done = 0
  let failure: unknown
  progress?.(done, files.length)
  for (const file of files) {
    signal.throwIfAborted()
    try {
      const diff = await provider("comparison.diff", { comparisonId, path: file.path, context: expand ? 4 : 3 }, signal)
      signal.throwIfAborted()
      save(file, diff, expand)
      progress?.(++done, files.length)
    } catch (reason) {
      signal.throwIfAborted()
      if (reason instanceof ProviderError && reason.code === "COMPARISON_STALE") throw reason
      failure ??= reason
    }
  }
  if (failure) throw failure
  return { comparison, files }
}
