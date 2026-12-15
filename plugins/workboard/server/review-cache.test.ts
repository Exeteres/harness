import { expect, test } from "bun:test"
import { reviewCache } from "./review-cache.ts"
import { createRegistry, ProviderError } from "./vcs/index.ts"
import { contextView } from "../review/context.ts"
import { attachReview } from "./review-service.ts"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = `
const {version,id,method,params} = await Bun.stdin.json()
const reply = result => console.log(JSON.stringify({version,id,result}))
console.error(method)
const comparison = {comparisonId:'token',snapshotId:'s',mode:'all',baseRevision:null,headRevision:null}
if (method === 'provider.describe') reply({name:'Example',versions:[1],capabilities:{comparisonModes:['all'],
  contextExpansion:true,untrackedFiles:false,renames:true,immutableSnapshots:false,comparisonLoad:true}})
else if (method === 'worktree.list') reply({worktrees:Array.from({length:1095},(_,i)=>({id:String(i),repositoryId:'r',
  name:'checkout',root:'/fixtures/'+i,branch:null,availability:i?'unavailable':'available'}))})
else if (method === 'comparison.resolve') reply(comparison)
else if (method === 'comparison.load') {
  if(params.repositoryId!=='r'||params.worktreeId!=='0'||params.mode!=='all'||params.context!==4) process.exit(1)
  const path = params.cursor ? 'last' : 'first'
  const patch = '@@ -1,9 +1,9 @@\\n 1\\n 2\\n 3\\n 4\\n-before\\n+after\\n 6\\n 7\\n 8\\n 9\\n'
  reply({comparison,files:[{path,status:'modified',binary:false}],diffs:[{path,format:'unified',patch,binary:false,truncated:false}],
    nextCursor:params.cursor?null:'second'})
} else process.exit(2)`

function fixture(source = script) {
  const calls: string[] = []
  const registry = createRegistry({ git: false, providers: { sample: { command: [process.execPath, "-e", source] } },
    diagnostics: message => calls.push(message.trim()) })
  return { calls, registry }
}

test("compatible locations share a live scheduler until last detach, with isolated config and foreground handles", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-locations-"))
  const alias = join(root, "alias")
  const options = { git: false as const, providers: { sample: { command: [process.execPath, "-e", script.replace("length:1095", "length:1")] } } }
  const ready = Promise.withResolvers<void>()
  const first = attachReview(root, options, async () => [])
  symlinkSync(root, alias)
  const second = attachReview(alias, options, async () => [])
  const other = attachReview(root, { git: false }, async () => [])
  try {
    expect(first.cache).toBe(second.cache)
    expect(first.cache).not.toBe(other.cache)
    expect(first.prefix).not.toBe(second.prefix)
    const input = { clientId: second.prefix + "test", mode: "all" as const }
    first.cache.listeners.add(() => ready.resolve())
    await ready.promise
    await first.detach()
    const tree = second.cache.track(input).rows[0].tree
    const foreground = await second.provider("comparison.resolve", { ...tree, mode: "all" })
    await expect(first.provider("comparison.files", foreground)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
    await second.detach()
    expect(() => second.cache.track(input)).toThrow("stopped")
  } finally {
    await Promise.all([first.detach(), second.detach(), other.detach()])
    rmSync(root, { recursive: true, force: true })
  }
})

const incremental = script.replace("comparisonLoad:true", "comparisonLoad:true,comparisonUpdate:true")
  .replace("nextCursor:", "totalFiles:2,nextCursor:")

function delta(change: string) {
  return incremental.replace("else process.exit(2)", `else if (method === 'comparison.update') {
    if(params.comparisonId!=='token'||params.snapshotId!=='s'||params.repositoryId!=='r'||params.worktreeId!=='0'||
      params.context!==4||params.paths.join(',')!=='first') process.exit(3)
    const file = {path:'renamed',oldPath:'first',status:'renamed',binary:false}
    const result = {previousSnapshotId:'s',comparison:{...comparison,snapshotId:'s2',comparisonId:'token2'},
      files:[file],diffs:[{path:'renamed',format:'unified',patch:'+new',binary:false,truncated:false}],removedPaths:['first']}
    ${change}
  } else process.exit(2)`)
}

