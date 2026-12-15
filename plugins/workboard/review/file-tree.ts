import type { ChangedFile } from "../shared/provider.ts"

// Directory-first order puts all descendants of a directory together, even
// when a file with the same name was replaced by that directory.
function compare(a: string[], b: string[]) {
  for (let i = 0; ; i++) {
    const leaf = i === a.length - 1
    if (leaf !== (i === b.length - 1)) return leaf ? 1 : -1
    if (a[i] !== b[i]) return a[i].localeCompare(b[i]) || (a[i] < b[i] ? -1 : 1)
    if (leaf) return 0
  }
}

// Each leaf contributes a run of previously unseen ancestors and the file.
// Store offsets into one path instead of a string and object per prefix.
type Run = { start: number; path: string; shared: number; ends: number[]; warning: number; danger: number; base: number }

export function fileTree(paths: Iterable<string>, changes: ReadonlyMap<string, ChangedFile>, folded?: Set<string>,
  allocate?: (path: string, depth: number) => number) {
  const leaves = Array.from(paths, path => path.split("/"))
  leaves.sort(compare)
  const runs: Run[] = []
  const lengths = folded && new Set(Array.from(folded, path => path.length))
  let count = 0, previous: string[] = [], hidden = 0
  for (const parts of leaves) {
    const last = parts.length - 1
    let shared = 0
    while (shared < last && shared < previous.length - 1 && parts[shared] === previous[shared]) shared++
    const path = parts.join("/"), change = changes.get(path)
    previous = parts
    if (hidden && shared >= hidden) {
      // Folded descendants contribute status, but never rows.
      const parent = runs[runs.length - 1]
      if (change) parent.warning = hidden
      if (change?.status === "conflicted") parent.danger = hidden
      continue
    }
    hidden = 0
    const ends: number[] = []
    let end = 0
    for (let i = 0; i < last; i++) {
      end += parts[i].length + 1
      if (i < shared) continue
      ends.push(end)
      if (lengths?.has(end - 1) && folded?.has(path.slice(0, end - 1))) { hidden = i + 1; break }
    }
    if (!hidden) ends.push(path.length)
    const base = allocate ? allocate(path, last) + shared - count : 1
    runs.push({ start: count, path, shared, ends, base, warning: change ? last : 0, danger: change?.status === "conflicted" ? last : 0 })
    count += ends.length
  }
  // Carry status back only as far as the shared prefix of adjacent runs.
  for (let i = runs.length - 1; i > 0; i--) {
    const a = runs[i - 1], b = runs[i]
    a.warning = Math.max(a.warning, Math.min(b.shared, b.warning))
    a.danger = Math.max(a.danger, Math.min(b.shared, b.danger))
  }
  let cursor = 0
  function run(index: number) {
    const item = runs[cursor]
    if (index >= item.start && index < item.start + item.ends.length) return item
    if (index === item.start + item.ends.length) return runs[++cursor]
    let low = 0, high = runs.length
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (runs[mid].start <= index) low = mid
      else high = mid
    }
    cursor = low
    return runs[low]
  }
  function pathAt(index: number) {
    const item = run(index)
    return item.path.slice(0, item.ends[index - item.start])
  }
  function depthAt(index: number) {
    const item = run(index)
    return item.shared + index - item.start + 1
  }
  function colorAt(index: number) {
    const item = run(index), depth = depthAt(index)
    return depth <= item.danger ? "status-danger" : depth <= item.warning ? "status-warning" : undefined
  }
  function fileIndex(path: string) {
    const item = runs.find(row => row.path === path)
    return item && item.ends.at(-1) === path.length ? item.start + item.ends.length - 1 : -1
  }
  function range(index: number) {
    const item = run(index)
    const file = item.ends[item.ends.length - 1] === item.path.length
    return { start: item.start, end: item.start + item.ends.length - Number(file), base: item.base, path: item.path }
  }
  return { count, pathAt, depthAt, colorAt, fileIndex, range }
}
