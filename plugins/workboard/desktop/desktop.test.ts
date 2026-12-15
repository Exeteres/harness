import { expect, mock, test } from "bun:test"
import { connect } from "./client.ts"
import { lines } from "../review/index.ts"

const directory = "/data/plugin-data/workboard"
const ui = Object.fromEntries(["row", "col", "button", "text", "select", "field", "virtualList", "thread", "threadComposer", "rich",
  "icon", "iconButton", "divider", "frame", "box", "spacer", "selectableDiff"]
  .map(type => [type, (props: any, children: any[]) => ({ type, children,
    props: type === "threadComposer" ? { ...props, renderedText: props.editor.Text() } : props })]))
mock.module("@opencode/ui", () => ui)

function signal() {
  const callbacks: Function[] = []
  let version = 0
  return { Connect: (callback: Function) => callbacks.push(callback), Fire(...args: any[]) {
    version++
    callbacks.forEach(fn => fn(...args))
  }, Version: () => version }
}

function host() {
  const jobs: Function[] = []
  const changed = signal(), connected = signal(), reviewChanged = signal()
  const routed = signal(), linksChanged = signal()
  const lifecycle = signal()
  const current = { id: "s", serverId: "local", title: "Local", directory: "/project" }
  const panels: Record<string, any> = {}, values: Record<string, any> = {}
  const calls: any[] = []
  const messages = ["First", "Second"].map((body, i) => ({ id: `m${i}`, body, author: { kind: "user" }, createdAt: 1 }))
  const issues = messages.map((root, i) => ({ id: `i${i}`, root, replies: [] as any[], version: 1, status: "open", statusBy: root.author, replyCount: 0 }))
  let seq = 2, next = 0
  const handlers: Record<string, Function> = {
    http: () => ({ ok: true, json: { data: [] } }),
    observeHistory: () => ({ observed: 1 }),
    storageInfo: () => ({ pluginDataDir: directory }),
    links: ({ worktreeId }: any) => ({ worktreeId, sessions: [] }),
    list: ({ cursor, query }: any) => ({ issues: query ? [issues[1]] : [issues[cursor ? 1 : 0]], next: cursor || query ? undefined : "more", seq }),
    changes: ({ after }: any) => ({ changes: seq > after ? [{ seq }] : [], next: seq, hasMore: false }),
    get: ({ issueId }: any) => issues.find(issue => issue.id === issueId),
    reply: ({ issueId, body }: any) => {
      const issue = issues.find(i => i.id === issueId)!
      issue.version++
      issue.replyCount++
      issue.replies.push({ id: `m${++seq}`, body, author: { kind: "agent", agent: "Reviewer", sessionId: "s" } })
      return issue
    },
  }
  const services = {
    App: { PluginDataDir: () => directory },
    Sessions: { Routed: () => current, RoutedChanged: routed, Changed: signal(), List: () => [current], Get: () => null },
    Servers: { Changed: signal(), List: () => ["local", "peer"].map(key => ({ key, state: "ready" })) },
    Composer: { FocusChanged: signal() },
    Dialog: { Open: (id: string) => { values.modal = id }, Close: () => { values.modal = "" }, IsOpen: (id: string) => values.modal === id },
    Menu: { OpenAsync: (opts: any) => handlers.menu(opts) },
    Server: {
      EncodeUri: encodeURIComponent,
      RequestAsync: (...args: any[]) => handlers.http(...args),
      OnEvent(name: string, options: any) {
        if (name.startsWith("session.")) { expect(options.server).toBe("*"); return lifecycle }
        if (name === "rpc.workboard.deliveryChanged") return signal()
        if (name === "rpc.workboard.reviewChanged") return reviewChanged
        if (name === "rpc.workboard.linksChanged") return linksChanged
        expect([name, options]).toEqual(["rpc.workboard.changed", { server: "local" }])
        return changed
      },
      Connected: connected,
      async RpcAsync(id: string, method: string, input: any, options: any) {
        expect([id, options.server]).toEqual(["workboard", "local"])
        calls.push({ method, input })
        const output = await handlers[method](input)
        if (output?.failure) return { ok: false, status: 400, json: output.failure }
        return output ? { ok: true, json: { output: structuredClone(output) } } : { ok: false, error: "Unavailable" }
      },
    },
    Layout: { OpenPanel() {}, Focus() {}, ScrollGet: () => null, ScrollSet() {} }, System: { RandomId: () => String(++next), Now: () => 100 }, I18n: { Date: () => "date" },
    Store: { Value(name: string, initial: any) {
      values[name] ??= initial
      return { Get: () => values[name], Set: (v: any) => { values[name] = v }, Changed: signal() }
    } },
  }
  const enqueue = (fn: Function) => jobs.push(fn)
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue, delay: (_: number, fn: Function) => enqueue(fn), cancel() {} } })
  const ctx = {
    GetService: (name: keyof typeof services) => services[name], CreateSignal: signal,
    CreateEditor(text: string) {
      const Changed = signal()
      return { Text: () => text, Version: Changed.Version, SetText(value: string) { text = value; Changed.Fire(text) }, Changed,
        focused: false, Focus() { this.focused = true } }
    },
    AddPanel(spec: any) { panels[spec.id] = spec }, AddCommand() {},
    AddDialog(spec: any) { panels[spec.id] = spec },
  } as unknown as WindowContext
  const cache = new Map<string, { version: string; node: any }>()
  function render(panel: string, width = 900) {
    const nodes: any[] = []
    function walk(node: any) {
      if (!node) return
      nodes.push(node)
      if (node.type === "virtualList") for (let i = 0; i < node.props.count; i++) walk(node.props.renderRow(i))
      else if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(panels[panel].render({ Memo(key: string, version: string, build: Function) {
      if (cache.get(key)?.version !== version) cache.set(key, { version, node: build() })
      return cache.get(key)!.node
    } }, { directory: "/project", width, height: 800 }))
    return (kind: string, n = 0) => nodes.filter(node => node.type === kind || node.props.text === kind || node.props.label === kind || node.props === kind || node.props.key === kind)[n]?.props
  }
  async function flush() {
    for (let i = 0; jobs.length; i++) {
      if (i > 30) throw new Error("unexpected retry loop")
      await jobs.shift()!()
    }
  }
  return { ctx, calls, handlers, values, changed, connected, reviewChanged, render, flush, routed, linksChanged, lifecycle, panels }
}

