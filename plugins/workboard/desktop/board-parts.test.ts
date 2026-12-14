import { expect, mock, test } from "bun:test"
import { attachments } from "./attachments.ts"
import { trackHistory } from "./history.ts"

const ui = Object.fromEntries(["row", "col", "button", "text", "select", "field", "virtualList", "thread", "threadComposer", "rich",
  "icon", "iconButton", "divider", "frame", "box", "spacer", "selectableDiff"].map(type => [type, (props: any, children: any[]) =>
    ({ type, children, props: type === "threadComposer" ? { ...props, renderedText: props.editor.Text() } : props })]))
mock.module("@opencode/ui", () => ui)

function signal() {
  const callbacks: Function[] = []
  return { Connect: (cb: Function) => callbacks.push(cb), Fire: (...args: any[]) => callbacks.forEach(cb => cb(...args)), Version: () => 1 }
}

function host(drafts: any = {}) {
  const jobs: Function[] = []
  const enqueue = (fn: Function) => jobs.push(fn)
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue, delay: (_: number, fn: Function) => enqueue(fn) } })
  async function flush() { while (jobs.length) await jobs.shift()!() }
  const values: any = { drafts }
  const calls: any[] = []
  const rpc: Record<string, Function> = {
    storageInfo: () => ({ pluginDataDir: "/data" }), list: () => ({ issues: [], seq: 0 }), changes: ({ after }: any) => ({ changes: [], next: after }),
  }
  const services: any = {
    Server: { Connected: signal(), OnEvent: signal, EncodeUri: encodeURIComponent, RequestAsync: async () => ({ ok: true, json: { data: [] } }),
      RpcAsync: async (_: string, method: string, input: any) => {
        calls.push({ method, input })
        return { ok: true, json: { output: rpc[method](input) } }
      } },
    App: { PluginDataDir: () => "/data" }, Layout: { OpenPanel() {}, ScrollGet: (key: string) => values[key] ?? null,
      ScrollSet: (key: string, value: number) => { values[key] = value } }, I18n: { Date: () => "today" },
    Sessions: { Routed: () => undefined, RoutedChanged: signal(), Changed: signal(), List: () => [], Get: () => undefined },
    Servers: { Changed: signal(), List: () => [] }, System: { RandomId: () => crypto.randomUUID() }, Composer: { FocusChanged: signal() },
    Store: { Value(name: string, initial: any) {
      values[name] ??= initial
      const Changed = signal()
      return { Get: () => structuredClone(values[name]), Set: (v: any) => { values[name] = structuredClone(v); Changed.Fire(v) }, Changed }
    } },
  }
  let board: any, review: any
  const ctx: any = {
    GetService: (name: string) => services[name], CreateSignal: signal, AddCommand() {}, AddDialog() {},
    AddPanel(spec: any) { if (spec.id === "board") board = spec; else if (spec.id === "review") review = spec },
    CreateEditor(text: string) {
      const Changed = signal()
      return { Text: () => text, Changed, SetText(next: string) { text = next; Changed.Fire(next) } }
    },
  }
  function render(width = 320) { return board.render({}, { width }) }
  function find(label: string, panel = board) {
    const nodes: any[] = []
    function walk(node: any) {
      if (!node) return
      nodes.push(node)
      if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(panel.render({}, { width: 320, height: 760 }))
    return nodes.find(n => n.type === label || n.props.text === label || n.props === label || n.props.key === label)?.props
  }
  return { ctx, rpc, calls, flush, values, find, services, render, focus: () => board.onFocus({}), inReview: (key: string) => find(key, review) }
}