test("external restart resolves a fresh bound handle and reuses only an exact checkpoint", async () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "review-provider-"))
  const calls: string[] = []
  const source = incremental.replace("length:1095", "length:1")
    .replace("snapshotId:'s'", "snapshotId:await Bun.file(process.argv.at(-1)).text()")
  const marker = join(dataDirectory, "fixture")
  async function restart(snapshot: string, id = "sample") {
    await Bun.write(marker, snapshot)
    const registry = createRegistry({ git: false, dataDirectory, diagnostics: message => calls.push(message.trim()),
      providers: { [id]: { command: [process.execPath, "-e", source, marker] } } })
    const { worktrees: [tree] } = await registry("worktree.list", {})
    const { comparison } = (await registry.warm(tree, "all", undefined, new AbortController().signal))!
    const { comparisonId } = comparison
    expect(comparison.snapshotId).toBe(snapshot)
    for (const context of [3, 4]) expect((await registry("comparison.diff", { comparisonId, path: "last", context })).patch).toContain("+after")
    registry.release(comparisonId)
    return comparisonId
  }
  try {
    const first = await restart("s")
    calls.length = 0
    expect(await restart("s")).not.toBe(first)
    expect(calls).toEqual(["provider.describe", "worktree.list", "comparison.resolve"])
    await restart("s2")
    await restart("s2", "another")
    expect(calls.filter(method => method === "comparison.load")).toHaveLength(4)
  } finally { rmSync(dataDirectory, { recursive: true, force: true }) }
})

test("a native delta retains unaffected indexed bodies, scopes handles and atomically replaces renamed paths", async () => {
  const { registry, calls } = fixture(delta("reply(result)"))
  const { worktrees: [tree] } = await registry("worktree.list", {})
  const signal = new AbortController().signal
  const progress: unknown[] = []
  const first = (await registry.warm(tree, "all", undefined, signal, (...args) => progress.push(args)))!
  expect(progress).toEqual([[1, 2], [2, 2]])
  const next = (await registry.warm(tree, "all", "s", signal, undefined, new Set(["first"])))!
  const read = (comparisonId: string, path: string, context = 3) => registry("comparison.diff", { comparisonId, path, context })
  const before = first.comparison.comparisonId, after = next.comparison.comparisonId
  expect(before).not.toBe(after)
  expect((await read(before, "first")).patch).toContain("+after")
  await expect(read(after, "first")).rejects.toMatchObject({ code: "ACCESS_DENIED" })
  registry.release(before)
  for (const context of [3, 4]) {
    expect((await read(after, "last", context)).patch).toContain("+after")
    expect((await read(after, "renamed", context)).patch).toBe("+new")
  }
  expect(calls.slice(2)).toEqual(["comparison.load", "comparison.load", "comparison.update"])
  registry.release(after)
  await expect(read(after, "last")).rejects.toMatchObject({ code: "COMPARISON_STALE" })
})

test("reject partial or ambiguous deltas and restart a stale update from the first bulk page", async () => {
  for (const change of ["result.removedPaths=['../bad'];reply(result)", "result.diffs=[];reply(result)",
    "result.previousSnapshotId='other';reply(result)", "console.log(JSON.stringify({version,id,error:{code:'COMPARISON_STALE',message:'expired',retryable:true}}))"]) {
    const { registry, calls } = fixture(delta(change))
    const { worktrees: [tree] } = await registry("worktree.list", {})
    const signal = new AbortController().signal
    const first = (await registry.warm(tree, "all", undefined, signal))!
    const next = registry.warm(tree, "all", "s", signal, undefined, new Set(["first"]))
    if (change.startsWith("result.removed") || change.startsWith("result.diffs")) {
      await expect(next).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
    } else {
      const restored = (await next)!
      expect(restored.files).toEqual(first.files)
      expect(calls.slice(-3)).toEqual(["comparison.update", "comparison.load", "comparison.load"])
      registry.release(restored.comparison.comparisonId)
    }
    registry.release(first.comparison.comparisonId)
  }
})

