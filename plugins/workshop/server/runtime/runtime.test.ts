import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { chmod, copyFile, lstat, mkdtemp, mkdir, open, readFile, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { adbResult, android, withAdbDeadline } from "./android.ts"
import { Controller } from "./api.ts"
import { artifacts, globMatch, prepare, provisionWorkspace, renew, selectCheckout, taskLaunch } from "./build.ts"
import { AdapterError, call, createRuntime } from "./index.ts"
import { capture, start, stop } from "./process.ts"
import { exists, jobDirectory, remove, snapshot, stateDirectory } from "./source.ts"
import { pinnedKey } from "./ssh.ts"

const signal = new AbortController().signal

test("concurrent renewals of one lease preserve each minted proof until verification", async () => {
  const lease = randomUUID(), putStarted = Promise.withResolvers<void>(), releasePut = Promise.withResolvers<void>()
  let latest: string | undefined, minted = 0
  const connection = { async task() { return { transportProof: latest = (++minted).toString(16).padStart(64, "0") } } }
  class Verifier extends Controller {
    override async call(...[method, route, options]: Parameters<Controller["call"]>) {
      assert.equal(method, "PUT")
      assert.equal(route, `/leases/${lease}/renew`)
      assert.equal(options?.body?.workerGeneration, 7)
      if (options?.body?.transportProof === "1".padStart(64, "0")) {
        putStarted.resolve()
        await releasePut.promise
      }
      assert.equal(options?.body?.transportProof, latest, "proof_mismatch")
      latest = undefined
      return {}
    }
  }
  const first = renew(new Verifier("test"), connection, lease, 7, signal)
  await putStarted.promise
  const second = renew(new Verifier("test"), connection, lease, 7, signal)
  const both = Promise.allSettled([first, second])
  try { await Bun.sleep(150) } finally { releasePut.resolve() }
  assert.deepEqual(await both, [{ status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined }])
  assert.equal(minted, 2)
})

test("renewal cancellation skips queued proof minting and holds the lock through a submitted PUT", async () => {
  const lease = randomUUID(), putStarted = Promise.withResolvers<void>(), releasePut = Promise.withResolvers<void>()
  const active = new AbortController(), queued = new AbortController()
  const reason = new Error("cancel renewal")
  let minted = 0, puts = 0
  const connection = { async task() { minted++; return { transportProof: "a".repeat(64) } } }
  class Verifier extends Controller {
    override async call(...[, , options]: Parameters<Controller["call"]>) {
      assert.equal(options?.signal, null)
      if (++puts === 1) {
        putStarted.resolve()
        await releasePut.promise
      }
      return {}
    }
  }
  const first = assert.rejects(renew(new Verifier("test", active.signal), connection, lease, 7, active.signal), (error) => error === reason)
  await putStarted.promise
  const waiting = assert.rejects(renew(new Verifier("test"), connection, lease, 7, queued.signal), (error) => error === reason)
  const next = renew(new Verifier("test"), connection, lease, 7, signal)
  try {
    await Bun.sleep(150)
    active.abort(reason)
    queued.abort(reason)
    await waiting
    await Bun.sleep(150)
    assert.equal(minted, 1)
  } finally {
    releasePut.resolve()
    await Promise.all([first, next])
  }
  assert.equal(minted, 2)
  assert.equal(puts, 2)
})

test("separate plugin processes share the same lease renewal lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workshop-renew-test-"))
  const ready = join(directory, "ready"), minted = join(directory, "minted"), lease = randomUUID()
  const putStarted = Promise.withResolvers<void>(), releasePut = Promise.withResolvers<void>()
  class Verifier extends Controller {
    override async call() {
      putStarted.resolve()
      await releasePut.promise
      return {}
    }
  }
  const first = renew(new Verifier("test"), { async task() { return { transportProof: "a".repeat(64) } } }, lease, 7, signal)
  await putStarted.promise
  const child = start([process.execPath, fileURLToPath(new URL("./renew-test-child.ts", import.meta.url)), lease, ready, minted], { stdio: "inherit" })
  try {
    const deadline = performance.now() + 3000
    while (!await exists(ready) && !child.done && performance.now() < deadline) await Bun.sleep(20)
    assert.ok(await exists(ready), "second process started")
    await Bun.sleep(150)
    assert.ok(!await exists(minted), "second process has not overwritten the proof")
    releasePut.resolve()
    assert.equal(await child.closed, 0)
    assert.ok(await exists(minted))
  } finally {
    releasePut.resolve()
    await stop(child)
    await first
    await remove(directory)
  }
})

