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
is a transport failure regardless of stdout. Providers inherit user, path,
locale, temporary and XDG directories (including `XDG_RUNTIME_DIR`), CA paths
and the SSH agent socket. Use user-local configuration for provider settings.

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

## Background comparisons

The host tracks available checkouts for each active comparison mode, including
collapsed roots. `comparison.resolve` acts as a content-sensitive check: return
the same `snapshotId` while the endpoints and file contents are unchanged.
Unavailable checkouts remain visible but receive no comparison requests.

Advertise `capabilities.comparisonLoad: true` to load files and unified patches
in one paginated operation. Otherwise the host uses `comparison.files` and
`comparison.diff` with bounded concurrency.

- `comparison.load` takes `{repositoryId,worktreeId,mode,context:4,cursor?}`.
  The first request omits `cursor`. Return `{comparison,files,diffs,nextCursor,totalFiles?}`.
  When supplied, `totalFiles` is the same full manifest size on every page,
  including the last. Reuse a frozen manifest across pages.
- `comparison` is the complete `comparison.resolve` result, identical on every
  page. `files` contains up to 64 entries in the `comparison.files` format.
  Each entry has one corresponding `{path,format:"unified",patch,binary,truncated}`
  in `diffs`, in the same order. Return an empty patch for binary content.
  Mark oversized patches truncated. The host derives the initial three lines
  of context from the four-line patch and requests wider context on demand.
- `nextCursor` is null at the end. Otherwise return a nonempty page and a new
  opaque cursor bound to this checkout, mode, context and snapshot. Repeat the
  request with the cursor and identical target fields. If the snapshot expires,
  return retryable `COMPARISON_STALE`; the host discards partial results and
  restarts from the first page.

With `comparisonLoad`, optionally advertise `capabilities.comparisonUpdate: true`.
For a known edit the host calls `comparison.update` with
`{repositoryId,worktreeId,mode,comparisonId,snapshotId,paths,context:4}`.
The IDs refer to the last complete native snapshot. `paths` contains 1–64
distinct relative hints. Verify the checkout, prior snapshot and paths. Return
`{previousSnapshotId,comparison,files,diffs,removedPaths}`. The previous ID
must match the request. Use the same aligned file and patch format as one
load page. Include all changes, including concurrent edits and rename
destinations. List disappeared keys, including rename sources, exactly once
in `removedPaths`. Unmentioned entries must remain byte-identical. An
unchanged snapshot has empty arrays. If continuity cannot be proven, return
retryable `COMPARISON_STALE`; for an ambiguous or oversized update return
`FULL_LOAD_REQUIRED`. The host falls back to a complete paged load.

Discovery and file counting are indeterminate until every eligible mounted
checkout in the cycle has a manifest count. The footer then shows indexed
files divided by the sum of those counts, including collapsed checkouts and
completed jobs. Each accepted patch contributes one file. Incremental updates
count only affected files. Failed jobs report errors separately. Idle status
is blank.

The server checkpoints complete snapshots in `review-patches-v1.sqlite` in
the plugin data directory. On restart a fresh inventory and comparison are
required. External providers must change `snapshotId` whenever patch contents
or endpoints change. Reuse requires the same provider configuration, checkout,
mode, format, snapshot and revisions, plus verified manifest and patch hashes.
The host always issues new comparison handles.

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
worktree administrative directory identity. The latest 512 foreground Git
comparisons are independent of active tracked handles. Tracking freezes a pair
of trees once per scan and streams one four-line diff across the comparison.
Full object IDs, modes and rename pairs identify changed paths on later scans.
Git checks each checkpoint entry against the freshly frozen trees, path,
rename source, full object IDs, modes, diff driver and rendering configuration.
Only missing or changed entries require patch generation. The live SQLite
index uses private temporary rows with a 16 MiB page cache shared across
providers and compatible locations. Temporary indexes and object stores isolate working tree
snapshots; the private index retains a conservative timestamp for same-size edits.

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
