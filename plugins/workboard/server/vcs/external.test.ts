import { expect, test } from "bun:test"
import { createRegistry } from "./index.ts"
import { createStore } from "../store.ts"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = `
  const {version, id, method, params} = await Bun.stdin.json()
  if (version !== 1 || !id || process.argv.at(-1) !== 'literal $HOME ; *') process.exit(2)
  const reply = result => console.log(JSON.stringify({version, id, result}))
  console.error('diagnostic')
  switch (method) {
    case 'provider.describe': reply({name: 'Example', versions: [1], capabilities: {
      comparisonModes: ['all'], contextExpansion: true, untrackedFiles: false, renames: false, immutableSnapshots: true
    }}); break
    case 'worktree.list': if (Object.keys(params).length) process.exit(1); reply({worktrees: [{id:'w', repositoryId:'r', name:'checkout', root:'/checkout', branch:null, availability:'available'}]}); break
    case 'comparison.resolve': reply({comparisonId: params.worktreeId + ':1', snapshotId:'1', mode:params.mode, baseRevision:null, headRevision:null}); break
    case 'comparison.files': reply({files:[{path:params.comparisonId, status:'added', binary:false}]}); break
    case 'comparison.diff':
      if (params.comparisonId !== 'w:1') console.log(JSON.stringify({version,id,error:{code:'COMPARISON_STALE',message:'Expired',retryable:true}}))
      else reply({format:'unified',patch:params.path + ':' + params.context,binary:false,truncated:false})
  }
`

test("the provider inherits the user runtime directory without unrelated server variables", async () => {
  const previous = process.env.XDG_RUNTIME_DIR
  const runtime = mkdtempSync(join(tmpdir(), "provider-runtime-"))
  process.env.XDG_RUNTIME_DIR = runtime
  process.env.WORKBOARD_TEST_PARENT = "server-only"
  try {
    const source = `if (process.env.XDG_RUNTIME_DIR !== ${JSON.stringify(runtime)} || process.env.WORKBOARD_TEST_PARENT) process.exit(2);` + script
    const registry = createRegistry({ git: false, providers: { sample: { command: [process.execPath, "-e", source, "literal $HOME ; *"] } } })
    expect((await registry("provider.describe", {})).modes).toEqual(["all"])
  } finally {
    delete process.env.WORKBOARD_TEST_PARENT
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previous
  }
})

test("one process per request, literal argv, correlated replies and portable comparison tokens", async () => {
  const messages: string[] = []
  const provider = createRegistry({
    git: false, providers: { sample: { command: [process.execPath, "-e", script, "literal $HOME ; *"] } },
    diagnostics: (m) => messages.push(m),
  })
  expect((await provider("provider.describe", {})).modes).toEqual(["all"])
  const {
    worktrees: [tree],
  } = await provider("worktree.list", { directory: "/" })
  expect(tree).toStrictEqual(JSON.parse(JSON.stringify(tree)))
  const { comparisonId } = await provider("comparison.resolve", {
    worktreeId: tree.worktreeId,
    repositoryId: tree.repositoryId,
    mode: "all",
  })
  const {
    files: [file],
  } = await provider("comparison.files", { comparisonId })
  expect((await provider("comparison.diff", { comparisonId, path: file.path, context: 5 })).patch).toBe("w:1:5")
  await expect(provider("comparison.diff", { comparisonId: "wb1:invalid", path: file.path, context: 0 })).rejects.toMatchObject(
    { code: "COMPARISON_STALE" },
  )
  expect(messages).toEqual(Array(5).fill("diagnostic\n"))
})

