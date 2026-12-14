import { expect, mock, test } from "bun:test"
import { trackHistory } from "./history.ts"
import { sessionsFor } from "./sessions.ts"
import { attachments } from "./attachments.ts"

const ui = Object.fromEntries(["row", "col", "button", "text", "select", "field", "virtualList", "thread", "threadComposer", "rich",
  "icon", "iconButton", "divider", "frame", "box", "spacer", "selectableDiff"].map(type => [type, (props: any, children: any[]) =>
    ({ type, children, props: type === "threadComposer" ? { ...props, renderedText: props.editor.Text() } : props })]))
mock.module("@opencode/ui", () => ui)

function signal() {
  const callbacks: Function[] = []
  return { Connect: (cb: Function) => callbacks.push(cb), Fire: (...args: any[]) => callbacks.forEach(cb => cb(...args)), Version: () => 1 }
}

function fixture(values: Record<string, any> = {}) {
  const jobs: Function[] = [], menus: any[] = [], opened: any[] = []
  const enqueue = (fn: Function) => jobs.push(fn)
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue } })
  async function flush() { while (jobs.length) await jobs.shift()!() }
  const routed = signal(), online = signal()
  const current = { serverId: "local", id: "source", directory: "/demo", title: "Demo" }
  const panels: Record<string, any> = {}
  const calls: any[] = []
  const handlers: Record<string, Function> = {
    storageInfo: () => ({ pluginDataDir: "/data" }), list: () => ({ issues: [], seq: 0 }),
    changes: ({ after }: any) => ({ changes: [], next: after }), http: () => ({ ok: true, json: { data: [] } }),
  }
  async function call(method: string, input: any) {
    calls.push({ method, input: structuredClone(input) })
    return handlers[method](input)
  }
  const services: any = {
    App: { PluginDataDir: () => "/data", PluginOptions: () => ({ autoOpenDirectory: "/demo" }) },
    Layout: { OpenPanel: (...args: any[]) => opened.push(args), ScrollGet: () => null, ScrollSet() {} }, I18n: { Date: () => "today" },
    Server: { Connected: signal(), OnEvent: () => signal(), EncodeUri: encodeURIComponent,
      RequestAsync: (_: string, path: string) => handlers.http(path),
      RpcAsync: async (_: string, method: string, input: any) => ({ ok: true, json: { output: await call(method, input) } }) },
    Servers: { Changed: signal(), List: () => [{ key: "local", state: "ready" }] },
    Sessions: { Routed: () => current, RoutedChanged: routed, Changed: signal(), Get: () => current, List: () => [current] },
    System: { RandomId: () => crypto.randomUUID() }, Composer: { FocusChanged: signal() },
    Store: { Value(name: string, initial: any) {
      values[name] ??= initial
      return { Get: () => structuredClone(values[name]), Set: (v: any) => { values[name] = structuredClone(v) }, Changed: signal() }
    } },
  }
  const ctx: any = {
    GetService: (name: string) => services[name], CreateSignal: signal, AddCommand() {}, AddDialog() {},
    AddMenuItem: (spec: any) => menus.push(spec), AddPanel: (spec: any) => { panels[spec.id] = spec },
    CreateEditor(text: string) {
      const Changed = signal()
      return { Text: () => text, Changed, SetText(next: string) { text = next; Changed.Fire(next) } }
    },
  }
  function board() {
    const nodes: any[] = []
    function walk(node: any) {
      nodes.push(node)
      if (node.type === "virtualList") for (let i = 0; i < node.props.count; i++) walk(node.props.renderRow(i))
      if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(panels.board.render({}, { width: 310 }))
    return (kind: string) => nodes.find(n => n.type === kind || n.props.text === kind || n.props === kind || n.props.key === kind)?.props
  }
  const client: any = { call, feed: { ready: true }, reconnected: signal(), online }
  return { client, ctx, flush, calls, handlers, board, opened, menus, routed, values }
}