test("storage mismatch blocks all data access", async () => {
  const h = host()
  h.handlers.storageInfo = () => ({ pluginDataDir: "/another" })
  const client = connect(h.ctx, () => {})
  await client.sync()
  expect(client.feed.error).toContain("storage mismatch")
  await expect(client.call("create", { body: "x", requestId: "r" })).rejects.toThrow("storage mismatch")
  expect(h.calls.map(c => c.method)).toEqual(["storageInfo"])
})

test("global pagination, event refresh, missed replies on reconnect, search", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  expect(client.feed.issues.map(i => i.id)).toEqual(["i0", "i1"])
  await client.load("i1")
  for (const event of [h.changed, h.connected]) {
    h.handlers.reply({ issueId: "i1", body: "update" })
    event.Fire(true)
    await h.flush()
  }
  expect(client.threads.get("i1")?.replies).toHaveLength(2)
  client.find("update")
  await h.flush()
  expect(client.search.results.map(i => i.id)).toEqual(["i1"])
})

const unavailable = { failure: { error: { type: "rpc.unavailable", message: "RPC is unavailable: workboard" } } }

test("Review recovers late storage and tracking registration without focus, events or manual refresh", async () => {
  const h = host()
  const timers: { seconds: number; run: Function }[] = []
  Object.assign(task, { delay: (seconds: number, run: Function) => timers.push({ seconds, run }) })
  let storage = 0, reads = 0
  h.handlers.storageInfo = () => ++storage === 1 ? unavailable : { pluginDataDir: directory, tracking: true }
  h.handlers.track = () => ++reads === 1 ? unavailable : {
    rows: [{ tree: { worktreeId: "w", repositoryId: "r", root: "/project", provider: { id: "git", modes: ["all"] } } }],
    next: "done", more: false, reset: true, complete: true, errors: [],
  }
  require("./window.ts").setup(h.ctx)
  h.render("review")
  await h.flush()
  for (let i = 0; i < 2; i++) {
    const review = h.render("review")
    expect(review("Reconnect")).toBeUndefined()
    expect(review("Indexing worktrees · 0%")).toBeUndefined()
    const timer = timers.shift()!
    expect(timer.seconds).toBeLessThan(1)
    timer.run()
    await h.flush()
  }
  expect(reads).toBe(2)
  expect(h.render("review")(JSON.stringify(["w"]))).toBeDefined()
  expect(h.render("review")("Indexing worktrees · 0%")).toBeUndefined()
  expect(timers.at(-1)?.seconds).toBe(20)
})

test("a failed first snapshot restarts a Review subscription started during list", async () => {
  const h = host()
  const timers: Function[] = []
  Object.assign(task, { delay: (_: number, run: Function) => timers.push(run) })
  const client = connect(h.ctx, () => {})
  h.handlers.storageInfo = () => ({ pluginDataDir: directory, tracking: true })
  const list = h.handlers.list
  h.handlers.list = () => {
    client.track("branch")
    h.handlers.list = list
    return unavailable
  }
  h.handlers.track = () => ({ rows: [], next: "done", more: false, complete: true, reset: true, errors: [] })
  const received: string[] = []
  client.reviewChanged.Connect(mode => received.push(mode))
  await client.sync()
  const retry = timers[0]
  await h.flush()
  expect(received).toEqual([])
  retry()
  await h.flush()
  expect(received).toEqual(["branch"])
  expect(client.feed.ready).toBe(true)
})

test("persistent registration errors are visible after a bounded burst and clear on recovery", async () => {
  const h = host()
  const timers: Function[] = []
  Object.assign(task, { delay: (_: number, run: Function) => timers.push(run) })
  h.handlers.storageInfo = () => unavailable
  const client = connect(h.ctx, () => {})
  const tick = async () => { timers.pop()!(); await h.flush() }
  await client.sync()
  for (let i = 0; i < 4; i++) await tick()
  expect(client.feed.error).toContain("rpc.unavailable")
  h.handlers.storageInfo = () => ({ pluginDataDir: directory, tracking: true })
  await tick()
  expect(client.feed.error).toBe("")
  h.handlers.track = () => unavailable
  client.track("branch")
  await h.flush()
  for (let i = 0; i < 4; i++) await tick()
  expect(client.feed.reviewError).toContain("rpc.unavailable")
  h.handlers.track = () => ({ rows: [], next: "done", more: false, complete: true, reset: true, errors: [] })
  await tick()
  expect(client.feed.reviewError).toBe("")
})