test("Board keeps a single scrolling feed with the reply history attached to its root", async () => {
  const h = host()
  const author = { kind: "user" }
  const issues = [1, 2, 3].map(number => ({ id: `i${number}`, number, status: "open", statusBy: author, statusAt: 1,
    root: { id: `m${number}`, body: `Root ${number}`, author, createdAt: 1 }, replyCount: 0, version: 1 }))
  h.rpc.list = () => ({ issues, seq: 3 })
  h.rpc.get = () => ({ ...issues[0], replies: [1, 2].map(n => ({ id: `r${n}`, author, body: `Answer ${n}`, createdAt: n + 1 })) })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  h.find("Reply").onPress()
  expect(h.find("replies:i1")).toMatchObject({ border: "border-base", corners: [0, 0, 12, 12] })
  expect(h.find("Loading discussion…")).toBeDefined()
  await h.flush()
  expect(h.find("Loading discussion…")).toBeUndefined()
  expect(h.find("replies:i1")).toMatchObject({ border: "border-base", corners: [0, 0, 12, 12] })
  function flatten(node: any): any[] { return [node, ...(Array.isArray(node.children) ? node.children.flatMap(flatten) : [])] }
  for (const width of [310, 960]) {
    const nodes = flatten(h.render(width))
    const scroll = nodes.filter(node => node.props.scrollY)
    expect(scroll).toHaveLength(1)
    expect(scroll[0].children.map((n: any) => n.props.key)).toEqual(["i1", "i2", "i3"])
    const column = nodes.find(node => node.children?.includes(scroll[0]))
    expect(column.children.at(-1).props).toMatchObject({ key: "board-send", w: "full", raise: true, shrink: false })
    expect(column.children.at(-1).props.fill).toBeUndefined()
    expect(nodes.filter(n => n.type === "threadComposer").map(n => [n.props.key, n.props.dock])).toEqual([["composer:i1", false], ["composer:new", false]])
    const messages = nodes.filter(n => n.type === "thread")
    expect(messages.every(n => n.props.presentation === "content")).toBe(true)
    expect(messages.flatMap(n => n.props.messages.map((m: any) => m.id))).toEqual(["m1", "r1", "r2", "m2", "m3"])
    expect(messages.map(n => n.props.copyMenu)).toEqual([
      { text: "Root 1", createdAt: 1 }, { text: "Answer 1", createdAt: 2 }, { text: "Answer 2", createdAt: 3 },
      { text: "Root 2", createdAt: 1 }, { text: "Root 3", createdAt: 1 },
    ])
  }
})

test("Board interleaves repeated transitions and replies by issue version when timestamps tie", async () => {
  const h = host()
  h.services.I18n.Date = (time: number) => `time ${time}`
  const author = { kind: "user", name: "Sam" }
  const agent = { kind: "agent", agent: "Reviewer", sessionId: "s" }
  const issue = { id: "i", number: 7, version: 8, status: "open", statusBy: author, statusAt: 30, replyCount: 3,
    root: { id: "root", author, body: "Question", sequence: 7, createdAt: 10 },
    replies: [21, 33, 54].map((sequence, i) => ({ id: `r${i}`, author, sequence, createdAt: 20, body: `Answer ${i}` })),
    statusHistory: [
      { version: 1, status: "open", author, createdAt: 10 },
      { version: 3, status: "resolved", author: agent, createdAt: 20 },
      { version: 5, status: "open", author, createdAt: 20 },
      { version: 6, status: "resolved", author: agent, createdAt: 20 },
      { version: 8, status: "open", author, createdAt: 30 },
    ] }
  h.rpc.list = () => ({ issues: [issue], seq: 60 })
  h.rpc.get = () => issue
  require("./window.ts").setup(h.ctx)
  await h.flush()
  h.find("3 replies").onPress()
  await h.flush()
  expect(h.find("History")).toBeUndefined()
  function flatten(node: any): any[] { return [node, ...(Array.isArray(node.children) ? node.children.flatMap(flatten) : [])] }
  const nodes = flatten(h.render())
  expect(nodes.filter(n => n.props.copyMenu).map(n => n.props.copyMenu.text)).toEqual(["Question", "Answer 0", "Answer 1", "Answer 2"])
  expect(nodes.flatMap(n => n.type === "thread" ? [n.props.messages[0].id] :
    n.type === "text" && n.props.includes("this issue") ? [n.props] : [])).toEqual([
    "root", "Sam opened this issue · time 10", "r0", "Reviewer resolved this issue · time 20", "r1",
    "Sam reopened this issue · time 20", "Reviewer resolved this issue · time 20", "r2", "Sam reopened this issue · time 30",
  ])
})

