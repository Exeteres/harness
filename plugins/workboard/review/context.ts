import { hunkHeader, lines, sourceKey, type DiffRow } from "./diff.ts"

type Side = "above" | "below"
export type Expansions = Record<string, Partial<Record<Side, number>>>
export interface ContextHunk {
  header: number
  last: number
  aboveKey: string
  belowKey: string
  aboveCount: number
  belowCount: number
  above: boolean
  below: boolean
}
export interface ContextView {
  diff: string
  hunks: ContextHunk[]
  stale?: boolean
}

interface Source extends DiffRow {
  oldBefore: number
  newBefore: number
  marker?: string
}
interface Chunk { rows: Source[]; label: string }

function parse(diff: string) {
  const chunks: Chunk[] = [], preamble: string[] = []
  let chunk: Chunk | undefined, old = 0, next = 0, valid = true
  let oldEnd = 0, newEnd = 0
  for (const row of lines(diff)) {
    if (row.kind === "hunk") {
      const [, a, b = "1", c, d = "1", label] = hunkHeader.exec(row.text)!
      if (old !== oldEnd || next !== newEnd) valid = false
      // a zero-length range names the line *before* the cursor
      old = Number(a) + Number(b === "0")
      next = Number(c) + Number(d === "0")
      oldEnd = old + Number(b)
      newEnd = next + Number(d)
      chunk = { rows: [], label }
      chunks.push(chunk)
    } else if (!chunk) preamble.push(row.text)
    else if (row.side) {
      chunk.rows.push({ ...row, oldBefore: old, newBefore: next })
      if (row.kind !== "add") old++
      if (row.kind !== "delete") next++
    } else if (row.text.startsWith("\\") && chunk.rows.length) chunk.rows.at(-1)!.marker = row.text
    else if (row.text) valid = false
  }
  return { chunks, preamble, valid: valid && old === oldEnd && next === newEnd }
}

interface Window {
  chunk: Chunk
  label?: string
  start: number
  end: number
  first: number
  last: number
  belowKey: string
}

const changed = (row: DiffRow) => row.kind === "add" || row.kind === "delete"
const count = (value = 3) => Number.isSafeInteger(value) && value >= 0 ? value : 3

// project one file's wider diff onto independently expanded original hunks
export function contextView(base: string, expanded: string, settings: Expansions = {}): ContextView {
  const initial = parse(base), full = parse(expanded)
  const stale = { diff: base, hunks: [], stale: true }
  if (!initial.chunks.length) return { diff: base, hunks: [] }
  if (!initial.valid || !full.valid) return stale
  const changes = full.chunks.flatMap(chunk => chunk.rows.flatMap((row, i) => changed(row) ? [{ chunk, i, row }] : []))
  const groups: Window[] = []
  let cursor = 0
  for (const chunk of initial.chunks) {
    const first = changes[cursor]
    if (!first) return stale
    const offset = first.i - chunk.rows.findIndex(changed)
    for (const [i, row] of chunk.rows.entries()) {
      const match = first.chunk.rows[offset + i]
      if (!match || match.text !== row.text || match.marker !== row.marker ||
          match.oldBefore !== row.oldBefore || match.newBefore !== row.newBefore) return stale
      if (changed(row) && changes[cursor++]?.row !== match) return stale
    }
    const last = changes[cursor - 1]
    if (!last || first.chunk !== last.chunk || first.i > last.i) return stale
    const belowKey = sourceKey(first.row)
    const setting = settings[belowKey]
    const start = Math.max(0, first.i - count(setting?.above))
    const end = Math.min(first.chunk.rows.length - 1, last.i + count(setting?.below))
    // a later expansion can reach back across several previously separate groups
    const group: Window = { chunk: first.chunk, start, end, first: first.i, last: last.i, belowKey,
      label: start === offset ? chunk.label : undefined }
    while (groups.length) {
      const previous = groups.at(-1)!
      if (previous.chunk !== group.chunk || previous.end + 1 < group.start) break
      if (previous.start <= group.start) {
        group.start = previous.start
        group.label = previous.label
      }
      group.end = Math.max(previous.end, group.end)
      group.first = previous.first
      groups.pop()
    }
    groups.push(group)
  }
  if (cursor !== changes.length) return stale

  return render(initial.preamble, groups)
}

// A four-line probe can join changes that have separate three-line hunks.
export function initialPatch(probe: string, defaultGitLabels = true) {
  const { chunks, preamble, valid } = parse(probe)
  if (!valid || !chunks.length) return probe
  const groups: Window[] = []
  for (const chunk of chunks) {
    for (const [i, row] of chunk.rows.entries()) {
      if (!changed(row)) continue
      const start = Math.max(0, i - 3), end = Math.min(chunk.rows.length - 1, i + 3)
      const previous = groups.at(-1)
      if (previous?.chunk === chunk && start <= previous.end + 1) {
        previous.last = i
        previous.end = end
      } else groups.push({ chunk, start, end, first: i, last: i, belowKey: sourceKey(row) })
    }
  }
  if (defaultGitLabels) {
    // Git's default function finder searches old-side lines before the hunk.
    // Scan each source chunk once, including deletions but never additions.
    let source: Chunk | undefined, cursor = 0, label = ""
    for (const group of groups) {
      if (source !== group.chunk) {
        source = group.chunk
        cursor = 0
        label = source.label
      }
      while (cursor < group.start) {
        const row = source.rows[cursor++]
        if (row.kind === "add" || !/^[ -][a-zA-Z_$]/.test(row.text)) continue
        label = " " + row.text.slice(1).trimEnd()
      }
      // Git caps the function text at 80 bytes, not 80 UTF-16 code units.
      group.label = label && " " + new TextDecoder().decode(new TextEncoder().encode(label.slice(1, 81)).subarray(0, 80))
    }
  }
  return render(preamble, groups).diff + (probe.endsWith("\n") ? "\n" : "")
}

function render(output: string[], groups: Window[]) {
  const hunks: ContextHunk[] = []
  for (const { chunk, start, end, first, last, belowKey, label } of groups) {
    const body = chunk.rows.slice(start, end + 1)
    const oldCount = body.filter(row => row.kind !== "add").length
    const newCount = body.filter(row => row.kind !== "delete").length
    const oldStart = body[0].oldBefore - Number(!oldCount)
    const newStart = body[0].newBefore - Number(!newCount)
    const header = output.length
    // A provider or custom diff driver may use its own section grammar. Its
    // original label is authoritative only at the original hunk boundary.
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${label ?? (start === 0 ? chunk.label : "")}`)
    for (const row of body) {
      output.push(row.text)
      if (row.marker) output.push(row.marker)
    }
    hunks.push({
      header, last: output.length - 1,
      aboveKey: sourceKey(chunk.rows[first]), belowKey,
      aboveCount: first - start, belowCount: end - last,
      above: Math.max(body[0].oldBefore, body[0].newBefore) > 1,
      below: end + 1 < chunk.rows.length,
    })
  }
  return { diff: output.join("\n"), hunks }
}

export function nextExpansion(view: ContextView, settings: Expansions, key: string, side: Side, step = 30) {
  const group = view.hunks.find(hunk => hunk[`${side}Key`] === key)
  return Math.max(settings[key]?.[side] ?? 3, group?.[`${side}Count`] ?? 3) + step
}