test("absolute and explicit sibling cwd select the intended checkout without capturing neighboring files", async () => {
  const parent = await mkdtemp(join(tmpdir(), "workshop-checkouts-"))
  const session = join(parent, "session"), sibling = join(parent, "sibling"), nested = join(sibling, "some dir")
  const key = randomUUID()
  const local = await jobDirectory(key)
  try {
    await mkdir(session)
    await mkdir(nested, { recursive: true })
    for (const directory of [session, sibling]) await capture(["git", "init", "-q", directory], { timeout: 5000 })
    await writeFile(join(session, "session-only"), "session")
    await writeFile(join(parent, "not-in-git"), "neighbor")
    await writeFile(join(nested, "file"), "selected")
    await writeFile(join(nested, ".env"), "excluded fixture")
    await symlink(nested, join(session, "escape"))
    const expected = { directory: sibling, checkoutCwd: "some dir" }
    assert.deepEqual(await selectCheckout(session, "../sibling/some dir", signal), expected)
    await assert.rejects(selectCheckout(session, "escape", signal), /symlink/)
    await assert.rejects(selectCheckout(session, parent, signal))
    const input = { cwd: nested, command: "pwd" }
    assert.deepEqual(await prepare({ directory: session, key, input }, signal), expected)
    assert.deepEqual(JSON.parse(await readFile(join(local, "manifest.json"), "utf8")).map(({ path }: { path: string }) => path), ["some dir/file"])
    assert.equal(taskLaunch("/admitted", input, expected.checkoutCwd).workspace, "/admitted/some dir")
  } finally { await remove(local); await remove(parent) }
})

test("remote cwd is a literal argv value and does not change the runner workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workshop-cwd-"))
  try {
    const remoteCwd = join(directory, "$(false);it's literal")
    await mkdir(remoteCwd)
    const launch = taskLaunch(directory, { remoteCwd, command: "pwd" }, ".")
    assert.equal(launch.workspace, directory)
    assert.equal(launch.command[0], "/bin/bash")
    assert.equal((await capture(["bash", ...launch.command.slice(1)], { timeout: 5000 })).output.toString().trimEnd(), remoteCwd)
    assert.throws(() => taskLaunch(directory, { remoteCwd: "relative", command: "pwd" }, "."), /absolute worker path/)
  } finally { await remove(directory) }
})

