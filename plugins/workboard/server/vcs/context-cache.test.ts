import { expect, test } from "bun:test"
import { contextCache } from "./context-cache.ts"

test("cancelling one context reader preserves peers, retirement rejects late results", async () => {
  const cache = contextCache()
  const cancel = new AbortController()
  const waiting = Promise.withResolvers<{ patch: string }>()
  let calls = 0
  const read = (signal?: AbortSignal) => cache.read("handle", "file", 12, signal, async () => {
    calls++
    return waiting.promise
  })
  const first = read(cancel.signal), second = read()
  cancel.abort(new Error("cancelled"))
  await expect(first).rejects.toThrow("cancelled")
  expect(calls).toBe(1)
  cache.release("handle")
  waiting.resolve({ patch: "obsolete" })
  await expect(second).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  await read()
  expect(calls).toBe(2)
})

test("wide context storage evicts by byte budget and skips oversized patches", async () => {
  const cache = contextCache(100)
  const calls: string[] = []
  const read = (path: string) => cache.read("h", path, 12, undefined, async () => {
    calls.push(path)
    return { patch: "x".repeat(path === "large" ? 100 : 10) }
  })
  for (const path of ["a", "b", "a", "c", "a", "b", "large", "large"]) await read(path)
  expect(calls).toEqual(["a", "b", "c", "b", "large", "large"])
})