test("Board immediately appends resolve and reopen to a discussion with no replies and keeps the editor", async () => {
  const h = host()
  const author = { kind: "user" }
  let issue = { id: "i", number: 1, version: 1, status: "open", statusBy: author, statusAt: 1, replyCount: 0,
    root: { id: "root", author, body: "Question", createdAt: 1 }, replies: [],
    statusHistory: [{ version: 1, status: "open", author, createdAt: 1 }] }
  h.rpc.list = () => ({ issues: [issue], seq: issue.version })
  h.rpc.get = () => issue
  h.rpc.setStatus = ({ expectedVersion, status }: any) => {
    const version = expectedVersion + 1
    issue = { ...issue, version, status, statusAt: version, statusHistory: [...issue.statusHistory, { version, status, author, createdAt: version }] }
    return issue
  }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  h.find("Reply").onPress()
  await h.flush()
  const editor = h.find("composer:i").editor
  editor.SetText("unsent reply")
  expect(h.find("You opened this issue · today")).toBeDefined()
  h.find("Resolve").onPress()
  await h.flush()
  expect(h.find("You resolved this issue · today")).toBeDefined()
  h.find("Reopen").onPress()
  await h.flush()
  expect(h.find("You reopened this issue · today")).toBeDefined()
  expect(h.find("composer:i").editor).toBe(editor)
  expect(editor.Text()).toBe("unsent reply")
  expect(h.find("History")).toBeUndefined()
})

test("Board renders native previews in the panel pass and progressively exposes older issues", async () => {
  const h = host()
  const issues = Array.from({ length: 41 }, (_, i) => ({ id: `i${i}`, number: i + 1, status: "open", replyCount: 0,
    root: { id: `m${i}`, body: `Question ${i}`, author: { kind: "user" }, createdAt: 1 } }))
  h.rpc.list = ({ cursor }: any) => cursor ? { issues: issues.filter(i => i.number % 2), seq: 41 } :
    { issues: issues.filter(i => !(i.number % 2)).reverse(), next: "next", seq: 41 }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("thread").messages[0].text).toBe("Question 21")
  expect(h.find("thread").presentation).toBe("content")
  expect(h.find("threadComposer").dock).toBe(false)
  expect(h.find("#1 · Open")).toBeUndefined()
  const viewport = h.find("frame")
  viewport.onScroll({ y: 8, maxY: 920 })
  const firstControl = h.find("Show older issues").key
  h.find("Show older issues").onPress()
  const measure = (width: number) => h.render(width).children[0].children[0].children.at(-1).props
  const stale = measure(320)
  const wide = measure(960)
  stale.onScroll({ maxY: 3400 })
  expect(measure(960).key).toBe(wide.key)
  wide.onScroll({ maxY: 3031 })
  wide.onScroll({ maxY: 7000 })
  viewport.onScroll({ y: 0, maxY: 920 })
  expect(h.find("Show older issues").key).not.toBe(firstControl)
  expect(h.find("frame").key).not.toBe(viewport.key)
  expect(h.find("frame")).toMatchObject({ initialScrollY: 3048, stickBottom: true })
  expect(h.find("thread").messages[0].text).toBe("Question 1")
  h.find("frame").onScroll({ y: 0, maxY: 1900 })
  h.find("Show older issues").onPress()
  const measured = measure(320)
  expect(h.find("thread").messages[0].text).toBe("Question 1")
  measured.onScroll({ maxY: 143 })
  expect(h.find("frame").initialScrollY).toBe(120)
  expect(h.find("thread").messages[0].text).toBe("Question 0")
  expect(h.find("#41 · Open")).toBeDefined()
  expect(h.find("Show older issues")).toBeUndefined()
})