test("tracking follows pages, coalesces events and rejects old mode replies before reconnect", async () => {
  const h = host()
  const timers: Function[] = []
  Object.assign(task, { delay: (_: number, fn: Function) => timers.push(fn) })
  h.handlers.storageInfo = () => ({ pluginDataDir: directory, tracking: true })
  const client = connect(h.ctx, () => {})
  const received: string[] = []
  client.reviewChanged.Connect((mode, page) => received.push(`${mode}:${page.next}`))
  await client.sync()
  let serial = 0
  h.handlers.track = () => {
    if (++serial === 1) client.track("working")
    return { rows: [], errors: [], next: String(serial), more: serial === 2, complete: true, reset: serial === 2 }
  }
  client.track("all")
  await h.flush()
  expect(received).toEqual(["working:2", "working:3"])
  h.reviewChanged.Fire({ revision: "1000" })
  await h.flush()
  h.connected.Fire(true)
  await h.flush()
  client.track("working", true)
  await h.flush()
  await timers.at(-1)!()
  await h.flush()
  const reads = h.calls.filter(c => c.method === "track").map(c => c.input)
  expect(new Set(reads.map(r => r.clientId)).size).toBe(1)
  expect(reads.map(r => r.after)).toEqual([undefined, undefined, "2", "3", undefined, undefined, "6"])
  expect(reads.filter(r => r.refresh)).toHaveLength(1)
})

test("composer stays editable during startup and posts to the board without a session", async () => {
  const h = host()
  Object.assign(h.ctx.GetService("Sessions"), { Routed: () => null, List: () => [] })
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  const initial = board()("threadComposer")
  expect(initial.disabled).toBe(false)
  initial.editor.SetText("local draft")
  expect(h.values.drafts.new.body).toBe("local draft")
  expect(board()("threadComposer").renderedText).toBe("local draft")
  await h.flush()
  h.handlers.create = () => h.handlers.get({ issueId: "i0" })
  const ready = board()("threadComposer")
  expect(ready.disabled).toBe(false)
  ready.onSubmit({ text: ready.renderedText })
  await h.flush()
  const creates = h.calls.filter(c => c.method === "create")
  expect(creates).toHaveLength(1)
  expect(creates[0].input).toEqual({ body: "local draft", requestId: "1" })
  expect(h.calls.some(c => c.method === "claimDelivery")).toBe(false)
})

test("native threads keep independent drafts and reuse request IDs until accepted", async () => {
  const h = host()
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  const top = board()("threadComposer").editor
  top.SetText("top draft")
  board()("Reply").onPress()
  await h.flush()
  expect(board()("composer:new").editor).toBe(top)
  const first = board()("composer:i0")
  first.editor.SetText("draft")
  expect(board()("composer:i0").renderedText).toBe("draft")
  expect(board()("issue:i1").messages[0].text).toBe("Second")
  expect(board()("field")).toBeDefined()
  expect(first.selector.options[0]).toEqual({ id: "board", label: "Workboard only" })
  expect(first.selector.value).toBe(JSON.stringify(["local", "s"]))
  board()("Collapse").onPress()
  expect(board()("threadComposer", 1)).toBeUndefined()
  board()("Reply", 1).onPress()
  await h.flush()
  const other = board()("composer:i1")
  expect(other.editor.Text()).toBe("")
  other.editor.SetText("other")
  const accept = h.handlers.reply
  h.handlers.reply = () => undefined
  other.onSubmit({ text: "other" })
  await h.flush()
  expect(h.values.drafts.i1.body).toBe("other")
  h.handlers.reply = accept
  board()("composer:i1").onSubmit({ text: "other" })
  await h.flush()
  expect(h.calls.filter(c => c.method === "reply").map(c => c.input.requestId)).toEqual(["1", "1"])
  expect(other.editor.Text()).toBe("")
  expect(h.values.drafts.i0.body).toBe("draft")
  expect(h.render("board", 300)("composer:new").renderedText).toBe("top draft")
  expect(board()("issue:i1").messages[0].role).toBe("user")
  expect(board()("thread", 2)).toMatchObject({ presentation: "content", messages: [{ role: "assistant", text: "other" }] })
  expect(board()("replies:i1").borderWidth).toBe(1)
  board()("Collapse").onPress()
  board()("Reply").onPress()
  await h.flush()
  expect(board()("composer:i0").editor.Text()).toBe("draft")
})

const segments = [{ row: 1, start: 2, end: 5 }, { row: 2, start: 0, end: 1 }]
test("native ranges preserve UTF-16 columns and descending mixed-side line numbers", () => {
  const rows = lines("@@ -10,1 +3,1 @@\n-😀old\n+新new")
  const { selectionAnchor, locateAnchor } = require("./selection.ts")
  const metadata = lines("diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y")
  const mixed = selectionAnchor({}, metadata, [{ row: 1, start: 3, end: 11 }, { row: 2, start: 0, end: 1 }])
  expect(mixed.segments[0]).toMatchObject({ side: "meta", line: 1 })
  expect(locateAnchor(mixed, {}, metadata).positions[1].row).toBe(2)
  const anchor = selectionAnchor({ providerId: "p", repositoryId: "r", worktreeId: "w", path: "a", mode: "all",
    baseRevision: null, headRevision: null, snapshotId: "s" }, rows, segments)
  expect(selectionAnchor({}, rows, [{ row: 1, start: 1, end: 5 }])).toBeNull()
  expect(() => selectionAnchor({}, rows, Array(501).fill(segments[0]))).toThrow("500")
  expect(() => selectionAnchor({}, lines(`@@ -0,0 +1 @@\n+${"x".repeat(16001)}`), [{ row: 1, start: 0, end: 16001 }])).toThrow("16,000")
  expect(anchor).toMatchObject({ startLine: 10, endLine: 3, startColumn: 2, endColumn: 1, excerpt: "old\n新" })
  expect(anchor?.segments?.map((s: import("../shared/types.ts").AnchorSegment) => s.side)).toEqual(["old", "new"])
})

