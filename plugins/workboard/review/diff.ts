export interface DiffRow {
  text: string
  kind: "hunk" | "meta" | "context" | "add" | "delete"
  side?: "old" | "new"
  line?: number
  oldLine?: number
  newLine?: number
}

export const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

export function lines(diff: string): DiffRow[] {
  let old = 0, next = 0, left = 0, right = 0
  return diff.split(/\r?\n/).map((text): DiffRow => {
    const header = hunkHeader.exec(text)
    if (header) {
      old = Number(header[1])
      left = Number(header[2] ?? 1)
      next = Number(header[3])
      right = Number(header[4] ?? 1)
      return { kind: "hunk", text }
    }
    // headers can also occur verbatim inside a hunk; respect both counts
    if (text.startsWith("-") && left > 0) {
      left--
      return { kind: "delete", text, side: "old", line: old, oldLine: old++ }
    }
    if (text.startsWith("+") && right > 0) {
      right--
      return { kind: "add", text, side: "new", line: next, newLine: next++ }
    }
    if (text.startsWith(" ") && left > 0 && right > 0) {
      left--
      right--
      return { kind: "context", text, side: "new", line: next, oldLine: old++, newLine: next++ }
    }
    if (!text.startsWith("\\")) left = right = 0
    return { kind: "meta", text }
  })
}

export const rowText = (row: DiffRow) => row.side ? row.text.slice(1) : row.text
export const rowSide = (row: DiffRow) => row.side ?? "meta"
export const sourceKey = (row: DiffRow) => `${row.kind}:${row.oldLine ?? ""}:${row.newLine ?? ""}`
