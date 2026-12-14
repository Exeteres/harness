import type { DiffRow, Point } from "../review/index.ts"

// Rune selections count UTF-8 bytes including diff markers and newlines.
export function selectionPoint(rows: DiffRow[], first: number, last: number, byte: number): Point | null {
  for (let row = first; row <= last; row++) {
    let column = 0
    for (const char of rows[row].text) {
      if (byte === 0) break
      const code = char.codePointAt(0)!
      byte -= code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
      if (byte < 0) return null
      column += char.length
    }
    if (byte === 0) return { row, offset: Math.max(0, column - 1) }
    byte--
  }
  return null
}
