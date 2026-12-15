import { afterEach, expect, mock, test } from "bun:test"
import type { reviewPanel } from "./review.ts"
import type { Anchor } from "../shared/types.ts"
import type { Output } from "../shared/rpc.ts"

const previous = Reflect.get(globalThis, "task")
afterEach(() => { Object.assign(globalThis, { task: previous }) })

type Node = { type: string; props: any; children: Node[] }
function walk(node: Node): Node[] {
  if (!node) return []
  const { type, props, children } = node
  if (type === "virtualList") return Array.from({ length: props.count }, (_, i) => props.renderRow(i))
  return Array.isArray(children) ? [node, ...children.flatMap(walk)] : [node]
}

async function fixture() {
  const ui = Object.fromEntries(["row", "col", "frame", "button", "text", "field", "virtualList", "icon", "iconButton",
    "divider", "spacer", "rich", "box", "selectableDiff", "threadComposer"].map(type => [type, (props: any, children?: Node[]) => ({ type, props, children })]))
  mock.module("@opencode/ui", () => ui)
  const jobs: Function[] = []
  Object.assign(globalThis, { task: { defer: (fn: Function) => jobs.push(fn) } })
  async function flush() { while (jobs.length) await jobs.shift()!() }
  const preferences = { Get: () => ({ expandedRoots: ["w"] }) }
  const ctx = { GetService: () => ({ Value: () => preferences }), AddDialog() {}, CreateSignal: () => ({}),
    CreateEditor: () => ({ Text: () => "", Changed: { Connect() {} } }) }
  let emit!: (mode: string, page: Output<"track">) => void
  const client = { feed: { ready: true, tracking: true, issues: [] }, track() {},
    reviewChanged: { Connect(fn: typeof emit) { emit = fn } }, call: async () => ({ patch: "@@ -1 +1 @@\n-old\n+new" }) }
  const focus = mock(() => {})
  const controls = { close() {}, focus, note: ui.text, sessions: { observe() {} }, thread: ui.text,
    button: (text: string, onPress: Function) => ui.button({ text, onPress }),
    composer: (key: string, anchor: Anchor, dismiss: Function) => ui.threadComposer({ key, anchor, dismiss }) }
  const create: typeof reviewPanel = require("./review.ts").reviewPanel
  const panel = create(...[ctx, client, preferences, () => {}, controls] as unknown as Parameters<typeof reviewPanel>)
  panel.start()
  emit("all", { reset: true, next: "1", more: false, complete: false, errors: [], progress: { stage: "indexing", done: 1, total: 2 },
    rows: [{ tree: { worktreeId: "w", repositoryId: "r", root: "/repo", provider: { id: "p", name: "Custom", modes: ["all"] } },
      comparison: { mode: "all", comparisonId: "c", snapshotId: "s", baseRevision: null, headRevision: null },
      files: [{ path: "test.ts", status: "modified" }] }] })
  function render(width = 1400, height = 800, id = "") {
    const nodes = walk(panel.render(id, width, height) as unknown as Node)
    const find = (key: string) => nodes.find(n => n.type === key || n.props?.key === key)!
    return { nodes, find, diff: find("selectableDiff")?.props, composer: find("threadComposer")?.props }
  }
  render().find(JSON.stringify(["w", "file", "test.ts"])).props.onPress()
  await flush()
  return { render, panel, flush, focus }
}

