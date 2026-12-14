import { afterEach, expect, setSystemTime, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ActionTarget, ConfirmDiscard } from "../../shared/actions.ts"
import { createFileActions } from "./actions.ts"
import { createRegistry } from "./index.ts"
import { externalProvider } from "./external.ts"

const fixtures: string[] = []
afterEach(() => {
  setSystemTime()
  for (const root of fixtures.splice(0)) rmSync(root, { force: true, recursive: true })
})

async function fixture(unborn = false) {
  if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"].some(key => process.env[key] !== undefined)) {
    throw new Error("Git overrides would break fixture isolation")
  }
  const root = mkdtempSync(join(tmpdir(), "discard fixture "))
  fixtures.push(root)
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Tester", "-c", "user.email=test@example.com",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root })
    if (!result.success) throw new Error(result.stderr.toString())
    return result.stdout.toString()
  }
  const write = (path: string, value: string) => writeFileSync(join(root, path), value)
  git("init", "-b", "main")
  write("file", "original\n")
  write("other", "untouched\n")
  git("add", ".")
  if (!unborn) git("commit", "-m", "initial")
  const registry = createRegistry()
  const { worktrees } = await registry("worktree.list", { directory: root })
  const { repositoryId, worktreeId } = worktrees[0]
  const actions = createFileActions()
  actions.register(worktrees)
  const target = (path = "file"): ActionTarget => ({ repositoryId, worktreeId, path })
  const prepare = async (path = "file"): Promise<ConfirmDiscard> => ({ ...target(path), confirmed: true,
    token: (await actions.prepareDiscard(target(path))).token })
  return { root, git, write, actions, target, prepare, registry }
}