test("review lazily loads a selected file, captures mixed sides, and offers attributed sessions in stable order", async () => {
  const h = host()
  const history = [{ server: "peer", sessionId: "s" }, { server: "local", sessionId: "s" }]
  h.handlers.links = () => ({ worktreeId: "w", sessions: history })
  h.handlers.providers = () => ({ providerIds: ["git"] })
  const provider = { id: "git", modes: ["working"] }
  h.handlers.worktrees = () => ({ worktrees: [
    { worktreeId: "missing", root: "/project", availability: "missing" },
    { worktreeId: "w", root: "/other", availability: "available", repositoryId: "r", provider },
  ] })
  h.handlers.resolve = () => ({ comparisonId: "c", snapshotId: "v", mode: "working", headRevision: null, baseRevision: null })
  h.handlers.files = () => ({ files: [{ path: "test.ts", status: "modified" }] })
  let expired = true
  h.handlers.diff = () => {
    if (expired) {
      expired = false
      return { failure: { type: "workboard.error", message: "Expired", data: { code: "COMPARISON_STALE" } } }
    }
    return { patch: "@@ -10,1 +3,1 @@\n-😀old\n+新new" }
  }
  const requests: string[] = []
  h.handlers.http = (method: string, path: string, _: unknown, opts: any) => {
    requests.push(`${method} ${opts.server}${path}`)
    if (path === "/api/session/s") return { ok: true, json: { data: { id: "s", title: "Task" } } }
    const second = path.includes("cursor=")
    return { ok: true, json: { data: [{ id: second ? "archived" : "s", title: second ? "Older" : "Task", time: { archived: second ? 5 : null }, location: { directory: "/tmp" } }], cursor: { next: second ? null : "a/b" } } }
  }
  require("./window.ts").setup(h.ctx)
  const review = () => h.render("review")
  review()
  await h.flush()
  review()
  await h.flush()
  expect(review()("Select a file to review")).toBeDefined()
  expect(h.calls.some(c => c.method === "resolve")).toBe(false)
  expect(review()("mode:working").instantChanges).toBe(true)
  expect(review()(JSON.stringify(["w"])).instantChanges).toBe(true)
  review()(JSON.stringify(["w"])).onPress()
  review()
  await h.flush()
  review()(JSON.stringify(["w", "file", "test.ts"])).onPress()
  await h.flush()
  expect(h.calls.find(c => c.method === "resolve").input.worktreeId).toBe("w")
  expect(h.calls.filter(c => c.method === "resolve")).toHaveLength(2)
  expect(review()("select")).toBeUndefined()
  expect(review()("selectableDiff").rows[1].text).toBe("😀old")
  for (const [key, direction] of [["review-inspector", "col"], ["inspector-header", "row"]])
    expect(review()(key)).toMatchObject({ direction, instantChanges: true, hoverTransition: "instant", enter: "none", exit: "none", layout: false })
  const key = review()("selectableDiff").key
  for (const end of [2, 3, 4]) {
    review()("selectableDiff").onSelect({ selectionSource: "keyboard", segments: [{ row: 1, start: 0, end }] })
    await h.flush()
    expect(review()("threadComposer").dock).toBe(false)
    expect(review()("threadComposer").editor.focused).toBe(false)
    expect(review()("selectableDiff").key).toBe(key)
    expect(review()("selectableDiff").highlights[0]).toMatchObject({ row: 1, start: 0, end })
  }
  const previous = review()("focus-draft")
  const range = [{ row: 1, start: 0, end: 4 }]
  const pointerEditor = review()("threadComposer").editor
  review()("selectableDiff").onSelect({ selectionSource: "pointer", segments: range })
  review()("selectableDiff").onSelect({ selectionSource: "keyboard", segments: range })
  await h.flush()
  expect(pointerEditor.focused).toBe(false)
  review()("selectableDiff").onSelect({ selectionSource: "pointer", segments: range })
  expect(pointerEditor.focused).toBe(false)
  review()("selectableDiff").onSelect({ selectionSource: "programmatic", segments: [] })
  review()("selectableDiff").onSelect({ selectionSource: "programmatic", segments })
  await h.flush()
  expect(review()("threadComposer").editor).toBe(pointerEditor)
  expect(pointerEditor.focused).toBe(true)
  expect(review()("selectableDiff").highlights[0]).toMatchObject(range[0])
  review()("selectableDiff").onSelect({ segments })
  await h.flush()
  const selected = review()("selectableDiff")
  expect(selected.rows[2].after).toBeUndefined()
  expect(selected.keepVisibleRange).toEqual({ key: selected.highlights[0].group, startRow: 1, endRow: 2, activeRow: 2 })
  expect(review()("threadComposer").key).toBe(`composer:${selected.keepVisibleRange.key}`)
  expect(review()("threadComposer", 1)).toBeUndefined()
  previous.onPress()
  expect(review()("threadComposer").editor.focused).toBe(false)
  review()("focus-draft").onPress()
  expect(review()("threadComposer").editor.focused).toBe(true)
  expect(review()("selectableDiff").highlights[0]).toMatchObject({ ...segments[0], kind: "draft" })
  await h.flush()
  const picker = review()("threadComposer")
  const options = picker.selector.options
  expect(picker.selector.value).toBe(options[0].id)
  expect(options[0].group).toBe("Worktree sessions")
  expect(options.at(-1).id).toBe("board")
  const count = h.calls.length
  picker.onSelect({ value: options[3].id })
  await h.flush()
  expect(h.calls).toHaveLength(count)
  expect(requests).toContain("GET peer/api/session?limit=100&cursor=a%2Fb")
  expect(options.slice(0, -1).map((o: any) => JSON.parse(o.id))).toEqual([["peer", "s"], ["local", "s"], ["local", "archived"], ["peer", "archived"]])
  expect(options[3].label).toContain("archived")
  const editor = review()("threadComposer").editor
  editor.SetText("explain")
  expect(review()("threadComposer").renderedText).toBe("explain")
  review()("threadComposer").onDismiss()
  expect(review()("threadComposer")).toBeUndefined()
  expect(review()("selectableDiff").keepVisibleRange).toBeUndefined()
  const saved = structuredClone(h.values.drafts)
  for (const width of [900, 420]) {
    const panel = h.render("review", width)
    expect(panel("select")).toBeUndefined()
    expect(panel("mode:working").selected).toBe(true)
    expect(panel("mode:branch").disabled).toBe(true)
  }
  review()("selectableDiff").onSelect({ segments: [{ row: 1, start: 0, end: 2 }] })
  expect(review()("threadComposer").editor.Text()).toBe("")
  expect(review()("select")).toBeUndefined()
  expect(h.values.drafts).toEqual(saved)
  review()("selectableDiff").onSelect({ segments })
  await h.flush()
  expect(review()("threadComposer").selector.value).toBe(options[3].id)
  expect(review()("threadComposer").editor.Text()).toBe("explain")
  h.routed.Fire({ serverId: "another", id: "unrelated" })
  h.handlers.create = (input: any) => ({ ...h.handlers.get({ issueId: "i0" }), anchor: input.anchor })
  review()("threadComposer").onSubmit({ text: "explain" })
  await h.flush()
  expect(h.calls.find(c => c.method === "create").input).toMatchObject({
    worktreeId: "w", target: { server: "peer", sessionId: "archived" }, source: { server: "another", sessionId: "unrelated" },
    anchor: { startLine: 10, endLine: 3, excerpt: "old\n新" },
  })
})

