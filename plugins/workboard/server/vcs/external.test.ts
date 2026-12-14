import { expect, test } from "bun:test"
import { createRegistry } from "./index.ts"

const script = `
  const {version, id, method, params} = await Bun.stdin.json()
  if (version !== 1 || !id || process.argv.at(-1) !== 'literal $HOME ; *') process.exit(2)
  const reply = result => console.log(JSON.stringify({version, id, result}))
  console.error('diagnostic')
  switch (method) {
    case 'provider.describe': reply({name: 'Example', versions: [1], capabilities: {
      comparisonModes: ['all'], contextExpansion: true, untrackedFiles: false, renames: false, immutableSnapshots: true
    }}); break
    case 'worktree.list': reply({worktrees: [{id:'w', repositoryId:'r', name:'checkout', root:params.directory, branch:null, availability:'available'}]}); break
    case 'comparison.resolve': reply({comparisonId: params.worktreeId + ':1', snapshotId:'1', mode:params.mode, baseRevision:null, headRevision:null}); break
    case 'comparison.files': reply({files:[{path:params.comparisonId, status:'added', binary:false}]}); break
    case 'comparison.diff':
      if (params.comparisonId !== 'w:1') console.log(JSON.stringify({version,id,error:{code:'COMPARISON_STALE',message:'Expired'}}))
      else reply({format:'unified',patch:params.path + ':' + params.context,binary:false,truncated:false})
  }
`

test("one process per request, literal argv, correlated replies and portable comparison tokens", async () => {
  const messages: string[] = []
  const provider = createRegistry({
    command: [process.execPath, "-e", script, "literal $HOME ; *"],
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
  await expect(provider("comparison.diff", { comparisonId: "external:old", path: file.path, context: 0 })).rejects.toMatchObject(
    { code: "COMPARISON_STALE" },
  )
  expect(messages).toEqual(Array(6).fill("diagnostic\n"))
})

test("large catalogs preserve unavailable worktrees without probing each checkout", async () => {
  const command = `
    const {version, id, method} = await Bun.stdin.json()
    console.error(method)
    const result = method === 'provider.describe' ? {name:'Example', modes:['all']} : {
      worktrees: Array.from({length:1007}, (_, i) => ({
        worktreeId:'tree:' + i, repositoryId:'repo', root:'/example/' + i,
        availability:i < 1000 ? 'unavailable' : i < 1002 ? 'missing' : 'available'
      }))
    }
    console.log(JSON.stringify({version, id, result}))
  `
  const calls: string[] = []
  const registry = createRegistry({
    git: ["/missing/git"],
    command: [process.execPath, "-e", command],
    diagnostics: message => calls.push(message.trim()),
  })
  const { worktrees } = await registry("worktree.list", { directory: "/" })
  expect(worktrees).toHaveLength(1007)
  expect(worktrees.filter(t => t.availability === "available")).toHaveLength(5)
  expect(worktrees[999].availability).toBe("unavailable")
  expect(worktrees[1001].availability).toBe("missing")
  expect(calls).toEqual(["worktree.list", "provider.describe"])
})

test("transport errors take precedence over JSON, enforce output and time limits and honor cancellation", async () => {
  const call = (code: string, signal?: AbortSignal, timeoutMs = 2000) =>
    createRegistry({
      command: [process.execPath, "-e", code],
      maxBytes: 512,
      timeoutMs,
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