test("measured full and partial prepends preserve the first card position without duplicating an expanded editor", async () => {
  const h = host()
  const author = { kind: "user" }
  const issues = Array.from({ length: 67 }, (_, i) => ({ id: `i${i + 1}`, number: i + 1, createdAt: i, status: "open",
    statusBy: author, statusAt: 1, replyCount: 0, version: 1, replies: [], root: { id: `m${i}`, author, createdAt: i,
      body: "Variable height\n".repeat(1 + i % 5) } }))
  h.rpc.list = () => ({ issues, seq: 67 })
  h.rpc.get = () => issues[47]
  require("./window.ts").setup(h.ctx)
  await h.flush()
  const frames = () => h.render(320).children[0].children[0].children.filter((node: any) => node.props.scrollY)
  const height = (node: any) => node.props.h ?? 96 + 17.5 * (Number(node.props.key.slice(1)) % 5)
  const position = (frame: any, id: string) => {
    let y = -frame.props.initialScrollY
    for (const node of frame.children) {
      if (node.props.key === id) return y
      y += height(node) + frame.props.gap
    }
    throw new Error("Missing anchor")
  }
  h.find("Reply").onPress()
  await h.flush()
  const editor = h.find("composer:i48").editor
  editor.SetText("draft")
  for (const [first, count] of [["i48", 40], ["i28", 60], ["i8", 67]] as const) {
    frames()[0].props.onScroll({ y: 0, maxY: 3000 })
    const before = frames()[0]
    h.find("Show older issues").onPress()
    const [visible, probe] = frames()
    expect(visible.props.key).toBe(before.props.key)
    expect(probe.props).toMatchObject({ pin: { left: 0, top: 0, right: 0 }, h: 1, clip: true, opacity: 0 })
    expect(probe.children.map((n: any) => n.props.key)).toEqual(issues.slice(-count, Number(first.slice(1)) - 1).map(i => i.id))
    const total = probe.children.map(height).reduce((a: number, b: number) => a + probe.props.gap + b)
    probe.props.onScroll({ maxY: total - probe.props.h })
    const [after] = frames()
    expect(frames()).toHaveLength(1)
    expect(position(after, first)).toBe(position(before, first))
    expect(h.find("composer:i48").editor).toBe(editor)
    expect(editor.Text()).toBe("draft")
  }
})

