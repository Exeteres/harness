import { afterEach, expect, test } from "bun:test"
import type { ChangedFile, Worktree } from "../shared/provider.ts"
import type { IssueSummary } from "../shared/types.ts"
import { reviewTree, type ReviewTreeState } from "./review-tree.ts"

const previous = Reflect.get(globalThis, "task")
afterEach(() => { Object.assign(globalThis, { task: previous }) })

const root = (name: string): Worktree => ({ name, worktreeId: name, repositoryId: "repo", root: `/project/${name}` })
const alpha = root("alpha"), beta = root("beta")
const files: ChangedFile[] = [
  { path: "lib/util.ts", status: "renamed", oldPath: "util.ts" },
  { path: "readme.md", status: "deleted" },
]

function fixture() {
  const ui = Object.fromEntries(["frame", "col", "field", "virtualList", "text", "box", "rich", "icon"]
    .map(name => [name, (props: unknown, children: unknown) => ({ name, props, children })]))
  let preferences = { context: 5 }, query = "", picked: string | null = null
  const menu: MenuOpenSpec[] = [], focus: string[] = [], calls: string[] = [], actions: string[] = []
  const tasks: (() => Promise<void>)[] = []
  const enqueue = (fn: () => Promise<void>) => tasks.push(fn)
  const services = {
    Store: { Value: () => ({ Get: () => preferences, Set: (next: typeof preferences) => { preferences = next } }) },
    Menu: { OpenAsync: async (spec: MenuOpenSpec) => { menu.push(spec); return picked } },
    Layout: { Focus: (key: string) => focus.push(key) },
  }
  const ctx = {
    GetService: (name: keyof typeof services) => services[name],
    CreateEditor: () => ({ Text: () => query, Changed: { Connect() {} } }),
  } as unknown as WindowContext
  const issues = ["alpha", "gone"].map(id => ({ id, status: "open", root: { body: "Check this" },
    anchor: { worktreeId: id, path: id === "alpha" ? "lib/util.ts" : "saved/only.ts" } })) as IssueSummary[]
  const client = {
    feed: { ready: true, issues },
    async call(method: string, input: { worktreeId: string; mode: string; comparisonId: string; path: string }) {
      if (method === "inspect") {
        if (input.worktreeId === "beta") return { canDiscard: false, workingStatus: "deleted" }
        return { canDiscard: input.path === "lib/util.ts" }
      }
      if (method === "resolve") {
        calls.push(`${input.worktreeId}:${input.mode}`)
        return { mode: input.mode, comparisonId: `${input.worktreeId}:${input.mode}` }
      }
      calls.push(input.comparisonId)
      return { files }
    },
  } as unknown as Parameters<typeof reviewTree>[1]
  const state: ReviewTreeState = { trees: [beta, alpha], files: [], mode: "working" }
  const tree = reviewTree(ctx, client, () => {}, {
    select(t, c, _files, file) { actions.push(`${t.worktreeId}:${c.mode}:${file?.path}`) },
    openIssue(issue) { actions.push(issue.id) },
    onAction(action, t, path) { actions.push(`${action}:${t.worktreeId}:${path}`) },
  }, ui as unknown as UiLibrary)
  function list() {
    const node = tree.render(state) as any
    return node.children.find((n: any) => n?.name === "virtualList")?.props
  }
  function render() {
    const view = list()
    return Array.from({ length: view?.count ?? 0 }, (_, i) => view.renderRow(i))
  }
  function row(...parts: string[]) {
    let owner = ""
    const found = render().find(node => {
      if (node.props.key.startsWith('["') && JSON.parse(node.props.key).length === 1) owner = JSON.parse(node.props.key)[0]
      return parts[1] === "directory" ? owner === parts[0] && node.props.help === parts[2] : node.props.key === JSON.stringify(parts)
    })
    if (!found) throw new Error(`Missing row: ${parts}`)
    return found.props
  }
  async function flush() { while (tasks.length) await tasks.shift()!() }
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue } })
  return { state, list, render, row, flush, calls, actions, menu, focus, tasks, invalidate: tree.invalidate,
    filter: (text: string) => { query = text }, pick: (id: string | null) => { picked = id },
  }
}

