import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRegistry } from "./index.ts"
import { createStore } from "../store.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "workboard test "))
  dirs.push(directory)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Tester", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: directory },
    )
    if (!result.success) throw new Error(result.stderr.toString())
    return result.stdout.toString()
  }
  const write = (name: string, value: string) => writeFileSync(join(directory, name), value)
  git("init", "-b", "main")
  write("original", "one\ntwo\nthree\n")
  git("add", ".")
  git("commit", "-m", "base")
  return { directory, git, write }
}

test("persisted Git roots remain available after the last session leaves and the registry restarts", async () => {
  const { directory, write } = fixture()
  const data = mkdtempSync(join(tmpdir(), "workboard-inventory-"))
  dirs.push(data)
  const first = createStore(data)
  const { worktrees: [original] } = await createRegistry({ migrate: first.migrate })("worktree.list", { directory })
  first.close()
  const second = createStore(data)
  const registry = createRegistry({ gitRoots: second.gitRoots, migrate: second.migrate })
  const { worktrees: [tree] } = await registry("worktree.list", {})
  expect(tree).toMatchObject({ worktreeId: original.worktreeId, firstSeenAt: original.firstSeenAt, availability: "available" })
  write(".env.local", "fixture")
  write("original", "changed")
  const comparison = await registry("comparison.resolve", { ...tree, mode: "working" })
  expect((await registry("comparison.files", comparison)).files.map(f => f.path)).toEqual(["original"])
  await expect(registry("comparison.diff", { ...comparison, path: ".env.local", context: 3 })).rejects.toMatchObject({ code: "ACCESS_DENIED" })
  second.close()
})

test("Uncommitted sees same-size racy edits on first and repeated reads without refreshing the source index", async () => {
  const { directory, git, write } = fixture()
  // Reproduce a coarse checkout clock without relying on process timing.
  git("config", "core.trustctime", "false")
  const file = join(directory, "original"), index = join(directory, ".git/index")
  const tick = 1700000000
  utimesSync(file, tick, tick)
  git("add", "original")
  utimesSync(index, tick, tick)
  write("original", "one\nsix\nthree\n")
  utimesSync(file, tick, tick)
  const source = () => {
    const { ino, mtimeNs, ctimeNs } = statSync(index, { bigint: true })
    return { ino, mtimeNs, ctimeNs, bytes: readFileSync(index) }
  }
  const before = source()
  const provider = createRegistry()
  const { worktrees: [tree] } = await provider("worktree.list", { directory })
  for (let i = 0; i < 2; i++) {
    const comparison = await provider("comparison.resolve", { ...tree, mode: "working" })
    expect((await provider("comparison.files", comparison)).files.map(f => f.path)).toEqual(["original"])
    expect((await provider("comparison.diff", { ...comparison, path: "original", context: 3 })).patch).toContain("-two\n+six")
    expect(source()).toEqual(before)
  }
})

test("Git warms both contexts from one snapshot including renamed, binary and unusual paths", async () => {
  const { directory, git, write } = fixture()
  git("mv", "original", "moved")
  write("new\nfile", "text\n")
  write("binary", "\0blob")
  const registry = createRegistry()
  const { worktrees: [tree] } = await registry("worktree.list", { directory })
  const signal = new AbortController().signal
  const listing = (await registry.warm(tree, "working", undefined, signal))!
  expect(listing.files.map(file => file.path)).toEqual(["binary", "moved", "new\nfile"])
  expect(await registry.warm(tree, "working", listing.comparison.snapshotId, signal)).toBeUndefined()
  write("new\nfile", "edited\n")
  const { comparisonId } = listing.comparison
  for (const context of [3, 4]) {
    expect((await registry("comparison.diff", { comparisonId, path: "new\nfile", context })).patch).toContain("+text")
    expect((await registry("comparison.diff", { comparisonId, path: "moved", context })).patch).toContain("rename from original")
  }
  expect((await registry("comparison.diff", { comparisonId, path: "binary", context: 3 })).binary).toBe(true)
  await expect(registry("comparison.diff", { comparisonId, path: "moved", context: 34 })).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  registry.release(comparisonId)
  await expect(registry("comparison.files", { comparisonId })).rejects.toMatchObject({ code: "COMPARISON_STALE" })
})