test("worker artifacts use confined, separate local namespaces and reject transport traversal", async () => {
  const parent = await mkdtemp(join(tmpdir(), "workshop-artifacts-"))
  const destination = join(parent, "artifacts"), workspace = join(parent, "checkout"), remote = join(parent, "worker output")
  try {
    await mkdir(workspace)
    await mkdir(remote)
    await writeFile(join(workspace, "result"), "checkout")
    await writeFile(join(remote, "result"), "worker")
    const connection = {
      command: async (argv: string[]) => (await capture(argv, { timeout: 5000 })).output,
      sync: async (target: string, root: string, paths?: string[]) => {
        assert.ok(root === workspace || root === "/")
        for (const path of paths ?? []) {
          const output = join(target, path)
          await mkdir(join(output, ".."), { recursive: true })
          await copyFile(join(root, path), output)
        }
      },
    }
    const paths = await artifacts(connection, workspace, ["./result", `${remote}/**/res*`, `${remote}/result`], destination)
    assert.deepEqual(paths, [join(destination, "checkout/result"), join(destination, "remote", remote.slice(1), "result")])
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(path, "utf8"))), ["checkout", "worker"])
    const apk = Buffer.alloc(24 * 1024 * 1024, 0xab)
    await writeFile(join(workspace, "probe.apk"), apk)
    const [downloaded] = await artifacts(connection, workspace, ["probe.apk"], join(parent, "apk-artifacts"))
    assert.equal(createHash("sha256").update(await readFile(downloaded)).digest("hex"), createHash("sha256").update(apk).digest("hex"))
    await assert.rejects(artifacts(connection, workspace, ["../result"], destination), /absolute worker path/)
    await assert.rejects(artifacts({ ...connection, command: async () => Buffer.from("../forged\0") }, workspace, ["**"], destination), /transport path/)
    const rejected = join(parent, "rejected-artifacts")
    await assert.rejects(artifacts({
      command: async (argv: string[]) => Buffer.from(argv[0] === "sha256sum" ? `${"a".repeat(64)}  link/result\0` : "link/result\0"),
      sync: async (target: string) => symlink(remote, join(target, "link")),
    }, workspace, ["**"], rejected), /must not traverse symlinks/)
    assert.equal(await exists(rejected), false)
    await assert.rejects(artifacts({ ...connection, sync: async (target: string) => {
      await writeFile(join(target, "result"), "corrupt")
    } }, workspace, ["result"], rejected), /SHA-256 mismatch/)
    assert.equal(await exists(rejected), false)
    assert.equal(await readFile(join(remote, "result"), "utf8"), "worker")
  } finally { await remove(parent) }
})

test("ADB cancellation releases a queued lease without waiting for release", async () => {
  const config = { functionId: "test", organizationId: "test", login: "test" }
  const lease = { id: "a".repeat(32), sessionId: "prior-session", state: "queued" }
  const cleanup = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const original = Controller.prototype.call
  Controller.prototype.call = async function (method, route) {
    if (method === "POST") return lease
    assert.equal(method, "DELETE")
    assert.equal(route, `/leases/${lease.id}`)
    assert.equal(this.signal, undefined)
    cleanup.resolve()
    await finish.promise
    return { state: "released" }
  }
  try {
    await assert.rejects(android(new Controller("test"), config, { device: "test", key: "key", sessionId: "session", args: ["shell", "true"], timeoutSeconds: 1 }, false, AbortSignal.timeout(50), "unused"), { name: "TimeoutError" })
    await cleanup.promise
  } finally {
    finish.resolve()
    Controller.prototype.call = original
  }
})

test("ADB deadline returns during a stalled lease renewal and preserves caller abort", async () => {
  const renew = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  const result = await withAdbDeadline(20, signal, async (inner, stage) => {
    stage("renewing the Android lease")
    try {
      await renew.promise
      inner.throwIfAborted()
      assert.fail("must not launch ADB after the deadline")
    } finally { cleanup.resolve() }
  })
  assert.equal(result.exitCode, 124)
  assert.equal(result.stderr, "Android ADB timed out while renewing the Android lease")
  renew.resolve()
  await cleanup.promise

  const caller = new AbortController()
  const reason = new Error("caller cancelled")
  const cancelled = withAdbDeadline(1000, caller.signal, () => new Promise(() => {}))
  caller.abort(reason)
  await assert.rejects(cancelled, (error) => error === reason)
})

test("ADB cancellation releases a lease returned after cancellation", async () => {
  const config = { functionId: "test", organizationId: "test", login: "test" }
  const creation = Promise.withResolvers<{ id: string; sessionId: string; state: string }>()
  const released = Promise.withResolvers<string>()
  const original = Controller.prototype.call
  Controller.prototype.call = async function (method, route) {
    assert.equal(this.signal, undefined)
    if (method === "POST") return creation.promise
    assert.equal(method, "DELETE")
    released.resolve(route)
    return { state: "released" }
  }
  try {
    await assert.rejects(android(new Controller("test"), config, { device: "test", key: "key", sessionId: "session", args: ["shell", "true"], timeoutSeconds: 1 }, false, AbortSignal.timeout(50), "unused"), { name: "TimeoutError" })
    const id = "b".repeat(32)
    creation.resolve({ id, sessionId: "session", state: "queued" })
    assert.equal(await released.promise, `/leases/${id}`)
  } finally { Controller.prototype.call = original }
})