test("independent providers share a branch and filenames without sharing comparisons, actions or anchors", async () => {
  const h = host()
  const trees = ["first", "second"].map((id, i) => ({ repositoryId: "repo", worktreeId: `${id}:repo:one`, name: id, root: `/${id}`, branch: "main",
    provider: { id, name: id, modes: ["all"], versions: [1], capabilities: { comparisonModes: i ? ["branch", "all"] : ["all"],
      contextExpansion: !!i, fileActions: !!i, untrackedFiles: true, renames: true, immutableSnapshots: false } } }))
  h.handlers.providers = () => ({ providerIds: trees.map(t => t.provider.id) })
  h.handlers.worktrees = ({ providerId }: any) => ({ worktrees: trees.filter(t => t.provider.id === providerId) })
  h.handlers.resolve = ({ worktreeId, mode }: any) => ({ comparisonId: `${worktreeId}:${mode}`, mode, snapshotId: "v", baseRevision: null, headRevision: null })
  h.handlers.files = () => ({ files: [{ path: "test.ts", status: "modified" }] })
  h.handlers.diff = ({ context }: any) => ({ patch: context === 3 ? "@@ -5,1 +5,1 @@\n-x\n+y" : "@@ -4,3 +4,3 @@\n before\n-x\n+y\n after" })
  h.handlers.inspect = () => ({ canDiscard: true })
  h.handlers.menu = () => "discard"
  h.handlers.prepareDiscard = () => ({ token: "one-use", paths: ["test.ts"], description: "Restore test.ts", commands: ["display only"], expiresAt: 200 })
  h.handlers.discard = () => ({ discarded: true })
  require("./window.ts").setup(h.ctx)
  const review = () => h.render("review")
  await h.flush()
  review()
  await h.flush()
  for (const root of trees) {
    review()(JSON.stringify([root.worktreeId])).onPress()
    review()
    await h.flush()
    review()(JSON.stringify([root.worktreeId, "file", "test.ts"])).onPress()
    await h.flush()
    expect(review()("selectableDiff").key).toContain(root.worktreeId)
  }
  expect(h.calls.filter(c => c.method === "diff").map(c => [c.input.comparisonId, c.input.context])).toEqual([
    ["first:repo:one:all", 3], ["second:repo:one:all", 3], ["second:repo:one:all", 4],
  ])
  review()("selectableDiff").onSelect({ segments: [{ row: 2, start: 0, end: 1 }], selectionSource: "pointer" })
  await h.flush()
  const draft = review()("threadComposer")
  draft.editor.SetText("preserve this editor")
  const expand = review()("↑ Expand above · 30 lines")
  expect(expand.role).toBe("button")
  expect(expand.focusable).toBe(true)
  expand.onPress()
  await h.flush()
  expect(review()("threadComposer").editor).toBe(draft.editor)
  expect(review()("threadComposer").renderedText).toBe("preserve this editor")
  expect(review()("selectableDiff").highlights).toHaveLength(1)
  review()("threadComposer").onDismiss({ keyName: "Escape" })
  expect(review()("threadComposer")).toBeUndefined()
  expect(h.calls.filter(c => c.method === "diff").at(-1).input.context).toBe(34)
  const menu = () => review()(JSON.stringify([trees[1].worktreeId, "file", "test.ts"])).onContextMenu()
  menu()
  await h.flush()
  expect(h.values.modal).toBe("discard")
  expect(h.render("discard")("display only")).toBeDefined()
  expect(h.render("discard")("Cancel").autofocus).toBe(true)
  expect(h.panels.discard.canDismiss()).toBe(true)
  h.panels.discard.onDismiss()
  expect(h.panels.discard.render()).toBeNull()
  menu()
  await h.flush()
  h.render("discard")("Cancel").onPress()
  expect(h.calls.some(c => c.method === "discard")).toBe(false)
  menu()
  await h.flush()
  const confirm = h.render("discard")("Discard changes")
  const cancel = h.render("discard")("Cancel")
  confirm.onPress()
  expect(h.panels.discard.canDismiss()).toBe(false)
  cancel.onPress()
  expect(h.values.modal).toBe("discard")
  expect(h.render("discard")("Cancel").disabled).toBe(true)
  confirm.onPress()
  await h.flush()
  expect(h.values.modal).toBe("")
  expect(h.panels.discard.canDismiss()).toBe(true)
  expect(h.calls.filter(c => c.method === "discard").map(c => c.input)).toEqual([
    { worktreeId: trees[1].worktreeId, repositoryId: "repo", path: "test.ts", token: "one-use", confirmed: true },
  ])
  review()("mode:branch").onPress()
  await h.flush()
  review()
  await h.flush()
  expect(h.calls.filter(c => c.method === "resolve" && c.input.mode === "branch").map(c => c.input.worktreeId)).toEqual([trees[1].worktreeId])
  expect(review()("selectableDiff")).toBeUndefined()
})

