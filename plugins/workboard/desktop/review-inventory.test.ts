import { afterEach, expect, mock, test } from "bun:test"
import { lines, type Target } from "../review/index.ts"
import { locateAnchor, selectionAnchor } from "./selection.ts"
import type { IssueSummary } from "../shared/types.ts"
import type { reviewPanel } from "./review.ts"

const target: Target = { providerId: "east", repositoryId: "repo-a", worktreeId: "east:a:1", mode: "branch",
  path: "lib/a.ts", snapshotId: "old", baseRevision: null, headRevision: null }

test("metadata follows unique visible neighbors, never a changed or ambiguous block", () => {
  const rows = lines("before\nindex hidden\nmarker\nafter")
  const anchor = selectionAnchor(target, rows, [{ row: 2, start: 1, end: 4 }])!
  const locate = (patch: string) => locateAnchor(anchor, { ...target, snapshotId: "new" }, lines(patch))
  expect(locate("other\nmarker\nafter\nbefore\nmarker\nafter").positions).toEqual([{ row: 4, start: 1, end: 4 }])
  expect(locate("before\nmarker\nchanged").stale).toBe(true)
  expect(locate("before\nmarker\nafter\nbefore\nmarker\nafter").stale).toBe(true)
})

const previous = Reflect.get(globalThis, "task")
afterEach(() => { Object.assign(globalThis, { task: previous }) })