test("preparation is read-only and confirmation restores only the selected staged and unstaged changes", async () => {
  const { root, git, write, actions, target, prepare } = await fixture()
  write("file", "staged\n")
  write("other", "preserve this\n")
  git("add", ".")
  write("file", "working\n")
  const before = git("status", "--porcelain")
  const input = await prepare()
  expect(git("status", "--porcelain")).toBe(before)
  expect(git("show", ":file")).toBe("staged\n")
  await expect(actions.discard({ ...input, confirmed: false } as unknown as ConfirmDiscard)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" })
  expect(readFileSync(join(root, "file"), "utf8")).toBe("working\n")
  const results = await Promise.allSettled([actions.discard(input), actions.discard(input)])
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
  expect(git("show", ":file")).toBe("original\n")
  expect(readFileSync(join(root, "file"), "utf8")).toBe("original\n")
  expect(git("show", ":other")).toBe("preserve this\n")
  expect((await actions.inspect(target())).canDiscard).toBe(false)
})

test("reject stale worktree bytes, existence, index, branch and HEAD independently", async () => {
  const { root, git, write, actions, prepare } = await fixture()
  write("file", "first")
  const bytes = await prepare()
  write("file", "later")
  await expect(actions.discard(bytes)).rejects.toMatchObject({ code: "DISCARD_STALE" })
  const exists = await prepare()
  rmSync(join(root, "file"))
  await expect(actions.discard(exists)).rejects.toMatchObject({ code: "DISCARD_STALE" })
  write("file", "later")
  const index = await prepare()
  git("add", "file")
  await expect(actions.discard(index)).rejects.toMatchObject({ code: "DISCARD_STALE" })
  const branch = await prepare()
  git("switch", "-c", "topic")
  await expect(actions.discard(branch)).rejects.toMatchObject({ code: "DISCARD_STALE" })
  const head = await prepare()
  git("commit", "--only", "--allow-empty", "-m", "advance")
  await expect(actions.discard(head)).rejects.toMatchObject({ code: "DISCARD_STALE" })
  expect(git("show", ":file")).toBe("later")
})

test("plans expire at five minutes and cannot change target", async () => {
  const { write, actions, prepare } = await fixture()
  write("file", "edited")
  const input = await prepare()
  await expect(actions.discard({ ...input, path: "other" })).rejects.toMatchObject({ code: "DISCARD_STALE" })
  const timed = await prepare()
  setSystemTime(Date.now() + 300_000)
  await expect(actions.discard(timed)).rejects.toMatchObject({ code: "DISCARD_STALE" })
})

test("live state excludes committed-only, untracked, conflicted and replaced deleted files", async () => {
  const { git, write, target, actions } = await fixture()
  git("switch", "-c", "topic")
  write("file", "committed change")
  git("commit", "-am", "change")
  write("extra", "untracked")
  expect(await actions.inspect(target("extra"))).toEqual({ canDiscard: false, workingStatus: "untracked" })
  await expect(actions.prepareDiscard(target())).rejects.toMatchObject({ code: "NOT_DISCARDABLE" })
  git("rm", "file")
  write("file", "untracked replacement")
  expect((await actions.inspect(target())).canDiscard).toBe(false)
  git("restore", "--staged", "--worktree", "--", "file")
  git("switch", "main")
  write("file", "competing edit")
  git("commit", "-am", "other change")
  expect(() => git("merge", "topic")).toThrow()
  expect(await actions.inspect(target())).toEqual({ canDiscard: false, workingStatus: "conflicted" })
})

test("rename previews name both paths, protect recreated sources and restore both sides", async () => {
  const { root, git, write, actions, target, prepare } = await fixture()
  git("mv", "file", "new name")
  write("new name", "also modified")
  const preview = await actions.prepareDiscard(target("new name"))
  expect(preview.paths).toEqual(["new name", "file"])
  expect(preview.commands[0]).toContain('"new name" "file"')
  write("file", "not part of rename")
  await expect(actions.discard({ ...target("new name"), confirmed: true, token: preview.token })).rejects.toMatchObject({ code: "DISCARD_STALE" })
  rmSync(join(root, "file"))
  await actions.discard(await prepare("new name"))
  expect(git("status", "--porcelain")).toBe("")
  expect(existsSync(join(root, "new name"))).toBe(false)
})

test("restore deletion and remove only literal staged additions, including on an unborn branch", async () => {
  const { git, write, actions, prepare, root } = await fixture()
  git("rm", "file")
  await actions.discard(await prepare())
  expect(git("status", "--porcelain")).toBe("")
  write(":(glob)*", "literal")
  git("add", ".")
  write("other", "stay")
  await actions.discard(await prepare(":(glob)*"))
  expect(existsSync(join(root, ":(glob)*"))).toBe(false)
  expect(readFileSync(join(root, "other"), "utf8")).toBe("stay")
  const empty = await fixture(true)
  await empty.actions.discard(await empty.prepare())
  expect(empty.git("ls-files")).toBe("other\n")
})

test("reject protected names, traversal, escaping links, oversize files and unregistered targets", async () => {
  const { root, actions, target, write } = await fixture()
  symlinkSync("..", join(root, "parent"))
  symlinkSync("missing", join(root, "dangling"))
  write("large", "")
  truncateSync(join(root, "large"), 32 * 1024 * 1024 + 1)
  for (const path of ["", "/outside", "../outside", "a/../file", ".git/config", ".env.test", "cert.pem", "credentials.json", "parent/file", "dangling", "large"]) {
    await expect(actions.prepareDiscard(target(path))).rejects.toMatchObject({ code: "ACCESS_DENIED" })
  }
  await expect(actions.inspect({ ...target(), repositoryId: "another" })).rejects.toMatchObject({ code: "WORKTREE_UNAVAILABLE" })
  await expect(actions.inspect({ ...target(), worktreeId: "another" })).rejects.toMatchObject({ code: "WORKTREE_UNAVAILABLE" })
})

test("linked worktrees remain isolated and plans cannot follow a recreated checkout", async () => {
  const { root, git, write, actions, registry } = await fixture()
  const linked = join(root, "linked")
  git("worktree", "add", "-b", "topic", linked)
  const { worktrees } = await registry("worktree.list", { directory: root })
  actions.register(worktrees)
  const { worktreeId, repositoryId } = worktrees.find(tree => tree.root === linked)!
  const target = { worktreeId, repositoryId, path: "file" }
  write("file", "main edit")
  write("linked/file", "topic edit")
  const first = await actions.prepareDiscard(target)
  await actions.discard({ ...target, token: first.token, confirmed: true })
  expect(readFileSync(join(linked, "file"), "utf8")).toBe("original\n")
  expect(readFileSync(join(root, "file"), "utf8")).toBe("main edit")
  write("linked/file", "topic edit")
  const second = await actions.prepareDiscard(target)
  git("worktree", "remove", "--force", linked)
  git("worktree", "add", linked, "topic")
  write("linked/file", "topic edit")
  await expect(actions.discard({ ...target, token: second.token, confirmed: true })).rejects.toMatchObject({ code: "WORKTREE_UNAVAILABLE" })
  expect(readFileSync(join(linked, "file"), "utf8")).toBe("topic edit")
})

test("a working replacement cannot disguise a staged symlink", async () => {
  const { root, git, write, actions, target } = await fixture()
  const path = join(root, "replacement")
  symlinkSync("other", path)
  git("add", "replacement")
  rmSync(path)
  write("replacement", "regular now")
  expect((await actions.inspect(target("replacement"))).canDiscard).toBe(false)
  expect(readFileSync(join(root, "other"), "utf8")).toBe("untouched\n")
})

test("optional v1 actions wrap portable provider tokens and reject replay and protected plan paths", async () => {
  const script = `
    const {version, id, method, params} = await Bun.stdin.json()
    if (version !== 1 || params.root || params.repositoryId !== 'repo' || params.worktreeId !== 'tree') process.exit(1)
    const result = {
      'file.inspect': {canDiscard:true, workingStatus:'modified'},
      'file.prepareDiscard': {token:'opaque', expiresAt:Date.now()+600000, paths:params.path === 'bad' ? ['bad','../extra'] : ['file'], commands:['preview'],description:'restore'},
      'file.discard': {discarded:params.confirmed === true && params.token === 'opaque'}
    }[method]
    console.log(JSON.stringify({version,id,result}))
  `
  const actions = createFileActions({}, new Map([["sample", externalProvider([process.execPath, "-e", script], {})]]))
  const input = { repositoryId: "repo", worktreeId: "tree", path: "file" }
  const provider = { id: "sample", name: "Sample", modes: [] }
  const tree = { ...input, root: "/example", provider }
  actions.register([tree])
  expect(await actions.inspect(input)).toEqual({ canDiscard: false })
  const capabilities = { comparisonModes: [], fileActions: true }
  actions.register([{ ...tree, provider: { ...provider, capabilities } }])
  expect((await actions.inspect(input)).canDiscard).toBe(true)
  await expect(actions.prepareDiscard({ ...input, path: "bad" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  const plan = await actions.prepareDiscard(input)
  expect(plan.token).not.toBe("opaque")
  expect(plan.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000)
  const confirm = { ...input, token: plan.token, confirmed: true as const }
  expect(await actions.discard(confirm)).toEqual({ discarded: true })
  await expect(actions.discard(confirm)).rejects.toMatchObject({ code: "DISCARD_STALE" })
})
