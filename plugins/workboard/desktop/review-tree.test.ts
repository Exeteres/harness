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
  function render() {
    const node = tree.render(state) as any
    const list = node.children.find((n: any) => n?.name === "virtualList")?.props
    return Array.from({ length: list?.count ?? 0 }, (_, i) => list.renderRow(i))
  }
  function row(...parts: string[]) {
    const found = render().find(node => node.props.key === JSON.stringify(parts))
    if (!found) throw new Error(`Missing row: ${parts}`)
    return found.props
  }
  async function flush() { while (tasks.length) await tasks.shift()!() }
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue } })
  return { state, render, row, flush, calls, actions, menu, focus, tasks, invalidate: tree.invalidate,
    filter: (text: string) => { query = text }, pick: (id: string | null) => { picked = id },
  }
}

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