function fixture(actions = false, patch?: (context: number) => string | Promise<string>) {
  const ui = Object.fromEntries(["row", "col", "button", "text", "select", "field", "virtualList", "rich", "icon", "iconButton",
    "divider", "frame", "box", "spacer", "selectableDiff"].map(type => [type, (props: any, children?: any[]) => ({ type, props, children })]))
  mock.module("@opencode/ui", () => ui)
  const jobs: Function[] = [], calls: { method: string; input: any }[] = []
  const enqueue = (fn: Function) => jobs.push(fn)
  Object.assign(globalThis, { task: { defer: enqueue, spawn: enqueue } })
  let filter = "", dialog: any, fail = false, preferences = {}
  const store = { Get: () => preferences, Set: (value: object) => { preferences = value } }
  const focus = mock((_key: string) => {})
  const services = {
    Store: { Value: () => store }, Layout: { Focus: focus }, System: { Now: () => 1 },
    Dialog: { Open() {}, Close() {}, IsOpen: () => true },
    Menu: { OpenAsync: async (spec: any) => spec.label === "File actions" ? "discard" : undefined },
  }
  const ctx = { GetService: (name: keyof typeof services) => services[name], AddDialog: (d: any) => { dialog = d },
    CreateSignal: () => ({ Fire() {}, Version() {} }), CreateEditor: (text: string) => {
      filter = text
      return { Text: () => filter, Changed: { Connect() {} } }
    } }
  const anchor = { ...target, before: "before", excerpt: "original", after: "after", side: "new", startLine: 1, endLine: 1 }
  const issues = [{ id: "global" }, { id: "review", anchor }, { id: "other", anchor: { ...anchor, worktreeId: "west:a:1", providerId: "west" } }]
    .map(issue => ({ ...issue, root: { body: issue.id }, status: "open" }))
  const trees = ["east", "west"].map(id => ({ name: id, root: `/${id}`, worktreeId: `${id}:a:1`, repositoryId: id === "east" ? "repo-a" : "repo-b",
    provider: { id, name: "Custom", modes: ["all", "branch", "staged"],
      ...(actions || patch ? { capabilities: { fileActions: actions, contextExpansion: !!patch } } : {}) } }))
  const changes = [{ path: target.path, status: "modified" }]
  const refresh = mock(() => {})
  const client = { feed: { ready: true, issues }, refresh, async call(method: string, input: any) {
    calls.push({ method, input })
    switch (method) {
      case "providers": return { providerIds: ["east", "west", "broken"] }
      case "worktrees": return { worktrees: input.providerId === "broken" ? [{ root: "/broken", worktreeId: "broken", repositoryId: "broken" }]
        : trees.filter(t => t.provider.id === input.providerId) }
      case "resolve": return { ...input, comparisonId: input.worktreeId, snapshotId: "new" }
      case "files": return { files: [...changes] }
      case "diff": return { patch: patch ? await patch(input.context) : "@@ -1 +1 @@\n-x\n+y" }
      case "inspect": return { canDiscard: true }
      case "prepareDiscard": return { token: "one", paths: [target.path], commands: ["preview"], expiresAt: 10 }
      case "discard": if (fail) throw new Error("partially applied"); return { discarded: true }
      default: throw new Error(`unexpected ${method}`)
    }
  } }
  let selected = ""
  const controls = { close() { selected = "" }, open(issue: IssueSummary) { selected = issue.id; panel.reveal(issue.anchor!) },
    note: ui.text, card: (issue: IssueSummary) => ui.text(issue.id), thread: ui.text, sessions: { observe() {} }, drafts: { Get: () => ({}) },
    button: (text: string, onPress: Function) => ui.button({ text, onPress }), composer: () => ui.text("composer"), focus() {} }
  const create: typeof reviewPanel = require("./review.ts").reviewPanel
  const redraw = mock(() => {})
  const panel = create(...[ctx, client, store, redraw, controls] as unknown as Parameters<typeof reviewPanel>)
  function nodesFor(modal = false, width = 920) {
    const nodes: any[] = []
    function walk(node: any) {
      if (!node) return
      nodes.push(node)
      if (node.type === "virtualList") for (let i = 0; i < node.props.count; i++) walk(node.props.renderRow(i))
      else if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(modal ? dialog.render() : panel.render(selected, width, 700))
    return nodes
  }
  function find(key: string, modal = false) {
    return nodesFor(modal).find(n => [n.type, n.props, n.props?.text, n.props?.key].includes(key))?.props
  }
  const row = (...parts: string[]) => find(JSON.stringify([target.worktreeId, ...parts]))
  async function flush() { while (jobs.length) await jobs.shift()!() }
  async function open() {
    panel.start("")
    await flush()
    row().onPress()
    row()
    await flush()
    row("file", target.path).onPress()
    await flush()
  }
  return { panel, calls, open, flush, row, find, nodesFor, focus, store, issues, changes, redraw, refresh, trees, reveal: controls.open, next: () => jobs.shift()!, filter: (s: string) => { filter = s }, fail: () => { fail = true } }
}

test("native repeated ranges do not redraw; select-all moves the same diff's inline draft", async () => {
  const h = fixture()
  await h.open()
  const diff = h.find("selectableDiff")
  const segments = [{ row: 1, start: 0, end: 1 }]
  diff.onSelect({ segments })
  await h.flush()
  h.redraw.mockClear()
  h.find("selectableDiff").onSelect({ segments })
  await h.flush()
  expect(h.redraw).not.toHaveBeenCalled()
  diff.onSelect({ segments: diff.rows.map((r: any) => ({ row: r.row, start: 0, end: r.text.length })) })
  const all = h.find("selectableDiff")
  expect(all.key).toBe(diff.key)
  expect(all.highlights.map((p: any) => p.row)).toEqual([0, 1, 2])
  expect(all.rows[1].after).toBeUndefined()
  expect(all.rows[2].after).toBeDefined()
})

test("reply keeps source context outside the scrolling native diff and the thread inline across resize", async () => {
  const h = fixture()
  await h.open()
  const anchor = selectionAnchor({ ...target, mode: "all", snapshotId: "new" }, lines("@@ -1 +1 @@\n-x\n+y"), [
    { row: 1, start: 0, end: 1 }, { row: 2, start: 0, end: 1 },
  ])!
  Object.assign(h.issues[1], { id: "current", number: 12, anchor })
  h.reveal(h.issues[1] as unknown as IssueSummary)
  const key = h.find("selectableDiff").revealKey
  for (const width of [487, 320, 920]) {
    const nodes = h.nodesFor(false, width)
    const inspector = nodes.find(n => n.props?.key === "review-inspector")
    const context = inspector.children.find((n: any) => n.props?.key === "reply-context:current")
    expect(context.children[0].props).toBe("#12 · old 1:1–new 1:1")
    expect(context.children[1].props).toBe("x ↵ y")
    const diff = inspector.children.find((n: any) => n.type === "selectableDiff")
    expect(diff.props.revealKey).toBe(key)
    expect(diff.children[diff.props.rows[2].after].children[0].props.key).toBe("discussion:current")
  }
  h.find("selectableDiff").onSelect({ segments: [{ row: 1, start: 0, end: 1 }] })
  expect(h.find("reply-context:current")).toBeUndefined()
})

test("Review starts with a wrapping mode toolbar and keeps count and refresh together", async () => {
  const h = fixture()
  h.trees[0].provider.modes.push("working", "unstaged")
  await h.open()
  for (const width of [920, 600, 421, 420, 320]) {
    const nodes = h.nodesFor(false, width)
    const [bar, divider] = nodes[0].children
    expect(bar.props).toMatchObject({ label: "Diff base", wrap: true })
    expect(divider.type).toBe("divider")
    const buttons = bar.children.slice(0, -1)
    expect(buttons.map((b: any) => b.props.label)).toEqual(["All", "Branch", "Uncommitted", "Staged", "Unstaged"])
    for (const b of buttons) expect(b.props).toMatchObject({ role: "button", focusable: true, shrink: false, hoverTransition: "instant" })
    const trailing = bar.children.at(-1)
    expect(trailing.props).toMatchObject({ grow: 1, justify: "end", shrink: false })
    expect(trailing.children[0].props).toBe("3 worktrees")
    expect(trailing.children[1].props).toMatchObject({ label: "Refresh", help: "Refresh worktrees and changes" })
  }
  h.find("mode:all").onPress()
  expect(h.find("selectableDiff")).toBeDefined()
  h.find("mode:unstaged").onPress()
  expect(h.row()).toBeDefined()
  await h.flush()
  expect(h.calls.filter(c => c.method === "providers")).toHaveLength(1)
  expect(h.find("mode:unstaged").selected).toBe(true)
  h.nodesFor(false, 320).find(n => n.props?.label === "Refresh").props.onPress()
  await h.flush()
  expect(h.refresh).toHaveBeenCalledTimes(1)
  expect(h.calls.filter(c => c.method === "providers")).toHaveLength(2)
  expect(h.find("mode:unstaged").selected).toBe(true)
})

test("resize keeps one tree left of the inspector or above it, with keyboard focus on the same path", async () => {
  const h = fixture()
  await h.open()
  for (const width of [920, 601, 600, 421, 420, 320, 920]) {
    const nodes = h.nodesFor(false, width)
    const stacked = width <= 420
    const split = nodes.find(n => n.children?.[0]?.props?.label === "Worktrees")
    expect(split.type).toBe(stacked ? "col" : "row")
    const [tree, divider, inspector] = split.children
    expect(tree.props).toMatchObject(stacked ? { h: 120 } : { w: width <= 600 ? 150 : width === 601 ? 204 : 313 })
    expect(divider).toMatchObject({ type: "divider", props: { vertical: !stacked } })
    expect(inspector.props.label).toBe("Diff inspector")
    expect(nodes.filter(n => n.props?.label === "Worktrees and changed files")).toHaveLength(1)
    expect(nodes.some(n => n.type === "select")).toBe(false)
    const file = nodes.find(n => n.props?.key === JSON.stringify([target.worktreeId, "file", target.path]))
    expect(file.props.selected).toBe(true)
    file.props.onKey({ keyName: "ArrowLeft" })
    await h.flush()
    expect(h.focus).toHaveBeenLastCalledWith(JSON.stringify([target.worktreeId, "directory", "lib"]))
  }
  expect(h.calls.filter(c => c.method === "diff")).toHaveLength(1)
})

test("a slow sibling does not block inspection or scoped retries, and arriving roots preserve the diff", async () => {
  const h = fixture()
  h.panel.start()
  await h.next()()
  await h.next()()
  await h.next()()
  const west = h.next()
  await h.flush()
  expect(h.find("Loading worktrees: west…")).toBeDefined()
  h.row().onPress()
  h.row()
  await h.flush()
  h.row("file", target.path).onPress()
  await h.flush()
  expect(h.find("selectableDiff")).toBeDefined()
  h.find("Retry broken").onPress()
  await h.flush()
  expect(h.calls.at(-1)).toEqual({ method: "worktrees", input: { providerId: "broken" } })
  await west()
  expect(h.find(JSON.stringify(["west:a:1"]))).toBeDefined()
  expect(h.find("selectableDiff")).toBeDefined()
  expect(h.calls.filter(c => c.method === "resolve")).toHaveLength(1)
})

test("relocation checks both saved neighbors even for a unique source match", () => {
  const rows = lines("@@ -0,0 +1,3 @@\n+before\n+item\n+after")
  const anchor = selectionAnchor(target, rows, [{ row: 2, start: 0, end: 4 }])!
  const next = { ...target, snapshotId: "later" }
  for (const index of [1, 3]) {
    const changed = rows.map((row, i) => i === index ? { ...row, text: "+unrelated" } : row)
    expect(locateAnchor(anchor, next, changed).stale).toBe(true)
  }
  expect(locateAnchor(anchor, next, rows).stale).toBe(false)
})

test("same-snapshot metadata follows shifted visible rows but not ambiguous context or moved source coordinates", () => {
  const block = "before\nmarker\nafter"
  const anchor = selectionAnchor(target, lines(block), [{ row: 1, start: 0, end: 4 }])!
  expect(locateAnchor(anchor, target, lines(`extra\n${block}`)).positions[0].row).toBe(2)
  expect(locateAnchor(anchor, target, lines(`${block}\n${block}`)).stale).toBe(true)
  const mixed = selectionAnchor(target, lines("@@ -0,0 +8 @@\n+item\n\\ No newline"), [
    { row: 1, start: 0, end: 4 }, { row: 2, start: 0, end: 4 },
  ])!
  const shifted = lines("extra\n@@ -0,0 +8 @@\n+item\n\\ No newline")
  expect(locateAnchor(mixed, target, shifted).positions.map(p => p.row)).toEqual([2, 3])
  shifted[2].line = 9
  expect(locateAnchor(mixed, target, shifted).stale).toBe(true)
})

function contextPatch(count: number) {
  const start = 11000 - count
  return `@@ -${start},${count + 1} +${start},${count + 1} @@\n${" same\n".repeat(count)}-x\n+y`
}

test("stale expansion leaves the original diff and inline draft mounted without rediscovery", async () => {
  const h = fixture(false, count => {
    if (count > 4) throw Object.assign(new Error("expired"), { code: "COMPARISON_STALE" })
    return contextPatch(count)
  })
  await h.open()
  h.find("selectableDiff").onSelect({ segments: [{ row: 5, start: 0, end: 1 }] })
  await h.flush()
  const before = h.find("selectableDiff")
  const start = h.calls.length
  h.find("↑ Expand above · 30 lines").onPress()
  await h.flush()
  expect(h.calls.slice(start).map(c => c.method)).toEqual(["diff"])
  expect(h.find("selectableDiff").rows).toEqual(before.rows)
  expect(h.find("selectableDiff").highlights).toEqual(before.highlights)
  expect(h.find("composer")).toBeDefined()
  expect(h.nodesFor().some(n => String(n.props).includes("Refresh to load"))).toBe(true)
})

test("expansion uses the remaining seven lines and caps each side independently", async () => {
  const h = fixture(false, count => {
    const header = `@@ -${11000 - count},${2 * count + 1} +${11000 - count},${2 * count + 1} @@`
    return `${header}\n${" same\n".repeat(count)}-x\n+y${"\n same".repeat(count)}`
  })
  h.store.Set({ context: 9993 })
  h.panel.start()
  await h.flush()
  h.reveal(h.issues[1] as unknown as IssueSummary)
  await h.flush()
  h.find("↑ Expand above · 7 lines").onPress()
  await h.flush()
  expect(h.calls.filter(c => c.method === "diff").at(-1)?.input.context).toBe(10001)
  expect(h.find("selectableDiff").rows.filter((r: any) => r.kind === "context")).toHaveLength(10000 + 9993)
  expect(h.nodesFor().some(n => n.props?.text?.includes?.("Expand above"))).toBe(false)
  h.find("↓ Expand below · 7 lines").onPress()
  await h.flush()
  expect(h.find("selectableDiff").rows.filter((r: any) => r.kind === "context")).toHaveLength(20000)
  expect(h.nodesFor().some(n => n.props?.text?.includes?.("Expand below"))).toBe(false)
})

test("a same-file reveal clears an excluding filter and supersedes a pending expansion", async () => {
  const waiting = Promise.withResolvers<string>()
  const h = fixture(false, count => count > 4 ? waiting.promise : contextPatch(count))
  await h.open()
  h.filter("not-this-file")
  expect(h.row("file", target.path)).toBeUndefined()
  h.find("↑ Expand above · 30 lines").onPress()
  const flush = h.flush()
  expect(h.calls.at(-1)?.input.context).toBe(34)
  const anchor = selectionAnchor({ ...target, mode: "all", snapshotId: "new" }, lines(contextPatch(3)), [{ row: 5, start: 0, end: 1 }])!
  h.reveal({ id: "current", anchor } as IssueSummary)
  waiting.resolve(contextPatch(34))
  await flush
  expect(h.row("file", target.path).selected).toBe(true)
  expect(h.find("selectableDiff").revealRow).toBe(5)
  expect(h.find("selectableDiff").rows).toHaveLength(6)
})

test("the selected detached discussion comes before other discussions at the last row", async () => {
  const h = fixture()
  const selected = { ...h.issues[1], id: "later", anchor: { ...h.issues[1].anchor!, excerpt: "later excerpt" } }
  h.issues.push(selected)
  await h.open()
  h.reveal(selected as unknown as IssueSummary)
  await h.flush()
  const diff = h.find("selectableDiff")
  expect(diff.revealRow).toBe(diff.rows.at(-1).row)
  const nodes = h.nodesFor().map(n => n.props?.key || n.props)
  expect(nodes.indexOf("discussion:later")).toBeGreaterThan(-1)
  expect(nodes.indexOf("discussion:later")).toBeLessThan(nodes.indexOf("before\noriginal\nafter"))
})

test("global inventory isolates missing descriptors, optional capabilities, and staged mode selection", async () => {
  const h = fixture()
  await h.open()
  h.panel.start("/unrelated")
  h.row("file", target.path).onContextMenu()
  await h.flush()
  expect(h.calls.map(c => c.method)).toEqual(["providers", "worktrees", "worktrees", "worktrees", "resolve", "files", "diff"])
  expect(h.calls.slice(1, 4).map(c => c.input.providerId)).toEqual(["east", "west", "broken"])
  expect(h.row().help).toContain("repo-a")
  h.filter("REPO-A")
  expect(h.find(JSON.stringify(["west:a:1"]))).toBeUndefined()
  expect(h.find("folder-open")).toBeDefined()
  h.filter("")
  h.row("directory", "lib").onPress()
  expect(h.find("folder")).toBeDefined()
  expect(h.find("mode:unstaged")).toBeUndefined()
  h.find("mode:staged").onPress()
  await h.flush()
  expect(h.find("mode:staged").selected).toBe(true)
})

test("cross-mode comments remain detached until original navigation", async () => {
  const h = fixture()
  await h.open()
  expect(h.find("Entries 3")).toBeUndefined()
  h.find("Show comments 1").onPress()
  expect(h.find("before\noriginal\nafter")).toBeDefined()
  expect(h.find("selectableDiff").highlights).toEqual([])
  h.find("Open original comparison").onPress()
  await h.flush()
  expect(h.calls.filter(c => c.method === "resolve").at(-1)?.input).toMatchObject({ mode: "branch", worktreeId: target.worktreeId })
  h.find("selectableDiff").onSelect({ segments: [{ row: 2, start: 0, end: 1 }] })
  expect(h.find("composer")).toBeDefined()
})

test("only successful discard makes removal of the selected file expected", async () => {
  for (const failed of [false, true]) {
    const h = fixture(true)
    await h.open()
    h.row("file", target.path).onContextMenu()
    await h.flush()
    h.changes.length = 0
    if (failed) h.fail()
    h.find("Discard changes", true).onPress()
    await h.flush()
    const messages = h.nodesFor().filter(n => n.type === "text").map(n => n.props).join("\n")
    expect(messages.includes("The file is no longer in this comparison.")).toBe(failed)
    expect(messages.includes("partially applied")).toBe(failed)
    expect(messages.match(/Discarded uncommitted changes/g) ?? []).toHaveLength(failed ? 0 : 1)
  }
})

test("discard refreshes the selected comparison after success and partial failure without replay", async () => {
  const h = fixture(true)
  await h.open()
  for (const failed of [false, true]) {
    if (failed) h.fail()
    h.row("file", target.path).onContextMenu()
    await h.flush()
    h.find("Discard changes", true).onPress()
    await h.flush()
    expect(h.calls.slice(-8).map(c => c.method)).toEqual(["discard", "providers", "worktrees", "worktrees", "worktrees", "resolve", "files", "diff"])
    expect(h.find(failed ? "lib/a.ts: Error: partially applied · Check the refreshed changes before preparing another preview." :
      "Discarded uncommitted changes · lib/a.ts")).toBeDefined()
  }
})
