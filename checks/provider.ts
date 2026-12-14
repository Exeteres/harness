import assert from "node:assert/strict"
const [label, literal] = process.argv.slice(-2)
assert.equal(literal, "literal $HOME ; *")
const { version, id, method, params } = await Bun.stdin.json()
assert.equal(version, 1)
if (label === "slow") await Bun.sleep(2000)
if (method === "worktree.list" || method === "provider.describe") assert.deepEqual(params, {})
if (method.startsWith("file.") || method === "comparison.resolve") {
  assert.equal(params.worktreeId, "same")
  assert.equal(params.repositoryId, "repo")
}
if (method === "comparison.files" || method === "comparison.diff") assert.equal(params.comparisonId, "same")
if (method === "file.discard") {
  assert.equal(params.token, "same")
  assert.equal(params.confirmed, true)
  await Bun.write(`${process.env.TMPDIR}/${label}-discard`, params.path)
}
const result = {
  "provider.describe": { name: "Example", versions: [1], capabilities: { comparisonModes: ["working"],
    contextExpansion: false, untrackedFiles: false, renames: true, immutableSnapshots: false, fileActions: true } },
  "worktree.list": { worktrees: ["available", "unavailable", "missing"].map((availability, i) => ({
    id: "same", repositoryId: i ? `other-${i}` : "repo", name: label, root: `/${label}/${i}`, branch: null, availability })) },
  "comparison.resolve": { comparisonId: "same", mode: params.mode, baseRevision: null, headRevision: null, snapshotId: "same" },
  "comparison.files": { files: [{ path: "file", oldPath: label, status: "renamed", binary: false }] },
  "comparison.diff": { format: "unified", patch: label, binary: false, truncated: false },
  "file.inspect": { canDiscard: true, workingStatus: "modified" },
  "file.prepareDiscard": { token: "same", expiresAt: Date.now() + 30000, paths: ["file"], commands: [label], description: label },
  "file.discard": { discarded: true },
}[method as string]
console.log(JSON.stringify({ version, id, result }))