test("Board follows the newest end, restores a detached reader, and resets only on navigation", async () => {
  const h = host()
  const issue = (number: number) => ({ id: `i${number}`, number, createdAt: Math.floor(number / 2), updatedAt: number,
    status: "open", statusBy: { kind: "user" }, statusAt: number, replyCount: 0, version: 1, replies: [], root: { id: `m${number}`, body: `Post ${number}`,
      author: { kind: "user" }, createdAt: number } })
  const issues = Array.from({ length: 22 }, (_, i) => issue(i + 1))
  let seq = 1
  h.rpc.list = ({ cursor, query }: any) => {
    const matches = issues.filter(i => !query || i.number % 2).sort((a, b) => b.updatedAt - a.updatedAt)
    return { issues: cursor ? matches.slice(5) : matches.slice(0, 5), next: cursor ? undefined : "older", seq }
  }
  h.rpc.changes = ({ after }: any) => ({ changes: after < seq ? [{ seq }] : [], next: seq })
  h.rpc.get = ({ issueId }: any) => issues.find(i => i.id === issueId)
  h.rpc.create = () => { seq++; const post = issue(25); issues.push(post); return post }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  const feed = () => h.render(960).children[0].children[0].children.find((node: any) => node.props.scrollY)
  const ids = () => feed().children.filter((node: any) => node.type === "col").map((node: any) => node.props.key)
  const refresh = async () => { h.focus(); await h.flush() }
  expect(ids()).toEqual(issues.slice(2).map(i => i.id))
  expect(feed().props.stickBottom).toBe(true)
  expect(feed().props.initialScrollY).toBeUndefined()
  const initial = feed().props
  initial.onScroll({ y: 920, maxY: 920 })
  issues.push(issue(23)); seq++
  await refresh()
  expect(ids().at(-1)).toBe("i23")
  expect(feed().props.initialScrollY).toBeUndefined()
  const before = ids()
  feed().props.onScroll({ y: 308.5, maxY: 920 })
  h.find("composer:new").editor.SetText("root draft")
  h.find("Reply").onPress()
  await h.flush()
  h.find("composer:i4").editor.SetText("inline draft")
  issues[6].updatedAt = 999
  issues[6].replyCount++
  issues.push(issue(24)); seq++
  await refresh()
  feed().props.onScroll({ y: 0, maxY: 0 })
  expect(ids()).toEqual([...before, "i24"])
  expect(feed().props).toMatchObject({ key: initial.key, initialScrollY: 308.5 })
  expect(h.values["board-feed"]).toBe(308.5)
  expect(h.find("composer:new").renderedText).toBe("root draft")
  expect(h.find("composer:i4").renderedText).toBe("inline draft")
  h.find("composer:new").onSubmit({ text: "root draft" })
  await h.flush()
  initial.onScroll({ y: 371, maxY: 920 })
  expect(ids().at(-1)).toBe("i25")
  expect(feed().props.key).not.toBe(initial.key)
  expect(feed().props.initialScrollY).toBeUndefined()
  expect(h.values["board-feed"]).toBe(0)
  feed().props.onScroll({ y: 42, maxY: 800 })
  h.find("field").editor.SetText("odd")
  await h.flush()
  expect(ids()).toEqual(issues.filter(i => i.number % 2).map(i => i.id))
  expect(feed().props.initialScrollY).toBeUndefined()
  feed().props.onScroll({ y: 0, maxY: 200 })
  expect(feed().props.initialScrollY).toBe(0)
  issues[6].status = "resolved"; seq++
  await refresh()
  h.find("select").onChange({ value: "all" })
  expect(ids()).toEqual(issues.filter(i => i.number % 2).map(i => i.id))
  expect(feed().props.initialScrollY).toBeUndefined()
})

test("tree-only preferences default to Open and later Review writes cannot erase Board status", async () => {
  const h = host()
  h.values.preferences = { expandedRoots: ["a"] }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("select").value).toBe("open")
  expect(h.find("No open issues")).toBeDefined()
  h.find("select").onChange({ value: "resolved" })
  h.values.preferences = { mode: "branch", foldedDirectories: ["src"] }
  h.find("select").onChange({})
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("select").value).toBe("resolved")
  expect(h.find("No resolved issues")).toBeDefined()
  expect(h.values.preferences).toEqual({ mode: "branch", foldedDirectories: ["src"] })
})

test("the same discussion opts into a copy menu in Board only", async () => {
  const h = host()
  const author = { kind: "user" }
  const anchor = { worktreeId: "offline", path: "test.ts", side: "new", startLine: 1, endLine: 1, mode: "all", snapshotId: "snap", excerpt: "x" }
  const root = { id: "root", author, body: "Question", createdAt: 1700000000123 }
  const issue = { id: "i", number: 1, anchor, worktreeId: anchor.worktreeId, status: "open", statusBy: author, statusAt: 1,
    version: 1, root, replies: [], replyCount: 0 }
  h.rpc.list = () => ({ issues: [issue], seq: 1 })
  h.rpc.get = () => issue
  h.rpc.links = () => ({ sessions: [] })
  h.rpc.providers = () => ({ providers: [] })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("issue:i").copyMenu).toEqual({ text: root.body, createdAt: root.createdAt })
  h.find("Review").onPress()
  await h.flush()
  const timeline = h.inReview("thread:i:all")
  expect(timeline.messages[0].text).toBe(root.body)
  expect(timeline).not.toHaveProperty("copyMenu")
})

