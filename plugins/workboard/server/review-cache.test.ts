import { expect, test } from "bun:test"
import { reviewCache } from "./review-cache.ts"
import { createRegistry, ProviderError } from "./vcs/index.ts"
import { contextView } from "../review/context.ts"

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
    expect(cache.track(input).progress).toEqual({ stage: "indexing", done: 0, total: 1 })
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
    expect(page.progress?.stage).toBe("indexing")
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