test("ADB startup does not consume execution time and stage changes do not reset it", async () => {
  const result = await withAdbDeadline(1000, signal, async (inner, stage) => {
    await Bun.sleep(75)
    assert.equal(inner.aborted, false)
    stage("running the ADB command")
    stage("renewing the Android lease")
    stage("running the ADB command")
    await new Promise<void>(resolve => inner.addEventListener("abort", () => resolve(), { once: true }))
    return { exitCode: 0 }
  }, 50)
  assert.equal(result.exitCode, 124)
  assert.match(String(result.stderr), /running the ADB command/)
})

test("materializes a tracked Prisma schema link without transporting symlinks or ignored files", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-source-"))
  try {
    const repo = join(root, "repo"), destination = join(root, "snapshot")
    const schema = "backend/_schema", alias = "backend/postgresql/_schema"
    await mkdir(join(repo, schema), { recursive: true })
    await mkdir(join(repo, "backend/postgresql"))
    await capture(["git", "-C", repo, "init", "-q"], { timeout: 5000 })
    await writeFile(join(repo, schema, "model.prisma"), "working model", { mode: 0o755 })
    await writeFile(join(repo, schema, "ignored.prisma"), "not uploaded")
    await writeFile(join(repo, ".workshopignore"), `${schema}/ignored.prisma\n`)
    await symlink("../_schema", join(repo, alias))
    await capture(["git", "-C", repo, "add", "backend"], { timeout: 5000 })
    await snapshot(repo, destination, signal)
    const local = join(destination, "tree", alias)
    assert.ok((await lstat(local)).isDirectory())
    assert.equal(await readFile(join(local, "model.prisma"), "utf8"), "working model")
    assert.equal((await stat(join(local, "model.prisma"))).mode & 0o777, 0o755)
    assert.equal(await exists(join(local, "ignored.prisma")), false)
    const entries = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"))
    assert.deepEqual(entries.find((entry: { path: string }) => entry.path === `${alias}/model.prisma`), {
      path: `${alias}/model.prisma`, executable: true, digest: createHash("sha256").update("working model").digest("hex"),
    })

    await remove(join(repo, alias))
    await mkdir(join(root, "outside"))
    await writeFile(join(root, "outside/model.prisma"), "must not upload")
    await symlink("../../../outside", join(repo, alias))
    const rejected = join(root, "rejected")
    await assert.rejects(snapshot(repo, rejected, signal), /tracked symlink must point to captured source inside the checkout/)
    assert.equal(await exists(rejected), false)
  } finally { await remove(root) }
})