test("Board copy targets raw Markdown and never substitutes an attachment placeholder or data URL", async () => {
  const h = host()
  const author = { kind: "user" }
  const file = { id: "file", name: "example.txt", mime: "text/plain", sha256: "digest", size: 2 }
  const root = { id: "m", author, body: "", createdAt: 123, attachments: [file], parts: [{ type: "file", attachmentId: file.id }] }
  const body = "  **hello**\n\n```ts\nconst a = 1\n```\n"
  const issue = { id: "i", root, status: "open", statusBy: author, statusAt: 1, version: 2, replyCount: 1,
    replies: [{ id: "r", author, body, createdAt: 456 }] }
  h.rpc.list = () => ({ issues: [issue], seq: 2 })
  h.rpc.get = () => issue
  h.rpc.readAttachment = () => ({ ...file, base64: "SGk=" })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("issue:i").copyMenu).toEqual({ text: "", createdAt: 123 })
  h.find("1 reply").onPress()
  await h.flush()
  expect(h.find("issue:i").messages[0].attachments[0].dataUrl).toBe("data:text/plain;base64,SGk=")
  expect(h.find("issue:i").copyMenu).toEqual({ text: "", createdAt: 123 })
  expect(h.find("reply:r").copyMenu).toEqual({ text: body, createdAt: 456 })
})

test("ordered native parts preserve named actors, files and references outside the feed", async () => {
  const h = host()
  const author = { kind: "agent", name: "Ada", agent: "review", agentId: "agent-7" }
  const file = { id: "file", name: "hi.txt", mime: "text/plain", sha256: "digest", size: 2 }
  const root = { id: "m", author, body: "beforeafter", createdAt: 1, attachments: [file], parts: [
    { type: "text", text: "before" }, { type: "file", attachmentId: file.id }, { type: "reference", issueId: "other", messageId: "r" },
    { type: "text", text: "after" }, { type: "reference", issueId: "other" },
  ] }
  const issue = { id: "first", root, status: "open", statusBy: author, statusAt: 1, version: 1, replies: [] }
  const reply = { id: "r", body: "answer", author: { kind: "user", name: "Sam" }, createdAt: 2 }
  h.rpc.list = () => ({ issues: [issue], seq: 1 })
  h.rpc.get = ({ issueId }: any) => issueId === "first" ? issue : { ...issue, id: "other", root: { ...reply, id: "start" }, replies: [reply] }
  h.rpc.readAttachment = () => ({ ...file, base64: "SGk=" })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("issue:first").copyMenu).toEqual({ text: "beforeafter", createdAt: 1 })
  await h.flush()
  const rows = h.find("thread").messages
  expect(h.find("issue:first").copyMenu).toEqual({ text: "beforeafter", createdAt: 1 })
  expect(h.find("issue:first").presentation).toBe("content")
  expect(rows.map((r: any) => r.attachments?.[0]?.dataUrl || r.text)).toEqual([
    "before", "data:text/plain;base64,SGk=", "Issue ↗ 1 · Message", "after", "Issue ↗ 2 · Issue",
  ])
  expect(rows[0].byline).toBe("Ada (agent-7) · today")
  h.find("Reply").onPress()
  await h.flush()
  expect(h.find("thread").messages).toEqual(rows)
  h.find(rows[2].text).onPress()
  await h.flush()
  expect(h.find("reply:r").messages).toMatchObject([{ id: "r", byline: "Sam · today" }])
  expect(h.find("r").border).toBe("border-focus")
  h.find("Full thread").onPress()
  expect(h.find("r").border).toBeUndefined()
  expect(h.find("issue:other").messages[0].id).toBe("start")
  h.find("Collapse").onPress()
  expect(h.find("issue:first").messages).toEqual(rows)
  h.find("Issue ↗ 2 · Issue").onPress()
  await h.flush()
  expect(h.find("reply:r").messages[0].id).toBe("r")
})

