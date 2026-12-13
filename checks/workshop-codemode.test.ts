import { expect, mock, test } from "bun:test"
import { readFile, unlink } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const calls: string[] = []
const launched: unknown[] = []
const dispatched = Promise.withResolvers<void>()
const ended = Promise.withResolvers<any>()
const resteered = Promise.withResolvers<void>()
const wakeCalls: unknown[] = []
mock.module("@opencode/plugin", () => ({
  Plugin: { define: (plugin: unknown) => plugin },
}))
const directory = process.env.WORKSHOP_PLUGIN
const entry = directory
  ? pathToFileURL(`${directory}/index.ts`)
  : new URL("../plugins/workshop/server/index.ts", import.meta.url)

const processModule = new URL("./runtime/process.ts", entry).href
const actualProcess = await import(processModule)
mock.module(processModule, () => ({
  ...actualProcess,
  capture: async (argv: string[]) => {
    if (argv[2] === "get") {
      expect(argv[3]).toBe("/api/session/ses_test/inbox")
      return { output: Buffer.from(JSON.stringify({ data: [
        { id: "msg_other", type: "synthetic", delivery: "steer", payload: { metadata: { source: "shell", shellID: "sh_other" } } },
        { id: "msg_build", type: "synthetic", delivery: "steer", payload: { metadata: { source: "shell", shellID: "sh_build" } } },
      ] })) }
    }
    if (argv[2] === "patch") {
      wakeCalls.push([argv[3], JSON.parse(argv[5]).delivery])
      if (wakeCalls.length === 2) resteered.resolve()
      return { code: 0 }
    }
    const { command } = JSON.parse(argv[5])
    expect(argv.slice(0, 5)).toEqual(["opencode", "api", "post",
      command.startsWith("# Workshop Task") ? "/api/session/ses_test/shell" : "/api/shell?location%5Bdirectory%5D=%2Fcheckout", "--data"])
    const path = command.split("'").at(-2)
    expect(path).toEndWith(".request.json")
    launched.push({ command, job: JSON.parse(await readFile(path, "utf8")) })
    await unlink(path)
    if (launched.length === 3) dispatched.resolve()
    return { code: 0 }
  },
}))
const runtimeModule = new URL("./runtime/index.ts", entry).href
const { forwardPorts } = await import(runtimeModule)
mock.module(runtimeModule, () => ({
  forwardPorts,
  AdapterError: class extends Error {},
  createRuntime: (options: { configPath?: string; adb: string }) => {
    if (directory) {
      expect(options.configPath).toBe("/run/workshop-test.json")
      expect(options.adb).toMatch(/^\/nix\/store\/.*\/bin\/adb$/)
    }
    return async (operation: string, payload: { sessionId: string; directory?: string; checkoutCwd?: string }) => {
      if (operation !== "shell") expect(payload.sessionId).toBe("ses_test")
      calls.push(operation)
      if (operation === "shell") return { exitCode: 7, stdout: "probe", stderr: "diagnostic" }
      if (operation === "prepare") return { directory: "/selected-checkout", checkoutCwd: "subdir" }
      if (operation === "create") return { taskId: "a".repeat(32), state: "queued" }
      if (operation === "adb")
        return { exitCode: 0, stdout: "device", stderr: "", truncated: false }
      throw new Error(`Unexpected plugin operation: ${operation}`)
    }
  },
}))
const { default: plugin } = await import(entry.href)