test("cached Git reads reject replacement at the same path before inventory, for either first read", async () => {
  const { directory, git, write } = fixture()
  const root = join(directory, "sibling")
  const registry = createRegistry()
  for (const first of ["files", "diff"]) {
    git("worktree", "add", "--detach", root, "HEAD")
    write("sibling/original", "first checkout\n")
    const tree = (await registry("worktree.list", { directory })).worktrees.find(t => t.root === root)!
    const { comparison } = (await registry.warm(tree, "working", undefined, new AbortController().signal))!
    const files = () => registry("comparison.files", comparison)
    const diff = () => registry("comparison.diff", { ...comparison, path: "original", context: 3 })
    expect((await diff()).patch).toContain("+first checkout")
    expect((await files()).files).toHaveLength(1)
    git("worktree", "remove", "--force", root)
    git("worktree", "add", "--detach", root, "HEAD")
    write("sibling/original", "replacement\n")
    for (const read of first === "files" ? [files, diff] : [diff, files])
      await expect(read()).rejects.toMatchObject({ code: "COMPARISON_STALE" })
    git("worktree", "remove", "--force", root)
  }
})

test("an oversized Git patch does not block a sibling in the same batch", async () => {
  const { directory, write } = fixture()
  write("large", "x".repeat(8192))
  write("small", "ok\n")
  const registry = createRegistry({ maxBytes: 4096 })
  const { worktrees: [tree] } = await registry("worktree.list", { directory })
  const { comparison } = (await registry.warm(tree, "working", undefined, new AbortController().signal))!
  const read = (path: string) => registry("comparison.diff", { comparisonId: comparison.comparisonId, path, context: 3 })
  expect((await read("large")).truncated).toBe(true)
  expect((await read("small")).patch).toContain("+ok")
})

test("global discovery deduplicates linked checkouts and distinguishes a reused path", async () => {
  const a = fixture(),
    b = fixture()
  const linked = join(a.directory, "linked")
  a.git("worktree", "add", "-b", "feature", linked)
  const list = async () =>
    (
      await createRegistry({ repositories: [b.directory], roots: async () => [linked] })("worktree.list", {
        directory: a.directory,
      })
    ).worktrees
  const first = await list()
  expect(first).toHaveLength(3)
  const id = first.find((t) => t.root === linked)!.worktreeId
  a.git("-C", linked, "switch", "-c", "another")
  expect((await list()).find((t) => t.branch === "another")!.worktreeId).toBe(id)
  a.git("worktree", "remove", linked)
  a.git("worktree", "add", linked, "another")
  expect((await list()).find((t) => t.root === linked)!.worktreeId).not.toBe(id)
})

test("Git and an external worktree retain their own modes and route colliding comparison IDs", async () => {
  const { directory, write } = fixture()
  write("local", "local change\n")
  const git = createRegistry()
  const { worktrees: [local] } = await git("worktree.list", { directory })
  const { comparisonId } = await git("comparison.resolve", { ...local, mode: "working" })
  const script = `
    const {version, id, method, params} = await Bun.stdin.json()
    const replies = {
      'provider.describe': {name:'Sample', versions:[1], capabilities:{comparisonModes:['branch'],
        contextExpansion:false, untrackedFiles:false, renames:false, immutableSnapshots:false}},
      'worktree.list': {worktrees:[{id:'sample:w', repositoryId:'sample:r', root:'/sample', name:'Sample', branch:null, availability:'available'}]},
      'comparison.resolve': {comparisonId:process.argv.at(-1), snapshotId:'test', mode:params.mode, baseRevision:null, headRevision:null},
      'comparison.files': {files:[{path:'remote', status:'modified', binary:false}]},
      'comparison.diff': {format:'unified',patch:params.comparisonId,binary:false,truncated:false}
    }
    console.log(JSON.stringify({version, id, result:replies[method]}))
  `
  const mixed = createRegistry({ providers: { sample: { command: [process.execPath, "-e", script, comparisonId] } } })
  const { worktrees } = await mixed("worktree.list", { directory })
  expect(worktrees.map(t => t.provider?.id)).toEqual(["git", "sample"])
  const remote = worktrees.find(t => t.nativeWorktreeId === "sample:w")!
  expect(remote.provider?.modes).toEqual(["branch"])
  const a = await mixed("comparison.resolve", { ...local, mode: "working" })
  const b = await mixed("comparison.resolve", { repositoryId: remote.repositoryId, worktreeId: remote.worktreeId, mode: "branch" })
  expect(a.comparisonId).not.toBe(b.comparisonId)
  expect((await mixed("comparison.files", a)).files[0].path).toBe("local")
  expect((await mixed("comparison.files", b)).files[0].path).toBe("remote")
  expect((await mixed("comparison.diff", { comparisonId: b.comparisonId, path: "remote", context: 3 })).patch).toBe(comparisonId)
})