test("the selection dock stays below the diff and above progress across wide and stacked layouts", async () => {
  const { render } = await fixture()
  const { diff } = render()
  diff.onSelect({ selectionSource: "keyboard", segments: [{ row: 2, start: 0, end: 3 }] })
  const { composer } = render()
  for (const [width, height] of [[1600, 900], [421, 480], [320, 420], [900, 600]]) {
    const view = render(width, height)
    const inspector = view.find("review-inspector")
    const dock = inspector.children.at(-1)!
    expect(inspector.children.at(-2)?.type).toBe("selectableDiff")
    expect(dock.props).toMatchObject({ w: "full", raise: true, key: composer.key })
    for (const key of ["maxW", "maxH", "h", "fill", "absolute"]) expect(dock.props[key]).toBeUndefined()
    expect(walk(dock).some(n => String(n.props).startsWith("test.ts · "))).toBe(true)
    expect(view.nodes.filter(n => n.type === "threadComposer")).toEqual([dock.children.at(-1)!])
    expect(view.composer.anchor).toBe(composer.anchor)
    expect(view.diff.key).toBe(diff.key)
    expect(view.diff.highlights[0]).toMatchObject({ row: 2, start: 0, end: 3, kind: "draft", group: composer.key })
    expect(view.diff.rows[2].after).toBeUndefined()
    expect(view.diff.revealRow).toBeUndefined()
    expect(view.diff.keepVisibleRange).toEqual({ key: composer.key, startRow: 2, endRow: 2, activeRow: 2 })
    expect(view.find("review-tree")).toBeDefined()
    expect(view.find("review-footer").children.at(-1)?.props).toBe("Indexing diffs · 1/2 files · 50%")
  }
})

test("the visible range tracks the active end without remounting the diff or replacing the draft on reversal", async () => {
  const { render } = await fixture()
  const segments = [{ row: 1, start: 0, end: 3 }, { row: 2, start: 0, end: 3 }]
  const { diff } = render()
  diff.onSelect({ selectionSource: "keyboard", segments, activeRow: 2 })
  const forward = render()
  expect(forward.diff.keepVisibleRange).toEqual({ key: forward.composer.key, startRow: 1, endRow: 2, activeRow: 2 })
  forward.diff.onSelect({ selectionSource: "keyboard", segments, activeRow: 1 })
  const reversed = render(320, 400)
  expect(reversed.diff.key).toBe(diff.key)
  expect(reversed.composer.anchor).toBe(forward.composer.anchor)
  expect(reversed.diff.keepVisibleRange).toEqual({ ...forward.diff.keepVisibleRange, activeRow: 1 })
  reversed.diff.onSelect({ selectionSource: "programmatic", segments, activeRow: 2 })
  const wide = render(1600, 900)
  expect(wide.diff.keepVisibleRange).toEqual(reversed.diff.keepVisibleRange)
  wide.diff.onSelect({ selectionSource: "pointer", segments, activeRow: 2 })
  const compact = render(320, 400)
  expect(compact.diff.keepVisibleRange).toEqual(forward.diff.keepVisibleRange)
  expect(compact.composer.anchor).toBe(forward.composer.anchor)
  expect(compact.diff.key).toBe(diff.key)
  compact.composer.dismiss()
  expect(render().diff.keepVisibleRange).toBeUndefined()
})

test("keyboard extension retires pending pointer focus; dismissal and discussion navigation retire only the dock", async () => {
  const { render, panel, focus, flush } = await fixture()
  const select = (selectionSource: string, end: number) => render().diff.onSelect({ selectionSource, segments: [{ row: 1, start: 0, end }] })
  select("pointer", 1)
  const first = render().composer
  select("keyboard", 2)
  first.dismiss()
  await flush()
  expect(focus).not.toHaveBeenCalled()
  expect(render().composer.anchor.excerpt).toBe("ol")
  render().composer.dismiss()
  expect(render().composer).toBeUndefined()
  expect(render().diff.highlights).toEqual([])
  select("pointer", 3)
  await flush()
  const { composer } = render()
  expect(focus).toHaveBeenCalledWith(composer.key, composer.anchor)
  panel.reveal(composer.anchor)
  const thread = render(800, 600, "issue")
  expect(thread.composer).toBeUndefined()
  expect(thread.diff.revealRow).toBe(1)
  expect(thread.find("selectableDiff").children[thread.diff.rows[1].after].children[0].props.key).toBe("discussion:issue")
})