test("an edited draft survives restart and replay of an unacknowledged operation", async () => {
  const h = fixture()
  const setup = require("./window.ts").setup
  setup(h.ctx)
  await h.flush()
  expect(h.menus.map(m => [m.menu, m.id])).toEqual([["session.panel", "board"], ["session.panel", "review"]])
  h.routed.Fire({ serverId: "local", id: "next", directory: "/demo" })
  expect(h.opened).toEqual([["review", { sessionId: "source", transition: "none" }]])
  const form = () => h.board()("threadComposer")
  form().editor.SetText("first")
  const file = { id: "draft", name: "a.txt", mime: "text/plain", dataUrl: "data:text/plain;base64,SGk=" }
  form().onAttachmentsChange({ attachments: [file] })
  h.handlers.uploadAttachment = () => ({ id: "saved", sha256: "digest" })
  h.handlers.create = () => { throw new Error("lost acknowledgement") }
  form().onSubmit({ text: "first", attachments: [file] })
  await h.flush()
  const original = h.calls.find(c => c.method === "create").input
  expect(original.attachmentIds).toEqual(["saved"])
  expect(JSON.stringify(h.values.drafts)).not.toContain("base64")
  form().editor.SetText("edited")
  form().onSelect({ value: "board" })
  form().onAttachmentsChange({ attachments: [] })
  const next = fixture(h.values)
  setup(next.ctx)
  await next.flush()
  next.handlers.create = () => ({ id: "accepted", version: 1, root: { id: "root", delivery: { state: "sent" } }, replies: [] })
  next.board()("threadComposer").onSubmit({ text: "edited" })
  await next.flush()
  expect(next.calls.some(c => c.method === "create")).toBe(false)
  next.board()("Retry original post").onPress()
  await next.flush()
  expect(next.calls.filter(c => c.method === "create").map(c => c.input)).toEqual([original])
  expect(next.calls.some(c => ["uploadAttachment", "claimDelivery"].includes(c.method))).toBe(false)
  expect(next.board()("threadComposer").selector.value).toBe("board")
  expect(next.values.drafts.new.body).toBe("edited")
  expect(next.values.drafts.new.operation).toBeUndefined()
})

test("restart skips partial sessions and never substitutes another server with the same session ID", async () => {
  const setup = require("./window.ts").setup
  const h = fixture()
  setup(h.ctx)
  await h.flush()
  h.board()("threadComposer").editor.SetText("restored")
  const next = fixture(h.values)
  const cache = next.ctx.GetService("Sessions")
  const partial = { id: "source", title: "Incomplete" }
  const remote = { id: "source", serverId: "peer", title: "Peer" }
  cache.Routed = cache.Get = () => partial
  cache.List = () => [partial, remote, { serverId: "local" }, null]
  setup(next.ctx)
  await next.flush()
  const form = () => next.board()("threadComposer")
  expect(form().editor.Text()).toBe("restored")
  expect(form().selector.value).toBe("board")
  cache.Changed.Fire()
  await next.flush()
  const peer = JSON.stringify(["peer", "source"])
  expect(form().selector.options.map((o: any) => o.id)).toEqual(["board", peer])
  expect(form().selector.options[0].group).toBeUndefined()
  form().onSelect({ value: JSON.stringify([null, "source"]) })
  expect(form().selector.value).toBe("board")
  next.routed.Fire(remote)
  expect(form().selector.value).toBe(peer)
  next.routed.Fire(partial)
  expect(form().selector.value).toBe("board")
  form().onSelect({ value: peer })
  expect(next.values.drafts.new.target).toEqual({ server: "peer", sessionId: "source" })
  expect(next.calls.some(c => c.method === "create")).toBe(false)
})

test("a partial first target stays blocked instead of selecting the next worktree session", async () => {
  const h = fixture()
  const sessions = sessionsFor(h.ctx, h.client, () => {})
  const first = { sessionId: "source" }
  h.handlers.links = () => ({ sessions: [first, { server: "local", sessionId: "source" }] })
  sessions.observe("tree")
  await h.flush()
  const target = sessions.destination("tree")
  expect(sessions.blocked("tree", target, false)).toContain("unavailable")
  const { selector } = sessions.picker("tree", target, false, () => {})
  expect(selector.value).toBeUndefined()
  expect(selector.options.map(o => o.id)).toEqual([JSON.stringify(["local", "source"]), "board"])
})