test("deep tracked listings stay lazy across expansion, folding, focus and live replacement", async () => {
  const h = fixture()
  let reads = 0
  const files = Array.from({ length: 5000 }, (_, i): ChangedFile => ({ status: "modified",
    get path() { reads++; return `pkg/s${String(i).padStart(5, "0")}/src/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/file.ts` },
  }))
  const comparison = { comparisonId: "first", snapshotId: "first", mode: h.state.mode, baseRevision: null, headRevision: null }
  const tracked = new Map([["beta", { tree: beta, comparison, files }]])
  h.state.tracked = tracked
  const closed = h.list()
  expect(closed.renderRow(1).props.key).toBe('["beta"]')
  expect(reads).toBe(0)
  closed.renderRow(1).props.onPress()
  const open = h.list()
  expect(open.count).toBe(105004)
  const after = reads
  expect(h.list().version).toBe(open.version)
  expect(reads).toBe(after)
  const last = open.count - 2
  expect(open.rowKey(last)).toContain("s04999/")
  for (const index of [1, 2, 3, last - 1, last]) expect(open.rowKey(index)).toBe(open.renderRow(index).props.key)
  expect(open.renderRow(last).props.help).toContain("s04999/")
  expect(open.renderRow(3).props.help).toBe("pkg/s00000")
  open.renderRow(3).props.onKey({ keyName: "ArrowLeft" })
  const folded = h.list()
  folded.renderRow(3)
  await h.flush()
  expect(h.focus.at(-1)).toBe(open.rowKey(3))
  folded.renderRow(3).props.onKey({ keyName: "ArrowDown" })
  await h.flush()
  expect(h.focus.at(-1)).toBe(folded.rowKey(4))
  expect(folded.renderRow(4).props.help).toBe("pkg/s00001")
  expect(folded.rowKey(4)).toBe(open.rowKey(24))
  folded.renderRow(3).props.onKey({ keyName: "ArrowRight" })
  h.list().renderRow(3)
  await h.flush()
  expect(h.focus.at(-1)).toBe(open.rowKey(3))
  h.list().renderRow(2).props.onPress()
  expect(h.list().count).toBe(4)
  h.state.tree = beta
  h.state.file = files.at(-1)
  const selected = h.list()
  expect(selected.scrollToIndex).toBe(last)
  expect(selected.renderRow(last).props.selected).toBe(true)
  await h.flush()
  tracked.set("beta", { tree: beta, comparison: { ...comparison, comparisonId: "next", snapshotId: "next" },
    files: [{ path: "other", status: "added" }] })
  h.state.trees = [...h.state.trees]
  const updated = h.list()
  expect(updated.version).not.toBe(selected.version)
  expect(updated.count).toBe(4)
  updated.renderRow(2).props.onPress()
  expect(h.actions).toEqual(["beta:working:other"])
})

test("compact rows reserve space for filenames alongside counts and preserve full paths for actions", async () => {
  const h = fixture()
  h.state.compact = true
  h.state.tree = alpha
  h.state.comparison = { mode: h.state.mode } as NonNullable<ReviewTreeState["comparison"]>
  const path = "src/cache/deep/fixture-expiry.test.ts"
  h.state.files = [...files, { path, status: "modified" }]
  h.row("alpha").onPress()
  const file = (path: string) => h.render().find(n => n.props.key === JSON.stringify(["alpha", "file", path]))
  const renamed = file("lib/util.ts")
  expect(renamed.props.pl).toBe(16)
  expect(renamed.children[1].props[0].text).toBe("util.ts")
  expect(renamed.children.slice(-3).map((n: any) => n.props)).toEqual(["comment", 1, "R"])
  expect(file(path).children[1].props[0].text).toBe("fixture…est.ts")
  expect(file(path).props.help).toContain(path)
  file(path).props.onPress()
  expect(h.actions.at(-1)).toBe(`alpha:working:${path}`)
  h.state.compact = false
  expect(file(path).children[1].props[0].text).toBe("fixture-expiry.test.ts")
})

test("roots load independently, filter reveals matching ancestors and saved discussions survive missing roots", async () => {
  const h = fixture()
  expect(h.render().map(row => row.children[2].props[0].text)).toEqual(["alpha", "beta", "Saved · gone"])
  expect(h.tasks).toHaveLength(0)
  h.row("beta").onPress()
  h.render()
  await h.flush()
  expect(h.calls).toEqual(["beta:working", "beta:working"])
  h.row("alpha").onPress()
  h.render()
  await h.flush()
  h.row("alpha", "directory", "lib").onPress()
  expect(h.render().filter(n => n.props.help.includes("lib/util.ts"))).toHaveLength(1)
  h.filter("UtIL.TS")
  expect(h.render().filter(n => n.props.help.includes("lib/util.ts"))).toHaveLength(2)
  h.row("beta", "file", "lib/util.ts").onPress()
  h.filter("ONLY.ts")
  h.row("gone", "file", "saved/only.ts").onPress()
  expect(h.actions).toEqual(["beta:working:lib/util.ts", "gone"])
  expect(h.calls).toHaveLength(4)
})