test("failed restore can be removed by chip identity without changing or resending the frozen operation", async () => {
  const operation = { requestId: "original", body: "first", attachmentIds: ["lost", "ok"] }
  const files = ["lost", "ok"].map(id => ({ id, name: "same.txt", mime: "text/plain", uploaded: id, requestId: `file-${id}` }))
  const h = host({ new: { body: "first", files, operation } })
  h.rpc.readAttachment = ({ id }: any) => {
    if (id === "lost") throw new Error("Unavailable")
    return { id, name: "same.txt", mime: "text/plain", base64: "SGk=" }
  }
  require("./window.ts").setup(h.ctx)
  await h.flush()
  const form = () => h.find("threadComposer")
  form()
  await h.flush()
  form().onSubmit({ text: "first", attachments: form().attachments })
  h.find("Remove file").onPress()
  expect(h.values.drafts.new.files).toEqual([files[1]])
  expect(h.values.drafts.new.operation).toEqual(operation)
  form().onSubmit({ text: "first", attachments: form().attachments })
  await h.flush()
  expect(h.calls.some(c => c.method === "create")).toBe(false)
  h.rpc.create = () => ({ id: "accepted", version: 1, root: { id: "m" }, replies: [] })
  const retry = h.find("Retry original post")
  retry.onPress()
  retry.onPress()
  await h.flush()
  expect(h.calls.filter(c => c.method === "create").map(c => c.input)).toEqual([operation])
  expect(h.calls.some(c => c.method === "uploadAttachment" || c.method === "claimDelivery")).toBe(false)
  expect(h.values.drafts.new.files).toEqual([files[1]])
})

test("aggregate size includes restored bytes and rejects before any upload", async () => {
  const h = host()
  const call = mock(() => { throw new Error("unexpected upload") })
  const manager = attachments(h.ctx, { call } as any, () => {})
  const dataUrl = `data:text/plain;base64,${"AAAA".repeat(1500000)}`
  const items = ["a", "b", "c", "d"].map(id => ({ id, name: id, mime: "text/plain", requestId: id, dataUrl }))
  await expect(manager.upload([...items.slice(0, 3), { ...items[3], uploaded: "stored", dataUrl: undefined }], () => {}, items)).rejects.toThrow("16 MiB")
  expect(call).not.toHaveBeenCalled()
})

test("transient history failure retries only the current local cursor", async () => {
  const h = host(), online = signal(), call = mock(async (_method: string, _input: { sessionId: string; messageIds: string[] }) => ({ observed: 1 }))
  let attempts = 0
  const requests: string[] = []
  h.services.Server.RequestAsync = async (_: string, path: string) => {
    requests.push(path)
    if (path.startsWith("/api/session?")) return { ok: true, json: { data: [{ id: "s", time: { created: 1 } }] } }
    const second = path.includes("cursor=")
    if (second && path.includes("order=")) return { ok: false, status: 400 }
    if (second && !attempts++) return { ok: false, status: 503 }
    return { ok: true, json: { data: [{ type: "location-switched", id: second ? "b" : "a", time: { created: 2 } }], cursor: second ? {} : { next: "two+/=" } } }
  }
  trackHistory(h.ctx, { call, feed: { ready: true }, online } as any)
  online.Fire()
  await h.flush()
  const next = "/api/session/s/message?type=location-switched&limit=100&cursor=two%2B%2F%3D"
  expect(requests).toEqual(["/api/session?limit=100", "/api/session/s/message?type=location-switched&order=asc&limit=100", next, next])
  expect(call.mock.calls).toEqual(["a", "b"].map(id => ["observeHistory", { sessionId: "s", messageIds: [id] }]))
})
