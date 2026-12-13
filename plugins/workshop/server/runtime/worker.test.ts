import assert from "node:assert/strict"
import { test } from "node:test"
import { AdapterError, Controller } from "./api.ts"
import { workerSsh } from "./worker.ts"

const unavailable = () => new AdapterError("worker_unavailable", false, "worker_unavailable")

test("warm shells keep the read-only endpoint fast path", async () => {
  const calls: string[] = []
  class API extends Controller {
    override async call(method: string, route: string) {
      calls.push(`${method} ${route}`)
      return { ssh: { generation: "verified" } }
    }
  }
  assert.deepEqual(await workerSsh(new API("test"), new AbortController().signal), { generation: "verified" })
  assert.deepEqual(calls, ["GET /worker/ssh"])
})

test("stopped workers advance through startup before exposing SSH", async () => {
  const calls: string[] = []
  class API extends Controller {
    override async call(method: string, route: string) {
      calls.push(`${method} ${route}`)
      if (method === "GET") throw unavailable()
      if (calls.length === 2) return { status: "pending", phase: "start" }
      return { status: "ready", ssh: { generation: "new-verified" } }
    }
  }
  assert.deepEqual(await workerSsh(new API("test"), new AbortController().signal), { generation: "new-verified" })
  assert.deepEqual(calls, ["GET /worker/ssh", "PUT /worker/advance", "PUT /worker/advance"])
})

test("worker startup retries a busy ledger but not identity or authorization errors", async () => {
  let advances = 0
  class API extends Controller {
    override async call(method: string) {
      if (method === "GET") throw unavailable()
      if (++advances === 1) throw new AdapterError("busy", true, "busy")
      return { status: "ready", ssh: {} }
    }
  }
  await workerSsh(new API("test"), new AbortController().signal)
  assert.equal(advances, 2)
  for (const code of ["forbidden", "invalid_response"]) {
    let calls = 0
    const error = new AdapterError(code, true, code)
    class Rejected extends Controller {
      override async call() { calls++; throw error }
    }
    await assert.rejects(workerSsh(new Rejected("test"), new AbortController().signal), value => value === error)
    assert.equal(calls, 1)
  }
})

test("cancelling startup prevents any further advance requests", async () => {
  const cancellation = new AbortController()
  const reason = new Error("cancel startup")
  let advances = 0
  class API extends Controller {
    override async call(method: string) {
      if (method === "GET") throw unavailable()
      advances++
      cancellation.abort(reason)
      return { status: "pending" }
    }
  }
  await assert.rejects(workerSsh(new API("test"), cancellation.signal), value => value === reason)
  assert.equal(advances, 1)
})