test("keyboard focus follows virtual row keys including the offscreen end of a filtered tree", async () => {
  const h = fixture()
  const comparison = { comparisonId: "filtered", snapshotId: "s", mode: h.state.mode, baseRevision: null, headRevision: null }
  const files = Array.from({ length: 500 }, (_, i): ChangedFile => ({ path: `pkg/s${String(i).padStart(3, "0")}/file.ts`, status: "added" }))
  h.state.tracked = new Map([["beta", { tree: beta, comparison, files }]])
  h.filter("file.ts")
  let list = h.list()
  expect(list.count).toBe(1002)
  list.onVisibleRows({ first: 0, last: 12 })
  async function move(from: number, keyName: string, to: number) {
    const before = h.focus.length
    list.renderRow(from).props.onKey({ keyName })
    list = h.list()
    expect(list.scrollToIndex).toBe(to)
    await h.flush()
    if (keyName === "Home" || keyName === "End") {
      expect(h.focus).toHaveLength(before)
      list.onVisibleRows(to ? { first: 990, last: 1002 } : { first: 0, last: 12 })
      await h.flush()
    }
    expect(h.focus.at(-1)).toBe(list.rowKey(to))
    expect(list.renderRow(to).props.key).toBe(list.rowKey(to))
  }
  await move(0, "ArrowRight", 1)
  await move(1, "ArrowDown", 2)
  await move(2, "End", 1001)
  expect(list.renderRow(1001).props.help).toContain("s499/file.ts")
  await move(1001, "ArrowLeft", 1000)
  await move(1000, "ArrowUp", 999)
  await move(999, "Home", 0)
  list.renderRow(0).props.onKey({ keyName: "End" })
  h.filter("s010")
  h.list()
  list.onVisibleRows({ first: 990, last: 1002 })
  await h.flush()
  expect(h.focus.at(-1)).toBe(list.rowKey(0))
})

test("a mode change invalidates pending loads and refresh reloads just the requested root", async () => {
  const h = fixture()
  h.row("alpha").onPress()
  h.row("beta").onPress()
  h.render()
  h.state.mode = "staged"
  h.render()
  await h.flush()
  expect(h.calls).toEqual(["alpha:staged", "alpha:staged", "beta:staged", "beta:staged"])
  h.invalidate("beta")
  h.render()
  await h.flush()
  expect(h.calls.slice(4)).toEqual(["beta:staged", "beta:staged"])
})

test("native menu is scoped to the clicked row, respects unavailable actions and restores keyboard focus", async () => {
  const h = fixture()
  h.row("alpha").onPress()
  h.render()
  await h.flush()
  const renamed = h.row("alpha", "file", "lib/util.ts")
  h.pick("original")
  renamed.onKey({ keyName: "shift+F10" })
  await h.flush()
  expect(h.menu[0].anchorKey).toBe(renamed.key)
  expect(h.menu[0].items.find(i => i.id === "discard")).toMatchObject({ enabled: true, danger: true })
  expect(h.actions).toEqual(["original:alpha:lib/util.ts"])
  expect(h.focus.at(-1)).toBe(renamed.key)
  h.pick(null)
  h.row("alpha", "directory", "lib").onKey({ keyName: "ContextMenu" })
  await h.flush()
  expect(h.menu[1].items.filter(i => i.id).map(i => i.id)).toEqual(["relative", "absolute", "reveal"])
  h.row("alpha", "file", "readme.md").onContextMenu({ x: 25, y: 33 })
  await h.flush()
  expect(h.menu[2]).toMatchObject({ x: 25, y: 33 })
  expect(h.menu[2].items.filter(i => i.enabled === false).map(i => i.id)).toEqual(["open", "discard"])
  renamed.onKey({ keyName: "ArrowLeft" })
  await h.flush()
  expect(h.focus.at(-1)).toBe(h.row("alpha", "directory", "lib").key)
})

test("cross-navigation reveals a selected path and consults that root's live status before opening actions", async () => {
  const h = fixture()
  Object.assign(h.state, {
    tree: beta, file: files[0], files,
    comparison: { mode: "working", comparisonId: "selected", snapshotId: "s", baseRevision: null, headRevision: null },
  })
  const selected = h.row("beta", "file", "lib/util.ts")
  expect(selected.selected).toBe(true)
  h.pick("discard")
  selected.onKey({ keyName: "ContextMenu" })
  await h.flush()
  expect(h.menu[0].items.filter(i => i.enabled === false).map(i => i.id)).toEqual(["open", "discard"])
  expect(h.calls).toEqual([])
  expect(h.actions).toEqual([])
  h.row("beta").onPress()
  expect(h.row("beta").selected).toBe(true)
})
