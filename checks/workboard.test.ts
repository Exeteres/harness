import { expect, mock, test } from "bun:test"
import { mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Client } from "../plugins/workboard/shared/rpc.ts"

const server = process.env.WORKBOARD_PLUGIN ?? join(import.meta.dir, "../plugins/workboard")
const config = join(server, "server/config.ts")

test("headless storage follows the Rune profile, independently of the project directory", () => {
  const home = mkdtempSync(join(tmpdir(), "workboard-"))
  const data = join(home, "data-home")
  const root = join(home, "isolated")
  for (const [xdg, override, base] of [
    ["relative", "", join(home, ".local/share")],
    [data, "", data],
    [data, root, join(root, "data")],
  ]) {
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", `import {pluginDataDir} from ${JSON.stringify(config)}; console.log(pluginDataDir())`],
      env: { HOME: home, XDG_DATA_HOME: xdg, RUNE_DIRS_ROOT: override },
    })
    expect(result.exitCode).toBe(0)
    const expected = join(base, "rune-opencode/plugin-data/workboard")
    expect(result.stdout.toString().trim()).toBe(expected)
    expect(statSync(expected).mode & 0o777).toBe(0o700)
  }
})

test("packaged server and Rune plugin agree on one board across locations and reloads", async () => {
  const root = mkdtempSync(join(tmpdir(), "workboard-profile-"))
  const previous = process.env.RUNE_DIRS_ROOT
  process.env.RUNE_DIRS_ROOT = root
  const disposers: (() => void | Promise<void>)[] = []
  try {
    const rune = process.env.WORKBOARD_RUNE ?? join(import.meta.dir, "../plugins/workboard/desktop")
    const manifest = Bun.TOML.parse(await Bun.file(join(rune, "plugin.toml")).text()) as { id: string }
    expect(manifest.id).toBe("workboard")
    const expected = join(root, "data/rune-opencode/plugin-data", String(manifest.id))
    mock.module("@opencode/plugin", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
    mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (rpc: unknown) => rpc } }))
    const { default: plugin } = await import(join(server, "server/index.ts"))
    async function start(directory: string) {
      let client: Client | undefined
      const dispose = await plugin.setup({
        location: { directory, project: { canonical: directory } },
        event: { async *subscribe() {} },
        session: { list: async () => ({ data: [], cursor: {} }), hook: async () => ({ dispose: async () => {} }) },
        tool: { transform: async () => ({ dispose: async () => {} }) },
        rpc: {
          register: async (rpc: { id: string }, handlers: Record<string, Function>) => {
            expect(rpc.id).toBe(manifest.id)
            client = Object.fromEntries(Object.entries(handlers).map(([name, call]) => [
              name, (input: unknown) => call(input, {
                signal: new AbortController().signal,
                error: (type: string, message: string, data: unknown) => ({ type, message, data }),
              }),
            ])) as Client
            return { events: { emit: async () => {} }, dispose: async () => {} }
          },
        },
      })
      if (dispose) disposers.push(dispose)
      if (!client) throw new Error("Missing Workboard RPC registration")
      expect(await client.storageInfo({})).toEqual({ pluginDataDir: expected, tracking: true, scopedRecovery: true })
      return client
    }
    const first = await start(root)
    const second = await start(expected)
    const target = { server: "remote", sessionId: "ses_target" }
    const issue = await first.create({ requestId: crypto.randomUUID(), body: "Shared issue", target })
    const key = { issueId: issue.id, messageId: issue.root.id }
    const attempt = { ...key, requestId: crypto.randomUUID() }
    const claim = await first.claimDelivery(attempt)
    expect(claim.claimed).toBe(true)
    await first.finishDelivery({ ...attempt, state: "unknown" })
    const proof = { ...key, target, promptId: claim.delivery.promptId }
    await expect(second.reconcileDelivery({ ...proof, target: { ...target, server: "local" } })).rejects.toMatchObject({
      type: "delivery_conflict", data: { recovery: "check_delivery" },
    })
    expect((await second.reconcileDelivery(proof)).state).toBe("sent")
    expect((await second.get({ issueId: issue.id })).root.body).toBe("Shared issue")
    while (disposers.length) await disposers.pop()!()
    const reopened = await start(root)
    expect((await reopened.reconcileDelivery(proof)).state).toBe("sent")
    expect((await reopened.claimDelivery({ ...key, requestId: crypto.randomUUID() })).claimed).toBe(false)
    expect((await reopened.list({})).issues.map(item => item.id)).toEqual([issue.id])
    expect(statSync(join(expected, "workboard.sqlite3")).size).toBeGreaterThan(0)
  } finally {
    while (disposers.length) await disposers.pop()!()
    if (previous === undefined) delete process.env.RUNE_DIRS_ROOT
    else process.env.RUNE_DIRS_ROOT = previous
  }
})