test("startup warms only mounted roots, pages the inventory, and serves both contexts from the completed batch", async () => {
  const { calls, registry } = fixture()
  const ready = Promise.withResolvers<void>()
  const warm = registry.warm
  registry.warm = async (...args) => {
    const listing = await warm(...args)
    queueMicrotask(() => queueMicrotask(ready.resolve))
    return listing
  }
  const cache = reviewCache(registry, registry.providerIds)
  const input = { clientId: "window", mode: "all" as const }
  try {
    expect(cache.track(input).progress).toEqual({ stage: "discovering", done: 0, total: 0 })
    await ready.promise
    let page = cache.track(input)
    expect(page.reset).toBe(true)
    expect(page.remaining).toBe(995)
    expect(page).not.toHaveProperty("progress")
    const rows = [...page.rows]
    while (page.more) {
      page = cache.track({ ...input, after: page.next })
      expect(page.reset).toBe(false)
      expect(page).not.toHaveProperty("progress")
      rows.push(...page.rows)
    }
    expect(rows).toHaveLength(1095)
    expect(page.remaining).toBe(0)
    expect(page.complete).toBe(true)
    const unchanged = cache.track({ ...input, after: page.next })
    expect(unchanged.rows).toEqual([])
    expect(unchanged).not.toHaveProperty("progress")
    const active = rows.filter(r => r.comparison)
    expect(active).toHaveLength(1)
    const { tree, files, comparison } = active[0]
    expect(files?.map(f => f.path)).toEqual(["first", "last"])
    const read = (context: number) => registry("comparison.diff", { comparisonId: comparison!.comparisonId, path: "last", context })
    const view = contextView((await read(3)).patch, (await read(4)).patch)
    expect(view.hunks[0]).toMatchObject({ above: true, below: true, aboveCount: 3, belowCount: 3 })
    expect(await warm(tree, "all", comparison!.snapshotId, new AbortController().signal)).toBeUndefined()
    expect(calls).toEqual(["provider.describe", "worktree.list", "comparison.load", "comparison.load", "comparison.resolve"])
    await cache.close()
    await expect(read(3)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  } finally { await cache.close() }
})

test("an unchanged refresh wakes a reader when the scan settles without any new rows", async () => {
  const { registry } = fixture(script.replace("length:1095", "length:0"))
  let done = Promise.withResolvers<void>()
  const cache = reviewCache(Object.assign(async (...args: Parameters<typeof registry>) => {
    const result = await registry(...args)
    setImmediate(done.resolve)
    return result
  }, registry) as typeof registry, registry.providerIds)
  const input = { clientId: "window", mode: "all" as const }
  try {
    await done.promise
    expect(cache.track(input)).not.toHaveProperty("progress")
    done = Promise.withResolvers<void>()
    const page = cache.track({ ...input, refresh: true })
    expect(page.progress?.stage).toBe("discovering")
    const before = cache.revision()
    await done.promise
    expect(cache.revision()).not.toBe(before)
    const idle = cache.track({ ...input, after: page.next })
    expect(idle.rows).toEqual([])
    expect(idle).not.toHaveProperty("progress")
  } finally { await cache.close() }
})

test("terminal errors retire published reads immediately while temporary failures retain the snapshot", async () => {
  const { registry } = fixture(script.replace("length:1095", "length:1"))
  const warm = registry.warm
  let step = Promise.withResolvers<void>(), failure = ""
  registry.warm = async (...args) => {
    const done = step
    try {
      if (failure) throw new ProviderError(failure, "read failed")
      return await warm(...args)
    } finally { setImmediate(done.resolve) }
  }
  const cache = reviewCache(registry, registry.providerIds)
  const row = () => cache.track({ clientId: "desktop", mode: "all" }).rows[0]
  try {
    await step.promise
    const { tree, comparison } = row()
    const read = () => registry("comparison.diff", { comparisonId: comparison!.comparisonId, path: "last", context: 4 })
    for (const code of ["TIMEOUT", "COMPARISON_STALE"]) {
      step = Promise.withResolvers<void>()
      failure = code
      cache.refresh(tree.worktreeId)
      await step.promise
      if (code === "TIMEOUT") {
        expect(row().comparison).toEqual(comparison)
        expect((await read()).patch).toContain("+after")
      }
    }
    expect(row().comparison).toBeUndefined()
    expect(row().files).toBeUndefined()
    await expect(read()).rejects.toMatchObject({ code: "COMPARISON_STALE" })
    await expect(registry("comparison.files", comparison!)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  } finally { await cache.close() }
})

test("reject unordered pages, cursor loops and mixed snapshots before publishing a handle", async () => {
  for (const [source, code] of [
    [incremental.replace("totalFiles:2", "totalFiles:3"), "INVALID_RESPONSE"],
    [script.replace("diffs:[{path,", "diffs:[{path:'wrong',"), "INVALID_RESPONSE"],
    [script.replace("params.cursor?null:'second'", "'second'"), "INVALID_RESPONSE"],
    [script.replace("reply({comparison,files", "reply({comparison:{...comparison,snapshotId:path},files"), "COMPARISON_STALE"],
  ]) {
    const { registry, calls } = fixture(source)
    const { worktrees: [tree] } = await registry("worktree.list", {})
    await expect(registry.warm(tree, "all", undefined, new AbortController().signal)).rejects.toMatchObject({ code })
    if (code === "COMPARISON_STALE") expect(calls.filter(c => c === "comparison.load")).toHaveLength(4)
  }
})

test("shared wider contexts deduplicate exact reads and retire across windows on provider stale", async () => {
  const source = script.replace("length:1095", "length:1").replace("} else process.exit(2)", `}
    else if (method === 'comparison.diff' && params.context === 13)
      console.log(JSON.stringify({version,id,error:{code:'COMPARISON_STALE',message:'The comparison changed. Refresh the review.',retryable:true}}))
    else if (method === 'comparison.diff') reply({format:'unified',patch:params.path+params.context,binary:false,truncated:false})`)
  const { registry, calls } = fixture(source)
  const warm = registry.warm
  let ready = Promise.withResolvers<void>()
  registry.warm = async (...args) => {
    const result = await warm(...args)
    setImmediate(ready.resolve)
    return result
  }
  const cache = reviewCache(registry, registry.providerIds)
  const page = (clientId: string) => cache.track({ clientId, mode: "all" })
  try {
    await ready.promise
    const { tree, comparison } = page("one").rows[0]
    const comparisonId = comparison!.comparisonId
    const second = registry.location()
    const read = (context = 12, path = "first", provider = second) => provider("comparison.diff", { comparisonId, path, context })
    await Promise.all([read(), read(12, "first", registry), read()])
    expect((await read()).patch).toBe("first12")
    expect(calls.filter(c => c === "comparison.diff")).toHaveLength(1)
    expect((await read(12, "last")).patch).toBe("last12")
    ready = Promise.withResolvers<void>()
    await expect(read(13)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
    await expect(read()).rejects.toMatchObject({ code: "COMPARISON_STALE" })
    expect(page("two").rows[0]).toEqual({ tree })
    const report = { clientId: "one", mode: "all" as const, stale: { worktreeId: tree.worktreeId, comparisonId } }
    cache.track(report)
    cache.refresh(tree.worktreeId, "first")
    await ready.promise
    const next = page("two").rows[0].comparison!
    expect(next.comparisonId).not.toBe(comparisonId)
    expect(cache.track(report).rows[0].comparison).toEqual(next)
    expect(calls.filter(c => c === "comparison.load")).toHaveLength(4)
    await registry("comparison.diff", { comparisonId: next.comparisonId, path: "first", context: 12 })
    expect(calls.filter(c => c === "comparison.diff")).toHaveLength(4)
  } finally { await cache.close() }
})
