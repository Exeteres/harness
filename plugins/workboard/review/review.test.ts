import { expect, test } from "bun:test"
import {
  captureAnchor, contextView, fileTree, highlightDiff, languageFor, lines, locateAnchor,
  matchesFile, nextExpansion, rowText, type Target,
} from "./index.ts"

test("unified ranges distinguish headers, marker-like source and missing newlines", () => {
  const rows = lines("--- a/file\r\n+++ b/file\r\n@@ -7 +8 @@ label\r\n--- left\r\n\\ No newline at end of file\r\n+++ right\r\n--- another\r\n@@ -9,0 +11,2 @@\r\n+one\r\n+two")
  expect(rows.map(r => r.kind)).toEqual(["meta", "meta", "hunk", "delete", "meta", "add", "meta", "hunk", "add", "add"])
  expect(rows[3].oldLine).toBe(7)
  expect(rowText(rows[5])).toBe("++ right")
  expect(rows[9].newLine).toBe(12)
})

const base = "--- a/file\n+++ b/file\n@@ -2 +2 @@\n-b\n+B\n@@ -11 +11 @@\n-k\n+K"
const full = "--- a/file\n+++ b/file\n@@ -1,13 +1,13 @@ section\n a\n-b\n+B\n c\n d\n e\n f\n g\n h\n i\n j\n-k\n+K\n l\n m"

test("overlapping expansions merge once and retain the outside controls", () => {
  expect(contextView(base, full).hunks).toHaveLength(2)
  const settings = { "delete:11:": { above: 10, below: 1 } }
  const view = contextView(base, full, settings)
  expect(view.hunks).toEqual([{ header: 2, last: 16, aboveKey: "delete:2:", belowKey: "delete:11:",
    aboveCount: 1, belowCount: 1, above: false, below: true }])
  expect(view.diff).toBe(full.replaceAll(",13", ",12").slice(0, -3))
  expect(nextExpansion(view, settings, "delete:11:", "below")).toBe(31)
})

test("stale, extra and truncated changes never replace the original patch", () => {
  for (const patch of [full.replace("+B", "+X"), full.replace(" h", "-h\n+H"), full.slice(0, -3), ""]) {
    expect(contextView(base, patch)).toEqual({ diff: base, hunks: [], stale: true })
  }
})

test("zero-count cursors and attached newline markers survive projection", () => {
  const patch = "@@ -7,0 +8,1 @@\n+tail\n\\ No newline at end of file"
  expect(contextView(patch, patch).diff).toBe(patch)
  expect(contextView("@@ -7,1 +6,0 @@\n-end", "@@ -6,2 +6 @@\n prev\n-end", { "delete:7:": { above: 0 } }).diff)
    .toBe("@@ -7,1 +6,0 @@\n-end")
})

const target: Target = { providerId: "local", repositoryId: "example", worktreeId: "demo", mode: "working",
  path: "file.ts", baseRevision: "base", headRevision: null, snapshotId: "first" }
const later = { ...target, snapshotId: "later" }
const point = (row: number, offset = 0) => ({ row, offset })

test("backward UTF-16 selection spans both sides and blank lines without markers", () => {
  const rows = lines("@@ -9 +4,2 @@\n-x🌱\n+\n+blue")
  const anchor = captureAnchor(target, rows, point(3, 2), point(1, 1))!
  expect(anchor.excerpt).toBe("🌱\n\nbl")
  expect(locateAnchor(anchor, later, lines("@@ -22 +24,2 @@\n-x🌱\n+\n+blue")).positions).toEqual([
    { row: 1, start: 1, end: 3 }, { row: 2, start: 0, end: 0 }, { row: 3, start: 0, end: 2 },
  ])
  expect(captureAnchor(target, rows, point(1, 2), point(3, 2))).toBeNull()
  expect(captureAnchor(target, rows, point(0), point(3))).toBeNull()
  expect(captureAnchor(target, rows, point(3), point(3))).toBeNull()
})

test("reattach one coherent block, never isolated segments, reversed rows or ambiguous duplicates", () => {
  const added = (...values: string[]) => lines(`@@ -0,0 +1,${values.length} @@\n+${values.join("\n+")}`)
  const anchor = captureAnchor(target, added("one", "two"), point(1), point(2, 3))!
  expect(locateAnchor(anchor, later, added("two", "one", "two", "one")).positions.map(p => p.row)).toEqual([2, 3])
  for (const rows of [added("one", "gap", "two"), added("two", "one"), added("one", "two", "one", "two"),
    lines("@@ -0,0 +1 @@\n+one\n@@ -10,0 +12 @@\n+two")]) {
    expect(locateAnchor(anchor, later, rows)).toEqual({ stale: true, positions: [] })
  }
  const repeated = added("one", "two", "one", "two")
  expect(locateAnchor(anchor, target, repeated).positions.map(p => p.row)).toEqual([1, 2])
  const specific = captureAnchor(target, added("before", "one", "two", "after"), point(2), point(3, 3))!
  expect(locateAnchor(specific, later, added("one", "two", "before", "one", "two", "after")).positions[0].row).toBe(4)
})

test("follow a declared rename but never a copy or a different comparison scope", () => {
  const rows = lines("@@ -1 +1 @@\n-a\n+b")
  const anchor = captureAnchor(target, rows, point(1), point(1, 1))!
  const moved = { ...later, path: "moved.ts", oldPath: target.path, status: "renamed" as const }
  expect(locateAnchor(anchor, moved, rows).stale).toBe(false)
  expect(matchesFile(anchor, { ...moved, status: "copied" })).toBe(false)
  expect(locateAnchor(anchor, { ...moved, worktreeId: "other" }, rows).stale).toBe(true)
  expect(locateAnchor(anchor, { ...moved, mode: "staged" }, rows).stale).toBe(true)
  expect(locateAnchor({ ...anchor, segments: undefined, startColumn: undefined, endColumn: undefined }, later, rows).stale).toBe(false)
})

test("tree keeps full identities even for file-to-directory changes", () => {
  const paths = new Set(["file", "src/file", "src/file", "src", "src/sub/file"])
  const nodes = fileTree(paths, new Map())
  expect(Array.from({ length: nodes.count }, (_, i) => nodes.pathAt(i))).toEqual(["src/", "src/sub/", "src/sub/file", "src/file", "file", "src"])
  expect(nodes.depthAt(2)).toBe(3)
  const folded = fileTree(paths, new Map([["src/sub/file", { path: "src/sub/file", status: "conflicted" }]]), new Set(["src"]))
  expect(Array.from({ length: folded.count }, (_, i) => folded.pathAt(i))).toEqual(["src/", "file", "src"])
  expect(folded.colorAt(0)).toBe("status-danger")
})

test("syntax isolates versions, resets between hunks and never changes selected source", () => {
  const rows = lines("@@ -1,2 +1,2 @@\n-/*\n+const n = 1\n return n\n@@ -8 +8 @@\n-const a\n+const b")
  const tokens = highlightDiff(rows, "file.ts")
  expect(tokens[1][0].color).toBe("var(--syntax-comment)")
  expect(tokens[3][0].color).toBe("var(--syntax-keyword)")
  expect(tokens[5][0].color).toBe("var(--syntax-keyword)")
  for (const [index, group] of Object.entries(tokens)) expect(group.map(t => t.content).join("")).toBe(rowText(rows[Number(index)]))
  expect(highlightDiff(rows, "file.unknown")).toEqual({})
  expect(languageFor("tools/Dockerfile.dev")).toBe("dockerfile")
  expect(languageFor("lib/tool.MTS")).toBe("typescript")
})