test("winning delivery claim alone dispatches the frozen prompt; retry never creates another post", async () => {
  const h = host()
  const delivery = { target: { server: "peer", sessionId: "s/1" }, state: "pending", promptId: "msg_stable" }
  const issue = h.handlers.get({ issueId: "i0" })
  h.handlers.create = () => { issue.root.delivery = delivery; return issue }
  h.handlers.claimDelivery = () => ({ claimed: true, delivery, text: "Frozen context" })
  h.handlers.finishDelivery = ({ state }: any) => { delivery.state = state; return delivery }
  const posts: any[] = []
  h.handlers.http = (...args: any[]) => {
    if (args[0] === "GET") return { ok: true, json: { data: [] } }
    posts.push(args)
    return posts.length === 1 ? { ok: false, status: 400 } : { ok: true, json: { data: { id: "msg_stable", sessionID: "s/1" } } }
  }
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  h.routed.Fire({ serverId: "peer", id: "s/1" })
  h.routed.Fire(undefined)
  const composer = board()("threadComposer")
  composer.editor.SetText("body")
  composer.onSubmit({ text: "body" })
  await h.flush()
  expect(h.calls.find(c => c.method === "create").input.target).toEqual(delivery.target)
  expect(delivery.state).toBe("failed")
  h.handlers.claimDelivery = () => ({ claimed: false, delivery })
  board()("Retry delivery").onPress()
  await h.flush()
  expect(posts).toHaveLength(1)
  h.handlers.claimDelivery = () => ({ claimed: true, delivery, text: "Frozen context" })
  board()("Retry delivery").onPress()
  await h.flush()
  expect(delivery.state).toBe("sent")
  expect(posts[0]).toEqual(["POST", "/api/session/s%2F1/prompt", { id: "msg_stable", text: "Frozen context", delivery: "queue", resume: true }, { server: "peer" }])
  expect(posts[1]).toEqual(posts[0])
  expect(h.calls.filter(c => c.method === "create")).toHaveLength(1)
  expect(new Set(h.calls.filter(c => c.method === "claimDelivery").map(c => c.input.requestId)).size).toBe(3)
})