test("branch compares against the common ancestor, including in a linked worktree", async () => {
  const { directory, git, write } = fixture()
  const base = git("rev-parse", "HEAD").trim()
  const linked = join(directory, "linked")
  git("worktree", "add", "-b", "topic", linked)
  write("main-only", "new\n")
  git("add", "main-only")
  git("commit", "-m", "advance main")
  write("linked/topic-only", "topic\n")
  git("-C", linked, "add", "topic-only")
  git("-C", linked, "commit", "-m", "advance topic")
  const provider = createRegistry()
  const { worktrees } = await provider("worktree.list", { directory })
  const tree = worktrees.find((tree) => tree.root === linked)!
  const comparison = await provider("comparison.resolve", { ...tree, mode: "branch" })
  expect(comparison.baseRevision).toBe(base)
  const { files } = await provider("comparison.files", comparison)
  expect(files.map((file) => file.path)).toEqual(["topic-only"])
  git("worktree", "remove", linked)
  git("worktree", "add", linked, "topic")
  await expect(provider("comparison.files", comparison)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
})

test("each mode sees its own endpoints and tokens never follow edits", async () => {
  const { directory, git, write } = fixture()
  git("switch", "-c", "feature")
  git("mv", "original", "renamed")
  git("commit", "-m", "move")
  write("staged", "index\n")
  git("add", "staged")
  write("renamed", "one\nchanged\nthree\n")
  write(":(glob)*\t\n", "\0data")
  const before = git("status", "--porcelain")
  const p = createRegistry({ git: ["git", "-c", "color.ui=always"] })
  const {
    worktrees: [tree],
  } = await p("worktree.list", { directory })
  const expected = {
    branch: ["renamed"],
    staged: ["staged"],
    unstaged: [":(glob)*\t\n", "renamed"],
    all: [":(glob)*\t\n", "renamed", "staged"],
    working: [":(glob)*\t\n", "renamed", "staged"],
  }
  for (const mode of (await p("provider.describe", {})).modes) {
    const { comparisonId } = await p("comparison.resolve", { ...tree, mode })
    const { files } = await p("comparison.files", { comparisonId })
    expect(files).toStrictEqual(JSON.parse(JSON.stringify(files)))
    expect(files.map((f) => f.path)).toEqual(expected[mode])
    if (mode === "branch") expect(files[0]).toMatchObject({ status: "renamed", oldPath: "original" })
    if (mode === "working") expect(files[0]).toMatchObject({ status: "untracked", binary: true })
  }
  expect(git("status", "--porcelain")).toBe(before)
  const { comparisonId } = await p("comparison.resolve", { ...tree, mode: "working" })
  const diff = (context: number) => p("comparison.diff", { comparisonId, path: "renamed", context })
  expect((await diff(0)).patch).not.toContain("\n one\n")
  expect((await diff(3)).patch).toContain(" one\n-two\n+changed\n three")
  write("renamed", "one\nedited!\nthree\n")
  await expect(diff(3)).rejects.toMatchObject({ code: "COMPARISON_STALE" })
  await expect(p("comparison.files", { comparisonId })).rejects.toMatchObject({ code: "COMPARISON_STALE" })
})