test("review shows the first attribution and blocks implicit posting while unavailable, loading or failed", async () => {
  const h = fixture()
  const sessions = sessionsFor(h.ctx, h.client, () => {})
  const first = { server: "local", sessionId: "missing" }
  h.handlers.links = () => ({ sessions: [first, { server: "local", sessionId: "available" }] })
  h.handlers.http = (path: string) => path.endsWith("missing") ? { status: 404 } : { ok: true, json: { data: { id: "available" } } }
  sessions.observe("tree")
  expect(sessions.blocked("tree", undefined, false)).toContain("Loading")
  expect(sessions.picker("tree", undefined, false, () => {}).selector.value).toBeUndefined()
  await h.flush()
  expect(sessions.destination("tree")).toEqual(first)
  expect(sessions.blocked("tree", first, false)).toContain("unavailable")
  h.handlers.links = () => { throw new Error("offline") }
  sessions.retry("tree")
  await h.flush()
  expect(sessions.blocked("tree", first, false)).toContain("history unavailable")
  expect(sessions.blocked("tree", undefined, true)).toBeUndefined()
})

test("exhausts long cursors and never reports empty history on failed, corrupt or cycling reads", async () => {
  const h = fixture()
  h.handlers.observeHistory = () => ({ observed: 1 })
  h.handlers.http = (path: string) => {
    if (path.startsWith("/api/session?")) return { ok: true, json: { data: ["long", "failed", "bad", "loop"].map(id => ({ id, time: { created: 1 } })) } }
    if (path.includes("/failed/")) return { ok: false }
    if (path.includes("/bad/")) return { ok: true, json: { data: [{}] } }
    const page = Number(path.split("cursor=")[1] || 0)
    const next = path.includes("/loop/") ? "same" : page < 12 ? String(page + 1) : null
    return { ok: true, json: { data: next ? [] : [{ id: "m", type: "location-switched", time: { created: 5 } }], cursor: { next } } }
  }
  trackHistory(h.ctx, h.client)
  h.client.online.Fire()
  await h.flush()
  expect(h.calls.map(c => c.input)).toEqual([{ sessionId: "long", messageIds: ["m"] }])
})

test("uploaded draft files restore lazily without another upload", async () => {
  const h = fixture()
  const files = attachments(h.ctx, h.client, () => {})
  const item = { id: "chip", name: "a.txt", mime: "text/plain", uploaded: "stored", requestId: "request", sha256: "digest" }
  h.handlers.readAttachment = () => ({ ...item, id: "stored", base64: "SGk=" })
  expect(files.restore([item])).toEqual([])
  files.restore([item])
  await h.flush()
  expect(files.restore([item])[0]).toMatchObject({ id: "chip", dataUrl: "data:text/plain;base64,SGk=" })
  expect(await files.upload([item], () => {})).toEqual(["stored"])
  expect(h.calls.map(c => c.method)).toEqual(["readAttachment"])
})

test("native feed and thread preserve a real PNG, source and status transitions without repeating the root", async () => {
  const h = fixture()
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const file = { id: "png", name: "dot.png", mime: "image/png", size: 68, sha256: "digest" }
  const author = { kind: "user", server: "local", sessionId: "source" }
  const agent = { kind: "agent", agent: "Reviewer", sessionId: "source" }
  const issue = { id: "i", number: 7, root: { id: "m", body: "Root text", author, createdAt: 1, attachments: [file] },
    status: "resolved", statusAt: 3, statusBy: agent, updatedAt: 3, replyCount: 1, version: 3,
    replies: [{ id: "reply", body: "Reply text", author: agent, createdAt: 2, attachments: [file] }],
    statusHistory: [{ status: "open", author, createdAt: 1, version: 1 }, { status: "resolved", author: agent, createdAt: 3, version: 3 }] }
  h.values.preferences = { status: "all" }
  h.handlers.list = () => ({ issues: [issue], seq: 3 })
  h.handlers.get = () => issue
  h.handlers.readAttachment = () => ({ ...file, base64 })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  h.board()
  await h.flush()
  expect(h.board()("thread").messages[0]).toMatchObject({ text: "Root text", byline: "You · Demo · today",
    attachments: [{ id: "png", name: "dot.png", mime: "image/png", dataUrl: `data:image/png;base64,${base64}` }] })
  h.board()("1 reply").onPress()
  await h.flush()
  expect(h.board()("Root text")).toBeUndefined()
  expect(h.board()("reply:reply").messages[0]).toMatchObject({ byline: "Reviewer · Demo · today",
    attachments: [{ id: "png", dataUrl: `data:image/png;base64,${base64}` }] })
  expect(h.board()("History")).toBeUndefined()
  expect(h.board()("You opened this issue · today")).toBeDefined()
  expect(h.board()("Reviewer resolved this issue · today")).toBeDefined()
})