test("attachment-only roots and replies dispatch exact frozen files, retain failed drafts and reuse uploads", async () => {
  const h = host()
  const issue = h.handlers.get({ issueId: "i0" })
  const target = { server: "local", sessionId: "s" }
  const posts: any[] = []
  const metadata = new Map<string, any>()
  const messages = new Map<string, any>()
  const claims = new Set<string>()
  const image = { id: "photo", name: "example.png", mime: "image/png", dataUrl: "data:image/png;base64,iVBORw==" }
  const text = { id: "note", name: "example.txt", mime: "text/plain", dataUrl: "data:text/plain;base64,SGk=" }
  h.handlers.uploadAttachment = (input: any) => {
    const id = `att_${input.requestId}`
    const file = { id, ...input, sha256: "checksum" }
    metadata.set(id, file)
    return file
  }
  h.handlers.readAttachment = ({ id }: any) => metadata.get(id)
  let fail = true
  h.handlers.create = h.handlers.reply = (input: any) => {
    if (fail) { fail = false; return undefined }
    const id = input.issueId ? "reply" : "root"
    const message = { id, author: { kind: "user" }, body: input.body, attachments: input.attachmentIds.map((key: string) => metadata.get(key)),
      delivery: { state: "pending", target, promptId: `msg_${id}`, updatedAt: 1 } }
    if (input.issueId) issue.replies.push(message)
    else issue.root = message
    messages.set(id, message)
    return issue
  }
  h.handlers.claimDelivery = ({ messageId }: any) => {
    const { delivery, attachments } = messages.get(messageId)
    if (claims.has(messageId)) return { claimed: false, delivery }
    claims.add(messageId)
    return { claimed: true, delivery, text: `frozen ${messageId}`, files: attachments.map((f: any) => ({ name: f.name, uri: `data:${f.mime};base64,${f.base64}` })) }
  }
  h.handlers.finishDelivery = ({ messageId, state }: any) => Object.assign(messages.get(messageId).delivery, { state, updatedAt: 2 })
  h.handlers.http = (...args: any[]) => {
    if (args[0] === "GET") return { ok: true, json: { data: [] } }
    posts.push(args)
    return { ok: true, json: { data: { id: args[2].id, sessionID: "s" } } }
  }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  const board = () => h.render("board", 320)
  for (const [index, attachment] of [image, text].entries()) {
    const form = () => board()(index ? "composer:i0" : "composer:new")
    form().onAttachmentsChange({ attachments: [image, text] })
    form().onAttachmentsChange({ attachments: [attachment] })
    expect(form().attachments).toHaveLength(1)
    form().onSubmit({ text: "", attachments: [attachment] })
    await h.flush()
    if (!index) {
      expect(form().attachments[0].uploaded).toBeDefined()
      form().onSubmit({ text: "", attachments: [attachment] })
      await h.flush()
    }
    expect(form().attachments).toEqual([])
    const kind = index ? "reply" : "root"
    expect(posts[index]).toEqual(["POST", "/api/session/s/prompt", { id: `msg_${kind}`, text: `frozen ${kind}`,
      files: [{ name: attachment.name, uri: attachment.dataUrl }], delivery: "queue", resume: true }, { server: "local" }])
    await h.flush()
    expect(board()(index ? "reply:reply" : "issue:i0").messages[0].attachments[0].dataUrl).toBe(attachment.dataUrl)
  }
  expect(posts).toHaveLength(2)
  expect(h.calls.filter(c => c.method === "uploadAttachment")).toHaveLength(2)
  const creates = h.calls.filter(c => c.method === "create")
  expect(creates[0].input).toEqual(creates[1].input)
})

test("startup catches up local history without opening a panel or attributing a remote session", async () => {
  const h = host()
  h.handlers.http = (method: string, path: string, _: unknown, options: any) => {
    expect([method, options]).toEqual(["GET", { server: "local" }])
    if (path === "/api/session?limit=100") return { ok: true, json: { data: [{ id: "fork", time: { created: 3 } }], cursor: { next: "p/2" } } }
    if (path.endsWith("cursor=p%2F2")) return { ok: true, json: { data: [{ id: "plain", time: { created: 2 } }] } }
    return { ok: true, json: { data: path.includes("/fork/") ? [1, 4].map(created => ({ type: "location-switched", id: `move${created}`, time: { created } })) : [] } }
  }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  h.lifecycle.Fire({ serverId: "remote", data: { sessionID: "ignore" } })
  h.lifecycle.Fire({ serverId: "local", data: { sessionID: "live" } })
  await h.flush()
  expect(h.calls.filter(c => c.method === "observeHistory").map(c => c.input)).toEqual([
    { sessionId: "fork", messageIds: ["move4"] }, { sessionId: "plain", messageIds: [] }, { sessionId: "live", messageIds: [] },
  ])
})

test("an ambiguous session response cannot offer a second dispatch", async () => {
  const h = host()
  const issue = h.handlers.get({ issueId: "i0" })
  const delivery = { target: { server: "local", sessionId: "s" }, state: "pending", promptId: "msg_original" }
  h.handlers.create = () => { issue.root.delivery = delivery; return issue }
  h.handlers.claimDelivery = () => ({ claimed: true, delivery, text: "frozen" })
  h.handlers.finishDelivery = ({ state }: any) => { delivery.state = state; return delivery }
  h.handlers.http = () => ({ ok: true, json: { data: { id: "msg_original", sessionID: "another" } } })
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  const composer = board()("threadComposer")
  composer.editor.SetText("body")
  composer.onSubmit({ text: "body" })
  await h.flush()
  expect(delivery.state).toBe("unknown")
  expect(board()("Retry delivery")).toBeUndefined()
  const lookups: string[] = []
  h.handlers.http = (method: string, path: string, body: unknown, options: any) => {
    expect([method, body, options]).toEqual(["GET", undefined, { server: "local" }])
    lookups.push(path)
    const data = path.endsWith("inbox") ? [{ type: "user", id: "msg_original", sessionID: "wrong" }] : { id: "msg_original", type: "assistant" }
    return { ok: true, json: { data } }
  }
  board()("Check delivery").onPress()
  await h.flush()
  expect(lookups).toEqual(["/api/session/s/inbox", "/api/session/s/message/msg_original"])
  expect(h.calls.some(c => c.method === "reconcileDelivery")).toBe(false)
  expect(delivery.state).toBe("unknown")
  h.handlers.http = (_: string, path: string) => path.endsWith("inbox")
    ? { ok: false } : { ok: true, json: { data: { id: "msg_original", type: "user" } } }
  h.handlers.reconcileDelivery = () => { delivery.state = "sent"; return delivery }
  board()("Check delivery").onPress()
  await h.flush()
  expect(h.calls.find(c => c.method === "reconcileDelivery").input).toEqual({
    issueId: "i0", messageId: "m0", target: delivery.target, promptId: delivery.promptId,
  })
  expect(delivery.state).toBe("sent")
  expect(h.calls.filter(c => c.method === "claimDelivery")).toHaveLength(1)
})