test("captures immutable source under the unversioned state directory, without recognizing legacy snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-test-"))
  const previous = process.env.XDG_STATE_HOME
  const state = process.env.XDG_STATE_HOME = join(root, "state")
  try {
    const repo = join(root, "repo")
    await mkdir(repo)
    await capture(["git", "-C", repo, "init", "-q"], { timeout: 5000 })
    await writeFile(join(repo, ".gitignore"), "tracked-ignored\n")
    await writeFile(join(repo, "tracked-ignored"), "not uploaded")
    await capture(["git", "-C", repo, "add", "-f", "tracked-ignored"], { timeout: 5000 })
    await writeFile(join(repo, ".workshopignore"), "ignored\n")
    await writeFile(join(repo, "ignored"), "not uploaded")
    await writeFile(join(repo, ".env"), "not uploaded")
    await writeFile(join(repo, "café"), "one", { mode: 0o755 })
    const job = { directory: repo, key: randomUUID(), input: { command: "make" } }
    const legacy = join(state, "workshop-v2", job.key)
    await mkdir(legacy, { recursive: true })
    await writeFile(join(legacy, "manifest.json"), "legacy")
    assert.deepEqual(await call("prepare", job, signal), { directory: repo, checkoutCwd: "." })
    const local = join(state, "workshop", job.key)
    const manifest = await readFile(join(local, "manifest.json"), "utf8")
    assert.ok(manifest.includes('"executable":true,"path":"caf\\u00e9"'))
    for (const name of ["ignored", "tracked-ignored", ".env"]) assert.equal(await exists(join(local, "tree", name)), false)
    await writeFile(join(repo, "café"), "two")
    await call("prepare", job, signal)
    assert.equal(await readFile(join(local, "tree", "café"), "utf8"), "one")
    assert.equal((await stat(join(local, "tree", "café"))).mode & 0o777, 0o755)
    await call("discard", job, signal)
    assert.equal(await exists(local), false)
    assert.equal(await readFile(join(legacy, "manifest.json"), "utf8"), "legacy")
    await symlink(join(root, "private"), join(repo, "link"))
    await assert.rejects(call("prepare", job, signal), (error) => error instanceof AdapterError && !error.retryable)
    assert.equal(await exists(local), false)
    await remove(join(repo, "link"))
    await mkdir(join(repo, "_schema"))
    await writeFile(join(repo, "_schema/model.prisma"), "tracked model")
    await capture(["git", "-C", repo, "add", "_schema/model.prisma"], { timeout: 5000 })
    await remove(join(repo, "_schema"))
    await mkdir(join(root, "private"))
    await writeFile(join(root, "private/model.prisma"), "must not upload")
    await symlink(join(root, "private"), join(repo, "_schema"))
    await assert.rejects(call("prepare", job, signal), /cannot snapshot "_schema(?:\/model\.prisma)?": source paths must not traverse symlinks/)
    assert.equal(await exists(local), false)

    const stdout = await open(join(root, "out"), "wx+"), stderr = await open(join(root, "err"), "wx+")
    try {
      await stdout.writeFile(Buffer.from([0, 255]))
      const result = await adbResult(stdout, stderr, 0)
      assert.ok("file" in result && result.file?.startsWith(join(state, "workshop", "adb-")))
      assert.deepEqual(await readFile(result.file!), Buffer.from([0, 255]))
      assert.equal((await stat(result.file!)).mode & 0o777, 0o600)
    } finally { await stdout.close(); await stderr.close() }
    const home = process.env.HOME
    try {
      delete process.env.XDG_STATE_HOME
      process.env.HOME = root
      assert.equal(await stateDirectory(), join(root, ".local/state/workshop"))
    } finally { if (home === undefined) delete process.env.HOME; else process.env.HOME = home }
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    await remove(root)
  }
})

