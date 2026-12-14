# Workboard provider protocol v1

Workboard is enabled with Harness by default. Set `workboard.enable = false`
to omit both plugins. Git is enabled by default; `providers` defaults to `{}`.

```nix
programs.harness = {
  enable = true;
  workboard = {
    enable = true;
    review = {
      autoOpen = false;
      autoOpenDirectory = null;
      git = {
        enable = true;
        executable = "${pkgs.git}/bin/git";
        repositories = [];
        base = null;
      };
      providers.additional-vcs = {
        command = [ "/path/to/provider" "--arg" ];
        timeoutMs = 30000;
        maxOutputBytes = 16777216;
      };
    };
  };
};
```

Each provider key is a stable identity; `git` is reserved for the built-in adapter.
`autoOpen` opens Review once per window for a routed local session. An absolute
`autoOpenDirectory` enables this behavior only for that session directory.
Use separate entries for independent providers. Keep credentials out of argv and
the package. The host starts a fresh process for each call and passes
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
{"version":1,"id":"a1","error":{"code":"COMPARISON_STALE","message":"Resolve the comparison again","retryable":true}}
```

The host defaults to 30 seconds and 16 MiB combined stdout and stderr per
process (`timeoutMs`, `maxOutputBytes`). It can terminate a request on cancellation.
Return a truncated patch with `truncated: true` if necessary to fit the limit.

## Methods

- `provider.describe` takes `{}` and returns:

  ```json
  {"name":"Example","versions":[1],"capabilities":{"comparisonModes":["all","branch","working","staged","unstaged"],"contextExpansion":true,"untrackedFiles":true,"renames":true,"immutableSnapshots":false}}
  ```

  Advertise supported modes only. The name is a display label.
- `worktree.list` takes `{}` and returns the complete `{worktrees}` inventory
  independently of the current directory. Each entry contains `id`, `repositoryId`,
  `name`, absolute `root`, `branch` (string or null), `availability` (`available`,
  `unavailable` or `missing`) and optionally `headRevision`. The native `id` must
  survive branch switches and moves, and change on recreation. The host scopes it
  by configured provider and repository. Pass opaque host IDs unchanged between
  RPC calls. The provider receives native IDs on the wire.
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

## Optional file actions

Advertise `capabilities.fileActions: true` to enable file actions. Each request
identifies one discovered checkout and a worktree-relative file with
`{repositoryId, worktreeId, path}`. The provider owns path validation and
checkout identity checks. The desktop uses these methods through Workboard:

- `file.inspect` returns `{canDiscard, workingStatus?, oldPath?}`. The status
  describes the working copy independently of the displayed comparison.
- `file.prepareDiscard` returns `{token, expiresAt, paths, commands, description}`.
  The token binds the checkout, affected paths, index, revisions and content.
  `expiresAt` is Unix milliseconds. `commands` are preview strings for display.
- `file.discard` takes the target plus `{token, confirmed: true}` after user
  confirmation and returns `{discarded: true}`. Revalidate the exact prepared
  state before changing files. Return `DISCARD_STALE` on expiry or drift.
  Tokens must work across separate provider processes.

## Built-in Git

`review.git.repositories` adds absolute paths to Git discovery alongside session
directories. Set `review.git.enable = false` for an external-only configuration.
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
