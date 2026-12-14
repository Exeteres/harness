import type { Anchor } from "../shared/types.ts"
import { captureAnchor, locateAnchor as locateSource, matchesFile, rowText, type DiffRow, type Position, type Target } from "../review/index.ts"

export const visible = (line: DiffRow) => line.kind !== "meta" || !/^(diff --git |index |--- |\+\+\+ |$)/.test(line.text)

function boundary(text: string, offset: number) {
  return Number.isInteger(offset) && offset >= 0 && offset <= text.length &&
    !(offset && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset]))
}

export function selectionAnchor(target: Target, rows: DiffRow[], segments: Position[]): Anchor | null {
  if (segments.length > 500) throw new RangeError("Select up to 500 lines")
  const first = segments[0], last = segments.at(-1)
  if (!first || !last || first.row > last.row) return null
  if (segments.every(p => rows[p.row]?.side)) {
    const anchor = captureAnchor(target, rows, { row: first.row, offset: first.start }, { row: last.row, offset: last.end })
    if (!anchor || anchor.segments?.length !== segments.length || !segments.every((p, i) =>
      p.row === first.row + i && p.start === anchor.segments![i].startColumn && p.end === anchor.segments![i].endColumn)) return null
    return anchor
  }
  const shown = rows.flatMap((r, i) => visible(r) ? [i] : [])
  const offset = shown.indexOf(first.row)
  if (offset < 0) return null
  const parts = []
  for (const [i, p] of segments.entries()) {
    if (p.row !== shown[offset + i]) return null
    const line = rows[p.row], text = rowText(line)
    if (!boundary(text, p.start) || !boundary(text, p.end) || p.start > p.end || (i && p.start) ||
      (i < segments.length - 1 && p.end !== text.length)) return null
    parts.push({ side: line.side ?? "meta" as const, line: line.line ?? offset + i + 1, startColumn: p.start, endColumn: p.end, text })
  }
  const excerpt = parts.map(p => p.text.slice(p.startColumn, p.endColumn)).join("\n")
  if (!excerpt) return null
  if (excerpt.length > 16000) throw new RangeError("Select up to 16,000 characters")
  const { repositoryId, worktreeId, providerId, mode, baseRevision, headRevision, snapshotId, path, oldPath } = target
  return { repositoryId, worktreeId, providerId, mode, baseRevision, headRevision, snapshotId, path, oldPath,
    side: parts[0].side, startLine: parts[0].line, endLine: parts.at(-1)!.line, startColumn: first.start, endColumn: last.end,
    excerpt, segments: parts, before: offset ? rowText(rows[shown[offset - 1]]) : undefined,
    after: shown[offset + parts.length] === undefined ? undefined : rowText(rows[shown[offset + parts.length]]) }
}

export function locateAnchor(anchor: Anchor, target: Target, rows: DiffRow[]) {
  if (!anchor.segments?.some(s => s.side === "meta")) return locateSource(anchor, target, rows)
  const detached = { stale: true, positions: [] }
  if (anchor.worktreeId !== target.worktreeId || anchor.repositoryId !== target.repositoryId || anchor.providerId !== target.providerId ||
    anchor.mode !== target.mode || !matchesFile(anchor, target)) return detached
  const shown = rows.flatMap((r, i) => visible(r) ? [i] : [])
  const parts = anchor.segments
  let match: Position[] | undefined
  for (let i = 0; i <= shown.length - parts.length; i++) {
    if (anchor.before !== undefined && (!i || rowText(rows[shown[i - 1]]) !== anchor.before)) continue
    const after = shown[i + parts.length]
    if (anchor.after !== undefined && (after === undefined || rowText(rows[after]) !== anchor.after)) continue
    if (!parts.every((s, j) => {
      const line = rows[shown[i + j]]
      // Metadata ordinals shift when an earlier hunk expands. Only source
      // coordinates are stable within the same snapshot.
      return (line.side ?? "meta") === s.side && rowText(line) === s.text &&
        (s.side === "meta" || target.snapshotId !== anchor.snapshotId || s.line === line.line)
    })) continue
    if (match) return detached
    match = parts.map((s, j) => ({ row: shown[i + j], start: s.startColumn, end: s.endColumn }))
  }
  return match ? { stale: false, positions: match } : detached
}