test("keeps /v1 controller request envelopes and retry classification", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-api-"))
  const previous = process.env.PATH
  const previousRequest = process.env.WORKSHOP_TEST_REQUEST
  const previousResponse = process.env.WORKSHOP_TEST_RESPONSE
  const outputPath = join(root, "request")
  const responsePath = join(root, "response")
  process.env.PATH = `${root}:${previous}`
  process.env.WORKSHOP_TEST_REQUEST = outputPath
  process.env.WORKSHOP_TEST_RESPONSE = responsePath
  try {
    const fake = join(root, "yc")
    await copyFile(new URL("./fixtures/yc", import.meta.url), fake)
    await chmod(fake, 0o700)
    const respond = (statusCode: number, body: object) => writeFile(responsePath, JSON.stringify({ statusCode, body: JSON.stringify(body) }))
    const api = new Controller("id")
    await respond(200, { state: "ready" })
    assert.deepEqual(await api.call("GET", "/tasks/example"), { state: "ready" })
    const request = JSON.parse(await readFile(outputPath, "utf8"))
    assert.deepEqual(request, { httpMethod: "GET", path: "/v1/tasks/example", queryStringParameters: {}, headers: {}, body: "{}" })
    await respond(503, { code: "busy", message: "later", retryable: true })
    await assert.rejects(api.call("GET", "/tasks/example"), (error) => error instanceof AdapterError && error.retryable && error.message === "busy: later")
    const calls = async () => (await readFile(`${outputPath}.calls`, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const quota = "ERROR: rpc error: code = ResourceExhausted desc = Concurrent requests zone limit 1 exceeded\nprivate-log-detail"
    await respond(202, { id: "original" })
    await writeFile(`${responsePath}.once`, quota)
    const before = (await calls()).length
    const admission = api.call("POST", "/tasks", { key: "original-key", body: { test: true } })
    const cancelled = new AbortController()
    const queued = new Controller("id").call("GET", "/cancelled", { signal: cancelled.signal })
    const reason = new Error("cancelled while queued")
    cancelled.abort(reason)
    await assert.rejects(queued, (error) => error === reason)
    const next = new Controller("id").call("POST", "/next")
    assert.deepEqual(await admission, { id: "original" })
    await next
    const requests = (await calls()).slice(before)
    assert.deepEqual(requests.map((request) => request.path), ["/v1/tasks", "/v1/tasks", "/v1/next"])
    assert.deepEqual(requests[1], requests[0])
    assert.deepEqual(requests[0].headers, { "Idempotency-Key": "original-key" })

    await writeFile(`${responsePath}.error`, "PermissionDenied: private-log-detail")
    await assert.rejects(api.call("GET", "/events"), /^Error: invoke_failed: YC CLI exited with status 1; Check the personal YC profile and its permission to invoke the Workshop function$/)
    assert.equal((await calls()).length, before + 4)

    await writeFile(`${responsePath}.error`, quota)
    await assert.rejects(api.call("GET", "/events"), (error) => error instanceof AdapterError && error.retryable && error.message.startsWith("invoke_busy:") && !error.message.includes("private-log-detail"))
    assert.equal((await calls()).length, before + 8)

  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
    if (previousRequest === undefined) delete process.env.WORKSHOP_TEST_REQUEST
    else process.env.WORKSHOP_TEST_REQUEST = previousRequest
    if (previousResponse === undefined) delete process.env.WORKSHOP_TEST_RESPONSE
    else process.env.WORKSHOP_TEST_RESPONSE = previousResponse
    await remove(root)
  }
})

test("artifact globs are full path matches and host pins reject nonmatching keys", () => {
  assert.equal(globMatch("dist/.x.apk", "**/*.apk"), true)
  assert.equal(globMatch(".x.apk", "**/*.apk"), true)
  assert.equal(globMatch("dist/nested/x.apk", "dist/*.apk"), false)
  assert.equal(globMatch("dist/z.apk", "dist/[!a-c].apk"), true)
  const blob = Buffer.from("host-key")
  const key = `ssh-ed25519 ${blob.toString("base64")}`
  const digest = createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")
  assert.equal(pinnedKey(`example ${key}`, `SHA256:${digest}`), `workshop-pinned ${key}\n`)
  assert.throws(() => pinnedKey(`example ${key}`, "SHA256:other"), /did not match/)
})

test("provisions only the admitted dedicated workspace", async () => {
  const id = "a".repeat(32)
  await provisionWorkspace({ task: async (action, data) => {
    assert.equal(action, "workspace")
    assert.deepEqual(data, { id })
    return { workspace: `/var/lib/workshop-workspaces/${id}` }
  } }, id)
  await assert.rejects(provisionWorkspace({ task: async () => ({ workspace: "/home/workshop" }) }, id), /unexpected workspace path/)
})

test("abort terminates the subprocess and preserves the cancellation reason", async () => {
  const controller = new AbortController()
  const reason = new Error("cancelled")
  const pending = capture(["sleep", "60"], { signal: controller.signal, timeout: 60_000 })
  controller.abort(reason)
  await assert.rejects(pending, (error) => error === reason)
})
