import type { BatchMethods, ChangedFile, Comparison, ComparisonInput, ProviderMethods } from "../../shared/provider.ts"
import { initialPatch } from "../../review/context.ts"
import type { BatchProvider } from "./external.ts"
import type { Registry } from "./index.ts"
import { reviewPath } from "./paths.ts"
import { ProviderError } from "./process.ts"

type Save = (path: string, context: number, diff: ProviderMethods["comparison.diff"][1]) => void
export type Listing = { comparison: Comparison; files: ChangedFile[]; error?: string }
const invalid = () => new ProviderError("INVALID_RESPONSE", "Invalid comparison batch")

export async function loadBatch(provider: BatchProvider, input: ComparisonInput, signal: AbortSignal,
  register: (comparison: Comparison) => void, save: Save): Promise<Listing> {
  const files: ChangedFile[] = []
  const seen = new Set<string>(), cursors = new Set<string>()
  let comparison: Comparison | undefined, cursor: string | null = null
  do {
    signal.throwIfAborted()
    const page: BatchMethods["comparison.load"][1] = await provider("comparison.load", { ...input, context: 4, ...(cursor && { cursor }) }, signal)
    signal.throwIfAborted()
    if (page.comparison.mode !== input.mode) throw invalid()
    if (!comparison) {
      comparison = page.comparison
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
      save(path, 4, { format: "unified", patch, binary, truncated })
      save(path, 3, { format: "unified", patch: binary || truncated ? patch : initialPatch(patch), binary, truncated })
    }
    cursor = page.nextCursor
    if (cursor) {
      if (cursors.has(cursor) || !page.files.length || cursors.size >= 10000) throw invalid()
      cursors.add(cursor)
    }
  } while (cursor)
  return { comparison, files }
}

export async function loadLegacy(provider: Registry, comparison: Comparison, signal: AbortSignal, expand: boolean, save: Save): Promise<Listing> {
  const { comparisonId } = comparison
  const result = await provider("comparison.files", { comparisonId }, signal)
  const files = result.files.filter(f => reviewPath(f.path) && (!f.oldPath || reviewPath(f.oldPath)))
  let error: string | undefined
  for (const { path } of files) {
    signal.throwIfAborted()
    try {
      const initial = await provider("comparison.diff", { comparisonId, path, context: 3 }, signal)
      save(path, 3, initial)
      if (expand && !initial.binary && !initial.truncated)
        save(path, 4, await provider("comparison.diff", { comparisonId, path, context: 4 }, signal))
    } catch (reason) {
      signal.throwIfAborted()
      if (reason instanceof ProviderError && reason.code === "COMPARISON_STALE") throw reason
      error ??= `${path}: ${reason}`
    }
  }
  return { comparison, files, ...(error && { error }) }
}
