import { expect, test } from "bun:test"
import { shellTransport, type Connection } from "./ssh.ts"

test("shell commands share one endpoint lookup and SSH master", async () => {
  let opens = 0, lookups = 0
  const closed = Promise.withResolvers<number>()
  const transport = shellTransport(async (_config, _ssh, _signal, use) => {
    opens++
    return await use({
      alive: true,
      master: { closed: closed.promise },
      shell: async (command: string) => ({ exitCode: 0, stdout: command, stderr: "" }),
    } as Connection)
  })
  const run = (command: string) => transport.run({ functionId: "test", organizationId: "test", login: "test" }, async () => {
    lookups++
    return {}
  }, command, undefined, 10, new AbortController().signal)
  try {
    expect((await Promise.all([run("one"), run("two")])).map(result => result.stdout)).toEqual(["one", "two"])
    expect((await run("three")).stdout).toBe("three")
    expect({ opens, lookups }).toEqual({ opens: 1, lookups: 1 })
  } finally { transport.dispose() }
})

test("a failed dispatched shell command is never replayed", async () => {
  let opens = 0, dispatches = 0
  const failure = new Error("connection lost after dispatch")
  const transport = shellTransport(async (_config, _ssh, _signal, use) => {
    opens++
    return await use({
      alive: true,
      master: { closed: new Promise<number>(() => {}) },
      shell: async () => { dispatches++; throw failure },
    } as unknown as Connection)
  })
  try {
    await expect(transport.run({ functionId: "test", organizationId: "test", login: "test" },
      async () => ({}), "non-idempotent command", undefined, 10, new AbortController().signal)).rejects.toBe(failure)
    expect({ opens, dispatches }).toEqual({ opens: 1, dispatches: 1 })
  } finally { transport.dispose() }
})
