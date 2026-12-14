import { expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStore } from "./store.ts"

mock.module("@opencode/plugin", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (rpc: unknown) => rpc } }))

test("Rune data path, user RPC, agent tools, remote invalidation and unload", async () => {
  const { default: plugin } = await import("./index.ts")
  const root = mkdtempSync(join(tmpdir(), "workboard-plugin-"))
  const original = process.env.RUNE_DIRS_ROOT
  process.env.RUNE_DIRS_ROOT = root
  const dir = join(root, "data/rune-opencode/plugin-data/workboard")
  const tool = new Map<string, any>()
  const changes: number[] = []
  const notices: string[] = []
  const remote = Promise.withResolvers<void>()
  const signal = new AbortController().signal
  let handlers: any
  let disposed = 0
  const registration = { dispose: async () => { disposed++ } }
  const context = {
    location: { project: { canonical: root } },
    rpc: { register: async (rpc: any, methods: any) => {
      expect(rpc.id).toBe("workboard")
      expect(rpc.methods.create.input.additionalProperties).toBe(false)
      handlers = methods
      return { ...registration, events: { emit: async (name: string, data: { seq: number }) => {
        if (name !== "changed") {
          notices.push(name)
          if (notices.length === 2) remote.resolve()
          return
        }
        expect(name).toBe("changed")
        changes.push(data.seq)
      } } }
    } },
    session: { hook: async (_: string, hook: Function) => {
      const event = { system: [] as { text: string }[] }
      hook(event)
      expect(event.system[0].text).toContain("workboard")
      return registration
    } },
    tool: { transform: async (transform: Function) => {
      transform({ namespace() {}, add: (info: any) => tool.set(info.name, info) })
      return registration
    } },
  }
  try {
    const cleanup = await plugin.setup(context as any)
    try {
      expect(await handlers.storageInfo({}, { signal })).toEqual({ pluginDataDir: dir })
      expect(existsSync(join(dir, "workboard.sqlite3"))).toBe(true)
      expect(tool.has("claimDelivery")).toBe(false)
      expect(tool.has("reconcileDelivery")).toBe(false)
      expect(tool.get("create").input.properties.target).toBeUndefined()
      expect(tool.get("reply").input.properties.source).toBeUndefined()
      const issue = await handlers.create({ requestId: "user", body: "root" }, { signal })
      expect(issue.root.author).toEqual({ kind: "user" })
      const result = await tool.get("reply").execute({ issueId: issue.id, body: "reply", requestId: "agent" }, {
        signal, sessionID: "ses_origin", messageID: "msg_1", id: "call_1", agent: "reviewer",
      })
      expect(JSON.parse(result.content).replies[0].author).toEqual({
        kind: "agent", sessionId: "ses_origin", messageId: "msg_1", toolCallId: "call_1", agent: "reviewer",
      })
      const other = createStore(dir)
      const target = { server: "local", sessionId: "ses_origin" }
      other.link({ requestId: "link", worktreeId: "tree", session: target })
      other.create({ requestId: "other", body: "another location", target }, { kind: "user" })
      other.close()
      await remote.promise
      expect(changes).toEqual([1, 2, 3])
      expect(notices).toEqual(["linksChanged", "deliveryChanged"])
    } finally {
      await cleanup?.()
    }
    expect(disposed).toBe(3)
    await expect(handlers.list({}, { signal })).rejects.toThrow()
    process.env.RUNE_DIRS_ROOT = "relative"
    await expect(Promise.resolve(plugin.setup(context as any))).rejects.toThrow("absolute")
  } finally {
    if (original === undefined) delete process.env.RUNE_DIRS_ROOT
    else process.env.RUNE_DIRS_ROOT = original
  }
})