test("equal tokens and snapshots quarantine old and new handles across siblings, repositories and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workboard-token-"))
  const file = join(dir, "patch")
  const command = `
    const {version, id, method, params} = await Bun.stdin.json()
    const file = process.argv.at(-1)
    if (method === 'comparison.resolve') await Bun.write(file, '+' + params.repositoryId + '/' + params.worktreeId)
    const result = {
      'provider.describe': {name:'Sample', versions:[1], capabilities:{comparisonModes:['working','all'],
        contextExpansion:false, untrackedFiles:false, renames:false, immutableSnapshots:false}},
      'worktree.list': {worktrees:[['first','w'],['first','sibling'],['second','w']].map(([repositoryId,id]) => ({id, repositoryId, root:'/'+repositoryId+'/'+id,
        name:'same', branch:null, availability:'available'}))},
      'comparison.resolve': {comparisonId:'same',snapshotId:params.mode,mode:params.mode,baseRevision:null,headRevision:null},
      'comparison.files': {files:[{path:'shared',status:'modified',binary:false}]},
      'comparison.diff': {format:'unified',patch:method === 'comparison.diff' ? await Bun.file(file).text() : '',binary:false,truncated:false}
    }[method]
    console.log(JSON.stringify({version,id,result}))`
  const open = (store: ReturnType<typeof createStore>) => createRegistry({ git: false, comparisonOwners: store.comparisonOwners,
    providers: { custom: { command: [process.execPath, "-e", command, file] } } })
  const store = createStore(dir)
  const registry = open(store)
  const { worktrees } = await registry("worktree.list", {})
  const first = await registry("comparison.resolve", { ...worktrees[0], mode: "working" })
  const diff = { ...first, path: "shared", context: 3 }
  expect((await registry("comparison.diff", diff)).patch).toBe("+first/w")
  const sibling = await registry("comparison.resolve", { ...worktrees[1], mode: "working" })
  expect(readFileSync(file, "utf8")).toBe("+first/sibling")
  expect(first.snapshotId).toBe(sibling.snapshotId)
  expect(first.comparisonId).not.toBe(sibling.comparisonId)
  const stale = { providerId: "custom", code: "COMPARISON_STALE" }
  for (const handle of [first, sibling]) {
    await expect(registry("comparison.files", handle)).rejects.toMatchObject(stale)
    await expect(registry("comparison.diff", { ...diff, ...handle })).rejects.toMatchObject(stale)
  }
  store.close()
  const reopened = createStore(dir)
  const next = open(reopened)
  await next("worktree.list", {})
  const other = await next("comparison.resolve", { ...worktrees[2], mode: "working" })
  await expect(next("comparison.files", other)).rejects.toMatchObject(stale)
  await expect(next("comparison.diff", diff)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  reopened.close()
})

test("large catalogs preserve unavailable worktrees without probing each checkout", async () => {
  const command = `
    const {version, id, method} = await Bun.stdin.json()
    console.error(method)
    const result = method === 'provider.describe' ? {name:'Example', versions:[1], capabilities:{comparisonModes:['all'],
      contextExpansion:false, untrackedFiles:false, renames:false, immutableSnapshots:false}} : {
      worktrees: Array.from({length:1007}, (_, i) => ({
        id:'tree:' + i, repositoryId:'repo', root:'/example/' + i, name:'Example', branch:null,
        availability:i < 1000 ? 'unavailable' : i < 1002 ? 'missing' : 'available'
      }))
    }
    console.log(JSON.stringify({version, id, result}))
  `
  const calls: string[] = []
  const registry = createRegistry({
    git: ["/missing/git"],
    providers: { sample: { command: [process.execPath, "-e", command] } },
    diagnostics: message => calls.push(message.trim()),
  })
  const { worktrees } = await registry("worktree.list", { directory: "/" })
  expect(worktrees).toHaveLength(1007)
  expect(worktrees.filter(t => t.availability === "available")).toHaveLength(5)
  expect(worktrees[999].availability).toBe("unavailable")
  expect(worktrees[1001].availability).toBe("missing")
  expect(calls).toEqual(["provider.describe", "worktree.list"])
})

test("transport errors take precedence over JSON, enforce output and time limits and honor cancellation", async () => {
  const call = (code: string, signal?: AbortSignal, timeoutMs = 2000) =>
    createRegistry({
      git: false, providers: { sample: { command: [process.execPath, "-e", code], maxOutputBytes: 512, timeoutMs } },
    })("provider.describe", {}, signal)
  for (const [source, code] of [
    ['console.log("{}");process.exit(3)', "TRANSPORT_ERROR"],
    ['console.log("x".repeat(1000))', "OUTPUT_LIMIT"],
    ['console.log("{} {}")', "INVALID_RESPONSE"],
    ['console.log(JSON.stringify({version:1,id:"other",error:{code:"wrong",message:"wrong"}}))', "INVALID_RESPONSE"],
    ["const req = await Bun.stdin.json(); console.log(JSON.stringify({...req,result:{}}))", "INVALID_RESPONSE"],
  ])
    await expect(call(source)).rejects.toMatchObject({ code })
  const wait = "await Bun.sleep(10000)"
  await expect(call(wait, undefined, 40)).rejects.toMatchObject({ code: "TIMEOUT" })
  const controller = new AbortController()
  const pending = call(wait, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
})