test("remap-only journal movement refreshes open threads, search and feed at the same issue version", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  let seq = 1
  const issue = { id: "review", version: 1, root: { id: "root" }, replies: [], worktreeId: "native" }
  h.handlers.list = () => ({ issues: [issue], seq })
  h.handlers.get = () => issue
  h.handlers.changes = ({ after }: any) => ({ changes: after < seq ? [{ seq, issueId: issue.id, version: 1 }] : [], next: seq, hasMore: false })
  await client.sync()
  await client.load(issue.id)
  client.find("review")
  await h.flush()
  issue.worktreeId = "qualified"
  seq++
  h.changed.Fire()
  await h.flush()
  expect(client.threads.get(issue.id)?.worktreeId).toBe("qualified")
  expect(client.feed.issues[0].worktreeId).toBe("qualified")
  expect(client.search.results[0].worktreeId).toBe("qualified")
})

test("disconnect hints probe local availability, repair unchanged versions and discard late reads", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  const issue = h.handlers.get({ issueId: "i0" })
  issue.root.delivery = { state: "sending", updatedAt: 1 }
  client.visible.set("board", "i0")
  await client.load("i0")
  let release!: () => void
  const late = structuredClone(issue)
  const get = h.handlers.get
  h.handlers.get = () => new Promise(resolve => { release = () => resolve(late) })
  const older = client.load("i0")
  h.handlers.get = get
  issue.root.delivery = { state: "failed", updatedAt: 1 }
  h.connected.Fire(false)
  expect(client.feed.ready).toBe(true)
  await h.flush()
  release()
  await older
  expect(client.threads.get("i0")?.root.delivery?.state).toBe("failed")
  issue.root.delivery = { state: "sent", updatedAt: 3 }
  ;(h.ctx.GetService("Servers").Changed as any).Fire()
  await h.flush()
  client.remember(late)
  expect(client.threads.get("i0")?.root.delivery?.state).toBe("sent")
  expect(h.calls.filter(c => c.method === "storageInfo")).toHaveLength(3)
})

test("an unavailable first attribution stays selected until explicitly changed", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  const sessions = require("./sessions.ts").sessionsFor(h.ctx, client, () => {})
  const history = ["gone", "available", "other"].map(sessionId => ({ sessionId, server: "peer" }))
  h.handlers.links = () => ({ sessions: history })
  h.handlers.http = (_: string, path: string) => path.endsWith("gone") ? { ok: false, status: 404 }
    : { ok: true, json: { data: { id: path.split("/").at(-1) } } }
  sessions.observe("w")
  await h.flush()
  expect(sessions.destination("w")).toEqual(history[0])
  expect(sessions.blocked("w", history[0], false)).toContain("unavailable")
  expect(sessions.destination("w", history[1])).toEqual(history[1])
  expect(sessions.destination("w", history[0])).toEqual(history[0])
  expect(sessions.label(history[0])).toContain("deleted")
  h.handlers.http = () => ({ ok: false, status: 0 })
  h.linksChanged.Fire({ data: { worktreeId: "w" } })
  await h.flush()
  expect(sessions.destination("w")).toEqual(history[0])
  expect(sessions.destination("w", history[1])).toEqual(history[1])
})

test("confirmed remote inbox delivery uses exact scoped session and skips message lookup", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  const sessions = require("./sessions.ts").sessionsFor(h.ctx, client, () => {})
  const target = { server: "peer", sessionId: "s/1" }
  const delivery = { promptId: "msg_a", target, state: "unknown" }
  const requests: any[] = []
  h.handlers.http = (...args: any[]) => {
    requests.push(args)
    return { ok: true, json: { data: [{ id: delivery.promptId, sessionID: target.sessionId, type: "user" }] } }
  }
  h.handlers.reconcileDelivery = () => ({ ...delivery, state: "sent" })
  await sessions.checkDelivery("i0", "m0", delivery)
  expect(requests).toEqual([["GET", "/api/session/s%2F1/inbox", undefined, { server: "peer" }]])
  expect(h.calls.filter(c => c.method === "reconcileDelivery")).toHaveLength(1)
})

test("version conflicts reload the thread without resubmitting status or dropping the reply draft", async () => {
  const h = host()
  h.handlers.setStatus = () => ({ failure: { type: "version_conflict", message: "Concurrent edit" } })
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  board()("Reply").onPress()
  await h.flush()
  board()("composer:i0").editor.SetText("preserve me")
  board()("Resolve").onPress()
  await h.flush()
  expect(h.calls.filter(c => c.method === "setStatus")).toHaveLength(1)
  expect(h.calls.filter(c => c.method === "get")).toHaveLength(2)
  expect(board()("composer:i0").editor.Text()).toBe("preserve me")
})

test("scoped recovery coalesces stale reports and preserves the track cursor across concurrent signals", async () => {
  const h = host()
  const timers: Function[] = []
  Object.assign(task, { delay: (_: number, run: Function) => timers.push(run) })
  h.handlers.storageInfo = () => ({ pluginDataDir: directory, tracking: true, scopedRecovery: true })
  const client = connect(h.ctx, () => {})
  await client.sync()
  const stale = { worktreeId: "w", comparisonId: "retired" }
  let count = 0
  h.handlers.track = () => {
    if (!count++) {
      client.track("all", false, stale)
      client.track("all", false, stale)
      h.reviewChanged.Fire({ revision: "2" })
    }
    return { rows: [], errors: [], next: String(count), more: false, complete: true, reset: count === 1 }
  }
  client.track("all")
  await h.flush()
  const calls = h.calls.filter(c => c.method === "track")
  expect(calls).toHaveLength(2)
  expect(calls[1].input).toMatchObject({ stale, after: "1", refresh: false })
})
