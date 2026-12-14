import type { ChangedFile, Comparison, ComparisonInput } from "../shared/provider.ts"
import type { Anchor, AnchorSegment } from "../shared/types.ts"
import { rowText, type DiffRow } from "./diff.ts"

export type Target = ComparisonInput & Omit<Comparison, "comparisonId"> & {
  providerId: string
  path: string
  oldPath?: string
  status?: ChangedFile["status"]
}
export type Point = { row: number; offset: number }
export type Position = { row: number; start: number; end: number }
export type Located = { stale: boolean; positions: Position[] }

function numberOn(row: DiffRow, side: Anchor["side"]) {
  return side === "old" ? row.oldLine : row.newLine
}

function validColumn(text: string, offset: number) {
  return Number.isInteger(offset) && offset >= 0 && offset <= text.length &&
    !(offset && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]))
}

const neighbor = (row?: DiffRow) => row?.side ? rowText(row) : undefined

// offsets are UTF-16 boundaries within the displayed source, excluding diff markers
export function captureAnchor(target: Target, rows: readonly DiffRow[], a: Point, b: Point): Anchor | null {
  const [start, end] = a.row < b.row || (a.row === b.row && a.offset <= b.offset) ? [a, b] : [b, a]
  if (!Number.isInteger(start.row) || !Number.isInteger(end.row) || !rows[start.row]?.side || !rows[end.row]?.side) return null
  if (!validColumn(rowText(rows[start.row]), start.offset) || !validColumn(rowText(rows[end.row]), end.offset)) return null
  if (end.row - start.row >= 500) throw new RangeError("Select up to 500 lines")
  const selection = rows.slice(start.row, end.row + 1)
  const segments: AnchorSegment[] = []
  for (const [i, row] of selection.entries()) {
    if (!row.side || !row.line) return null
    const text = rowText(row)
    segments.push({ side: row.side, line: row.line, text,
      startColumn: i ? 0 : start.offset, endColumn: i === selection.length - 1 ? end.offset : text.length })
  }
  const excerpt = segments.map(s => s.text.slice(s.startColumn, s.endColumn)).join("\n")
  if (!excerpt) return null
  if (excerpt.length > 16000) throw new RangeError("Select up to 16,000 characters")
  const { repositoryId, worktreeId, providerId, mode, baseRevision, headRevision, snapshotId, path, oldPath } = target
  return {
    repositoryId, worktreeId, providerId, mode, baseRevision, headRevision, snapshotId, path, oldPath,
    side: segments[0].side, startLine: segments[0].line, endLine: segments.at(-1)!.line, excerpt, segments,
    startColumn: start.offset, endColumn: end.offset,
    before: neighbor(rows[start.row - 1]), after: neighbor(rows[end.row + 1]),
  }
}

export function matchesFile(anchor: Pick<Anchor, "path">, file: Pick<Target, "path" | "oldPath" | "status">) {
  return anchor.path === file.path || (file.status === "renamed" && anchor.path === file.oldPath)
}

export function locateAnchor(anchor: Anchor, target: Target, rows: readonly DiffRow[]): Located {
  const detached = { stale: true, positions: [] }
  if (anchor.worktreeId !== target.worktreeId || anchor.repositoryId !== target.repositoryId ||
      anchor.providerId !== target.providerId || anchor.mode !== target.mode || !matchesFile(anchor, target)) return detached
  const { side, startLine, endLine, startColumn, endColumn } = anchor
  const parts = anchor.excerpt.split("\n")
  if (!anchor.excerpt || parts.length !== (anchor.segments?.length ?? endLine - startLine + 1) || parts.length > 500 ||
      (startColumn === undefined) !== (endColumn === undefined)) return detached
  const exact = anchor.snapshotId === target.snapshotId
  let candidate: Position[] | undefined
  // segments describe contiguous displayed rows; older line ranges describe one side
  const indices: number[] = []
  for (const [index, row] of rows.entries()) {
    if (!row.side) indices.length = 0
    if (!row.side || (!anchor.segments && numberOn(row, side) === undefined)) continue
    indices.push(index)
    const offset = indices.length - parts.length
    if (offset < 0) continue
    const first = indices[offset]
    const positions: Position[] = []
    for (const [i, part] of parts.entries()) {
      const at = indices[offset + i], text = rowText(rows[at])
      const segment = anchor.segments?.[i]
      if (segment && (rows[at].side !== segment.side || text !== segment.text)) break
      if (exact && numberOn(rows[at], segment?.side ?? side) !== (segment?.line ?? startLine + i)) break
      const start = segment?.startColumn ?? (i === 0 ? startColumn ?? 0 : 0)
      const end = segment?.endColumn ?? (i === parts.length - 1 ? endColumn ?? text.length : text.length)
      if (!validColumn(text, start) || !validColumn(text, end) ||
          start > end || text.slice(start, end) !== part) break
      positions.push({ row: at, start, end })
    }
    if (positions.length !== parts.length) continue
    // Exact source coordinates survive changes to the displayed context window.
    // Across snapshots even a unique line can be unrelated to the original.
    if (!exact && ((anchor.before !== undefined && anchor.before !== neighbor(rows[first - 1])) ||
        (anchor.after !== undefined && anchor.after !== neighbor(rows[index + 1])))) continue
    if (candidate) return detached
    candidate = positions
  }
  return candidate ? { stale: false, positions: candidate } : detached
}

export function anchorLabel(anchor: Anchor) {
  const start = anchor.startColumn === undefined ? "" : `:${anchor.startColumn + 1}`
  const end = anchor.endColumn === undefined ? "" : `:${anchor.endColumn}`
  const side = anchor.segments?.at(-1)?.side ?? anchor.side
  return `${anchor.side} ${anchor.startLine}${start}–${side} ${anchor.endLine}${end}`
}
