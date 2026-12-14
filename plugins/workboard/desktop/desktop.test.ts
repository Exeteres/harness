import { expect, mock, test } from "bun:test"
import { connect } from "./client.ts"
import { captureAnchor, lines } from "../review/index.ts"
import { selectionPoint } from "./selection.ts"

const directory = "/data/plugin-data/workboard"
const ui = Object.fromEntries(["row", "col", "button", "text", "select", "field", "virtualList", "thread", "threadComposer", "rich"]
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
  const changed = signal(), connected = signal()
  const routed = signal(), linksChanged = signal()
  const current = { id: "s", serverId: "local", title: "Local", directory: "/project" }
  const panels: Record<string, any> = {}, values: Record<string, any> = {}
  const calls: any[] = []
  const messages = ["First", "Second"].map((body, i) => ({ id: `m${i}`, body, author: { kind: "user" }, createdAt: 1 }))
  const issues = messages.map((root, i) => ({ id: `i${i}`, root, replies: [] as any[], version: 1, status: "open", statusBy: root.author, replyCount: 0 }))
  let seq = 2, next = 0
  const handlers: Record<string, Function> = {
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
    Dialog: { SelectAsync: (opts: any) => handlers.select(opts) },
    Server: {
      EncodeUri: encodeURIComponent,
      RequestAsync: (...args: any[]) => handlers.http(...args),
      OnEvent(name: string, options: any) {
        if (name === "rpc.workboard.deliveryChanged") return signal()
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
    Layout: { OpenPanel() {} }, System: { RandomId: () => String(++next) }, I18n: { Date: () => "date" },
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
      return { Text: () => text, Version: Changed.Version, SetText(value: string) { text = value; Changed.Fire(text) }, Changed, Selection: () => ({ start: 5, stop: 13 }) }
    },
    AddPanel(spec: any) { panels[spec.id] = spec }, AddCommand() {},
  } as unknown as WindowContext
  const cache = new Map<string, { version: string; node: any }>()
  function render(panel: string) {
    const nodes: any[] = []
    function walk(node: any) {
      nodes.push(node)
      if (node.type === "virtualList") for (let i = 0; i < node.props.count; i++) walk(node.props.renderRow(i))
      else if (node.type !== "text" && node.type !== "rich") node.children?.forEach(walk)
    }
    walk(panels[panel].render({ Memo(key: string, version: string, build: Function) {
      if (cache.get(key)?.version !== version) cache.set(key, { version, node: build() })
      return cache.get(key)!.node
    } }, { directory: "/project" }))
    return (kind: string, n = 0) => nodes.filter(node => node.type === kind || node.props.text === kind || node.props === kind)[n]?.props
  }
  async function flush() {
    for (let i = 0; jobs.length; i++) {
      if (i > 30) throw new Error("unexpected retry loop")
      await jobs.shift()!()
    }
  }
  return { ctx, calls, handlers, values, changed, connected, render, flush, routed, linksChanged }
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

test("composer stays editable during startup and posts to the board without a session", async () => {
  const h = host()
  Object.assign(h.ctx.GetService("Sessions"), { Routed: () => null, List: () => [] })
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()("New issue").onPress()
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
  board()("0 replies · Reply").onPress()
  await h.flush()
  const first = board()("threadComposer")
  first.editor.SetText("draft")
  expect(board()("threadComposer").renderedText).toBe("draft")
  board()("Feed").onPress()
  board()("0 replies · Reply", 1).onPress()
  await h.flush()
  const other = board()("threadComposer")
  expect(other.editor.Text()).toBe("")
  other.editor.SetText("other")
  const accept = h.handlers.reply
  h.handlers.reply = () => undefined
  other.onSubmit({ text: "other" })
  await h.flush()
  expect(h.values.drafts.i1.body).toBe("other")
  h.handlers.reply = accept
  board()("threadComposer").onSubmit({ text: "other" })
  await h.flush()
  expect(h.calls.filter(c => c.method === "reply").map(c => c.input.requestId)).toEqual(["1", "1"])
  expect(other.editor.Text()).toBe("")
  expect(h.values.drafts.i0.body).toBe("draft")
  expect(board()("thread").messages.map((m: any) => m.role)).toEqual(["user", "assistant"])
  const messages = board()("thread").messages
  board()("select").onChange({ value: messages[1].id })
  expect(board()("thread").messages).toEqual(messages)
  expect(board()("Selected reply 1")).toBeDefined()
})

test("Rune byte offsets preserve UTF-16 columns and descending mixed-side line numbers", () => {
  const rows = lines("@@ -10,1 +3,1 @@\n-😀old\n+新new")
  const a = selectionPoint(rows, 1, 2, 5)!
  const b = selectionPoint(rows, 1, 2, 13)!
  const anchor = captureAnchor({ providerId: "p", repositoryId: "r", worktreeId: "w", path: "a", mode: "all",
    baseRevision: null, headRevision: null, snapshotId: "s" }, rows, a, b)
  expect(anchor).toMatchObject({ startLine: 10, endLine: 3, startColumn: 2, endColumn: 1, excerpt: "old\n新" })
  expect(anchor?.segments?.map(s => s.side)).toEqual(["old", "new"])
})

test("review prefers available worktrees, captures mixed sides, and offers linked sessions in stable order", async () => {
  const h = host()
  const linked = [{ server: "peer", sessionId: "s" }, { server: "local", sessionId: "s" }]
  h.handlers.links = () => ({ worktreeId: "w", sessions: linked })
  h.handlers.describe = () => ({ id: "git", modes: ["working"] })
  h.handlers.worktrees = () => ({ worktrees: [
    { worktreeId: "missing", root: "/project", availability: "missing" },
    { worktreeId: "w", root: "/other", availability: "available", repositoryId: "r" },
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
  let options: any[] = []
  h.handlers.select = (opts: any) => { options = opts.options; return options[3].value }
  require("./window.ts").setup(h.ctx)
  const review = () => h.render("review")
  review()
  await h.flush()
  review()
  await h.flush()
  expect(h.calls.find(c => c.method === "resolve").input.worktreeId).toBe("w")
  expect(h.calls.filter(c => c.method === "resolve")).toHaveLength(2)
  expect(review()("select").options).toHaveLength(1)
  review()("Select text…").onPress()
  expect(review()("virtualList").count).toBe(1)
  expect(review()("virtualList").renderRow(0).children[1].props.editor.Text()).toBe("-😀old\n+新new")
  expect(review()("rich")).toBeUndefined()
  review()("Discuss selection").onPress()
  expect(review()("rich")).toContainEqual({ text: "old", bold: true, underline: true })
  review()("Send to: Task · peer").onPress()
  await h.flush()
  expect(requests).toContain("GET peer/api/session?limit=100&cursor=a%2Fb")
  expect(options.map(o => JSON.parse(o.value))).toEqual([["peer", "s"], ["local", "s"], ["local", "archived"], ["peer", "archived"]])
  expect(options[3].label).toContain("archived")
  const editor = review()("threadComposer").editor
  editor.SetText("explain")
  expect(review()("threadComposer").renderedText).toBe("explain")
  review()("Hide draft").onPress()
  const resume = review()("select", 2)
  h.handlers.worktrees = () => ({ worktrees: [{ worktreeId: "w", repositoryId: "r", root: "/other", availability: "missing" }] })
  resume.onChange({ value: resume.options[0].value })
  expect(review()("threadComposer")).toBeUndefined()
  await h.flush()
  expect(review()("Archived context · w · working · test.ts · old 10:3–new 3:1 · v")).toBeDefined()
  expect(review()("threadComposer").editor.Text()).toBe("explain")
  h.handlers.worktrees = () => ({ worktrees: [{ worktreeId: "w", repositoryId: "r", root: "/other" }] })
  resume.onChange({ value: resume.options[0].value })
  await h.flush()
  expect(h.calls.filter(c => c.method === "resolve").at(-1).input).toEqual({ worktreeId: "w", repositoryId: "r", mode: "working" })
  expect(h.calls.filter(c => c.method === "diff").at(-1).input.path).toBe("test.ts")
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

test("winning delivery claim alone dispatches the frozen prompt; retry never creates another post", async () => {
  const h = host()
  const delivery = { target: { server: "peer", sessionId: "s/1" }, state: "pending", promptId: "msg_stable" }
  const issue = h.handlers.get({ issueId: "i0" })
  h.handlers.create = () => { issue.root.delivery = delivery; return issue }
  h.handlers.claimDelivery = () => ({ claimed: true, delivery, text: "Frozen context" })
  h.handlers.finishDelivery = ({ state }: any) => { delivery.state = state; return delivery }
  const posts: any[] = []
  h.handlers.http = (...args: any[]) => {
    posts.push(args)
    return posts.length === 1 ? { ok: false, status: 400 } : { ok: true, json: { data: { id: "msg_stable", sessionID: "s/1" } } }
  }
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  h.routed.Fire({ serverId: "peer", id: "s/1" })
  h.routed.Fire(undefined)
  board()("New issue").onPress()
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
  board()("New issue").onPress()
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

test("unavailable links stay visible but only an available link is the default", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  const sessions = require("./sessions.ts").sessionsFor(h.ctx, client, () => {})
  const linked = ["gone", "available", "other"].map(sessionId => ({ sessionId, server: "peer" }))
  h.handlers.links = () => ({ sessions: linked })
  h.handlers.http = (_: string, path: string) => path.endsWith("gone") ? { ok: false, status: 404 }
    : { ok: true, json: { data: { id: path.split("/").at(-1) } } }
  sessions.observe("w")
  await h.flush()
  expect(sessions.destination("w")).toEqual(linked[1])
  expect(sessions.destination("w", linked[0])).toEqual(linked[0])
  expect(sessions.label(linked[0])).toContain("deleted")
  h.handlers.http = () => ({ ok: false, status: 0 })
  h.linksChanged.Fire({ data: { worktreeId: "w" } })
  await h.flush()
  expect(sessions.destination("w")).toEqual({ server: "local", sessionId: "s" })
  expect(sessions.destination("w", linked[1])).toEqual(linked[1])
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

test("automatic links require local path containment and respect explicit unlink", async () => {
  const h = host()
  const client = connect(h.ctx, () => {})
  await client.sync()
  const sessions = require("./sessions.ts").sessionsFor(h.ctx, client, () => {})
  const current = h.ctx.GetService("Sessions").Routed()!
  current.directory = "/project/app/lib"
  const inventory = [{ root: "/project", worktreeId: "parent" }, { root: "/project/app", worktreeId: "child" },
    { root: "/project/app/li", worktreeId: "prefix" }]
  h.handlers.link = (edit: any) => ({ sessions: [edit.session] })
  h.handlers.unlink = () => ({ sessions: [] })
  h.handlers.select = ({ options }: any) => options[0].value
  sessions.observe("parent", inventory)
  await h.flush()
  expect(h.calls.filter(c => c.method === "link").map(c => c.input.worktreeId)).toEqual(["child"])
  sessions.manage("child").children[0].children[1].props.onPress()
  await h.flush()
  h.linksChanged.Fire({ data: { worktreeId: "child" } })
  await h.flush()
  current.serverId = "peer"
  current.directory = "/project"
  h.routed.Fire(current)
  await h.flush()
  expect(h.calls.filter(c => ["link", "unlink"].includes(c.method)).map(c => c.method)).toEqual(["link", "unlink"])
})

test("version conflicts reload the thread without resubmitting status or dropping the reply draft", async () => {
  const h = host()
  h.handlers.setStatus = () => ({ failure: { type: "version_conflict", message: "Concurrent edit" } })
  require("./window.ts").setup(h.ctx)
  const board = () => h.render("board")
  board()
  await h.flush()
  board()("0 replies · Reply").onPress()
  await h.flush()
  board()("threadComposer").editor.SetText("preserve me")
  board()("Resolve").onPress()
  await h.flush()
  expect(h.calls.filter(c => c.method === "setStatus")).toHaveLength(1)
  expect(h.calls.filter(c => c.method === "get")).toHaveLength(2)
  expect(board()("threadComposer").editor.Text()).toBe("preserve me")
})