test("Workshop exposes four Code Mode tools with stable IDs and checks permissions before dispatch", async () => {
  const namespace: string[] = []
  const catalog = new Map<string, any>()
  const checks: any[] = []
  const system: { type: string; text: string }[] = []
  const rejection = new Error("permission denied")
  let allowed = false
  const cleanup = await plugin.setup({
    location: { directory: "/checkout" },
    event: { subscribe: async function* () { yield await ended.promise } },
    session: {
      hook: async (
        name: string,
        callback: (event: { system: typeof system }) => void,
      ) => {
        expect(name).toBe("context")
        callback({ system })
      },
    },
    permission: {
      assert: async (check: unknown) => {
        checks.push(check)
        if (!allowed) throw rejection
      },
    },
    tool: {
      transform: async (register: Function) =>
        register({
          namespace: ({ name }: { name: string }) => namespace.push(name),
          add: (tool: any) =>
            catalog.set(`${tool.options.namespace}_${tool.name}`, tool),
        }),
    },
  } as any)
  try {
    const guidance = system.map(({ text }) => text).join("\n")
    expect(system).toEqual([
      {
        type: "text",
        text: await readFile(new URL("./guidance.md", entry), "utf8"),
      },
    ])
    const plain = guidance.replaceAll("`", "").replace(/\s+/g, " ")
    expect(plain).toContain(
      "Every setup script you add must check only the network dependencies it actually needs before making changes.",
    )
    expect(plain).toContain(
      "Bound each check with a timeout. If a check fails, name the dependency and exit without making changes.",
    )
    expect(plain).toContain("Skip network checks if all dependencies are local.")
    expect(plain).toContain(
      "For unreliable dependencies, prefer pinned S3 mirror artifacts and verify their checksums before use.",
    )
    expect(plain).toContain(
      "Use yc storage s3 for all manual S3 operations.",
    )
    expect(plain).toContain(
      "The preinstalled yc is already authenticated on Workshop workers.",
    )
    expect(plain).toContain(
      "The static ~/.aws/credentials and ~/.aws/config files are for S3-backed cache tools and mounts, not manual yc operations.",
    )
    expect(plain).toContain("Never print or copy secrets")
    expect(plain).toContain("mirror/<artifact>/<version> first")
    expect(plain).toContain(
      "Reuse an existing version only if it matches the expected checksum",
    )
    expect(guidance).toContain("/workshop/cache/<project>/<tool>")
    expect(plain).toContain(
      "artifact locally and verify the expected checksum. Upload with yc storage s3 cp <LocalPath> <S3Uri> either from your machine using your own local yc credentials or from a Workshop worker using its existing yc authentication.",
    )
    expect(plain).toContain("Do not use the static AWS key for either upload.")
    expect(plain).toContain("Do not overwrite an existing object whose checksum differs.")
    expect(plain).toContain(
      "download a pinned mirror object with yc storage s3 cp <S3Uri> <LocalPath>; verify the pinned checksum before using it",
    )
    expect(plain).toContain("not secrets or source mirrors")
    expect(namespace).toEqual(["workshop"])
    expect([...catalog.keys()]).toEqual([
      "workshop_port_forward",
      "workshop_shell",
      "workshop_task",
      "workshop_task_resume",
      "workshop_task_status",
      "workshop_android_install",
      "workshop_android_adb",
      "workshop_android_preview",
    ])
    const context = {
      sessionID: "ses_test",
      agent: "build",
      messageID: "message",
      id: "call",
      signal: new AbortController().signal,
    }
    const inputs = [
      { command: "printf probe; exit 7" },
      { command: "make test" },
      { device: "phone", args: ["get-state"] },
      { device: "phone" },
    ]
    for (const [[id, tool], input] of [...catalog].filter(([id]) => !["workshop_port_forward", "workshop_task_resume", "workshop_task_status", "workshop_android_install"].includes(id)).map(
      (item, index) => [item, inputs[index]] as const,
    )) {
      expect(tool.options.codemode).toBe(true)
      await expect(tool.execute(input, context)).rejects.toBe(rejection)
      expect(checks.at(-1)).toMatchObject({
        action: id === "workshop_shell" ? "workshop_task" : id,
        sessionID: "ses_test",
        source: { type: "tool", messageID: "message", id: "call" },
        resources: [input.command ?? input.device],
      })
    }
    await expect(catalog.get("workshop_android_install").execute({ device: "phone", artifactRef: { taskId: "a".repeat(32), path: "out.apk" }, sha256: "b".repeat(64) }, context)).rejects.toBe(rejection)
    expect(checks.at(-1)).toMatchObject({ action: "workshop_android_adb", resources: ["phone"] })
    await expect(catalog.get("workshop_port_forward").execute({ remotePort: 8080 }, context)).rejects.toBe(rejection)
    expect(checks.at(-1)).toMatchObject({ action: "workshop_port_forward", resources: ["127.0.0.1:8080 -> 127.0.0.1:8080 via Workshop worker"] })
    expect(calls).toEqual([])
    allowed = true
    const invoke = async (id: string, input: unknown) =>
      JSON.parse((await catalog.get(id).execute(input, context)).content)
    expect(await invoke("workshop_shell", inputs[0])).toEqual({ exitCode: 7, stdout: "probe", stderr: "diagnostic" })
    expect(calls).toEqual(["shell"])
    expect(await invoke("workshop_task", inputs[1])).toEqual({
      requestId: expect.any(String),
      taskId: "a".repeat(32),
      state: "queued",
    })
    expect(await invoke("workshop_android_adb", inputs[2])).toMatchObject({
      exitCode: 0,
      stdout: "device",
    })
    expect(await invoke("workshop_android_preview", inputs[3])).toEqual({
      state: "opening",
      device: "phone",
    })
    await expect(invoke("workshop_port_forward", { remoteHost: "169.254.169.254", remotePort: 80 })).rejects.toThrow(/private IPv4/)
    expect(await invoke("workshop_port_forward", { remoteHost: "10.130.0.20", remotePort: 8080, localPort: 18080 })).toEqual({ endpoint: "127.0.0.1:18080", state: "queued" })
    expect(checks.at(-1)).toMatchObject({ resources: ["127.0.0.1:18080 -> 10.130.0.20:8080 via Workshop worker"] })
    expect(calls).toEqual(["shell", "prepare", "create", "adb"])
    await dispatched.promise
    ended.resolve({ data: { sessionID: "ses_test", shell: { id: "sh_build", command: (launched[0] as { command: string }).command } } })
    await resteered.promise
    expect(wakeCalls).toEqual([
      ["/api/session/ses_test/inbox/msg_build", "queue"],
      ["/api/session/ses_test/inbox/msg_build", "steer"],
    ])
    expect(launched).toMatchObject([
      { command: expect.stringMatching(/^# Workshop Task [a-f0-9]{8}\n/), job: { input: inputs[1], directory: "/selected-checkout", checkoutCwd: "subdir" } },
      { command: expect.stringContaining("'preview'"), job: { device: "phone", sessionId: "ses_test" } },
      { command: expect.stringContaining("'forward'"), job: { remoteHost: "10.130.0.20", remotePort: 8080, localPort: 18080 } },
    ])
  } finally {
    await cleanup?.()
  }
})
