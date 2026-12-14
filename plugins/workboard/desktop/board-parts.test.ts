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
  Object.assign(globalThis, { task: { spawn: enqueue, defer: enqueue } })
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
    App: { PluginDataDir: () => "/data" }, Layout: { OpenPanel() {} }, I18n: { Date: () => "today" },
    Sessions: { Routed: () => undefined, RoutedChanged: signal(), Changed: signal(), List: () => [], Get: () => undefined },
    Servers: { Changed: signal(), List: () => [] }, System: { RandomId: () => crypto.randomUUID() }, Composer: { FocusChanged: signal() },
    Store: { Value(name: string, initial: any) {
      values[name] ??= initial
      return { Get: () => structuredClone(values[name]), Set: (v: any) => { values[name] = structuredClone(v) }, Changed: signal() }
    } },
  }
  let board: any
  const ctx: any = {
    GetService: (name: string) => services[name], CreateSignal: signal, AddCommand() {}, AddDialog() {},
    AddPanel(spec: any) { if (spec.id === "board") board = spec },
    CreateEditor(text: string) {
      const Changed = signal()
      return { Text: () => text, Changed, SetText(next: string) { text = next; Changed.Fire(next) } }
    },
  }
  function find(label: string) {
    const nodes: any[] = []
    function walk(node: any) {
      nodes.push(node)
      if (node.type === "col" && node.children?.[0]?.type === "thread" && node.children[0].props.key.startsWith("preview:")) {
        nodes.push({ type: "previewFrame", props: node.props })
      }
      if (Array.isArray(node.children)) node.children.forEach(walk)
    }
    walk(board.render({}, { width: 320 }))
    return nodes.find(n => n.type === label || n.props.text === label || n.props === label)?.props
  }
  return { ctx, rpc, calls, flush, values, find, services }
}

test("Board renders native previews in the panel pass and progressively exposes older issues", async () => {
  const h = host()
  const issues = Array.from({ length: 41 }, (_, i) => ({ id: `i${i}`, number: i + 1, status: "open", replyCount: 0,
    root: { id: `m${i}`, body: `Question ${i}`, author: { kind: "user" }, createdAt: 1 } }))
  h.rpc.list = () => ({ issues, seq: 41 })
  require("./window.ts").setup(h.ctx)
  await h.flush()
  expect(h.find("thread").messages[0].text).toBe("Question 0")
  expect(h.find("previewFrame")).toMatchObject({ h: 92, minH: 92 })
  expect(h.find("#41")).toBeUndefined()
  h.find("Show more issues").onPress()
  h.find("Show more issues").onPress()
  expect(h.find("#41")).toBeDefined()
  expect(h.find("Show more issues")).toBeUndefined()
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
  h.find("thread")
  await h.flush()
  const rows = h.find("thread").messages
  expect(h.find("previewFrame")).toMatchObject({ h: 190, minH: 190 })
  expect(rows.map((r: any) => r.attachments?.[0]?.dataUrl || r.text)).toEqual([
    "before", "data:text/plain;base64,SGk=", "Issue ↗ 1 · Message", "after", "Issue ↗ 2 · Issue",
  ])
  expect(rows[0].byline).toBe("Ada (agent-7) · today")
  h.find("Reply").onPress()
  await h.flush()
  expect(h.find("thread").messages).toEqual(rows)
  h.find(rows[2].text).onPress()
  await h.flush()
  expect(h.find("thread").messages).toMatchObject([{ id: "r", byline: "Sam · today" }])
  h.find("Full thread").onPress()
  expect(h.find("thread").messages.map((m: any) => m.id)).toEqual(["start", "r"])
  h.find("Feed").onPress()
  h.find("Issue ↗ 2 · Issue").onPress()
  await h.flush()
  expect(h.find("thread").messages).toHaveLength(2)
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
