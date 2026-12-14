# Workboard provider protocol v1

Set `programs.harness.workboard.providerArgv = [ "/path/to/provider" "argument" ];`
to register an external provider alongside Git. The host starts a fresh process for each call and passes
arguments literally, without a shell. Read exactly one UTF-8 JSON object from
stdin through EOF and write exactly one UTF-8 JSON object to stdout. Use stderr
for diagnostics. Exit zero for results and application errors. A nonzero exit
is a transport failure regardless of stdout.

```json
{"version":1,"id":"a1","method":"comparison.files","params":{"comparisonId":"c1"}}
```

Echo the request version and opaque string ID. Include exactly one of `result`
or `error`:

```json
{"version":1,"id":"a1","result":{"files":[{"path":"example.txt","status":"modified","binary":false}]}}
```

```json
{"version":1,"id":"a1","error":{"code":"COMPARISON_STALE","message":"Resolve the comparison again"}}
```

The host defaults to 30 seconds and 16 MiB combined stdout and stderr per
process (`timeoutMs`, `maxBytes`). It can terminate a request on cancellation.
Return a truncated patch with `truncated: true` if necessary to fit the limit.

## Methods

- `provider.describe` takes `{}` and returns:

  ```json
  {"name":"Example","versions":[1],"capabilities":{"comparisonModes":["all","branch","working","staged","unstaged"],"contextExpansion":true,"untrackedFiles":true,"renames":true,"immutableSnapshots":false}}
  ```

  Advertise supported modes only. The host uses the provider name as its ID
  unless the result supplies an `id`.
- `worktree.list` takes `{directory}` and returns `{worktrees}`. Each entry
  contains `worktreeId`, `repositoryId`, `root` and optionally `name`, `branch`
  (string or null), `availability` (`available`, `unavailable` or `missing`,
  default `available`) and `headRevision`. Use absolute
  roots and globally unique, opaque worktree IDs that survive branch switches
  but change on recreation. Return an empty array for unrelated directories.
  The host combines the requested directory, session roots (`roots` callback)
  and explicit `repositories`, deduplicates entries by ID, and accepts `id` as
  an alias for `worktreeId`. Each returned worktree carries its provider description
  in the host RPC. Pass comparison IDs between host calls unchanged; the host
  removes its routing prefix before calling the external provider.
- `comparison.resolve` takes `{repositoryId,worktreeId,mode}`. Return
  `{comparisonId,mode,baseRevision,headRevision,snapshotId}`. Revisions may be
  null for an unborn or unversioned endpoint. IDs are nonempty strings.
- `comparison.files` takes `{comparisonId}` and returns `{files}`. Each file
  contains `path`, optional `oldPath`, `status`, `binary` (boolean) and optional
  line counts `additions` and `deletions`. Status is `added`, `modified`,
  `deleted`, `renamed`, `copied`, `untracked` or `conflicted`. Paths are relative
  to the worktree root.
- `comparison.diff` takes `{comparisonId,path,context}`. Use the listed path
  and a nonnegative integer count of surrounding lines. Return
  `{format:"unified",patch,binary,truncated}` with a string patch and boolean
  flags.

Comparison IDs must work across separate provider invocations. Bind each to
one snapshot. Serve that snapshot or return `COMPARISON_STALE` if expired or
unavailable. Never reuse an ID to return changed content. `immutableSnapshots`
indicates that snapshots remain readable after edits.

## Built-in Git

Omit `command` for Git. `git` is an optional argv prefix (default `["git"]`).
Keep one registry instance for discovery and comparisons. Git uses the native
worktree administrative directory identity and tracks the latest 512 distinct
comparison IDs in memory. An expired ID or a changed snapshot requires a new
resolve. Temporary indexes and object stores isolate working tree snapshots.

| Mode | From | To |
| --- | --- | --- |
| `all` | merge base | working tree |
| `branch` | merge base | HEAD |
| `working` | HEAD | working tree |
| `staged` | HEAD | index |
| `unstaged` | index | working tree |

Set `base` to a Git revision to select the merge-base target. Otherwise Git
tries `origin/HEAD`, `main`, `master`, the upstream, then HEAD. Working tree
endpoints include untracked, non-ignored files.
