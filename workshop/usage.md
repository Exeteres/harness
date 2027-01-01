# Workshop client

Workshop runs jobs on an existing disposable Yandex Cloud worker. The Harness
Home Manager module installs the CLI and adds [agent instructions](guidance.md)
only when enabled. On x86_64 Linux, import `harness.homeManagerModules.default`
and set:

```nix
programs.harness = {
  enable = true;
  workshop = {
    enable = true;
    # Optional: absolute string pointing to an existing runtime file.
    # configFile = "/run/secrets/workshop";
    # Set ycPackage = null to use an existing yc on PATH.
  };
};
```

By default the package includes `pkgs.yandex-cloud` (allow this unfree package
in the consuming Nixpkgs configuration). The standalone CLI is also available
as `harness.packages.x86_64-linux.workshop` without the agent instructions.

## Connect a teammate

The operator supplies the HTTPS endpoint, operator service account and organization ID.
Each user needs YC authentication, `iam.serviceAccounts.tokenCreator` on that
dedicated, otherwise unprivileged account, and OS Login access to the worker.
Only trusted operators should have this access. Home Manager `endpoint` and
`operatorAccount` override the runtime JSON. The reference
deployment grants `compute.osLogin` and `resource-manager.auditor` on the worker
folder. Installing the client does not grant cloud access.

Create `~/.config/workshop/config.json` outside the checkout, or set
`WORKSHOP_CONFIG` to the file path. An explicit Home Manager `configFile` takes
precedence. Use a string, not a Nix path literal, to keep the contents out of
the Nix store. Example with placeholder identifiers:

```json
{
  "endpoint": "https://example.net/workshop/v1",
  "operatorAccount": "example",
  "organizationId": "cloud-organization-id",
  "login": "alice",
  "ycProfile": "engineering"
}
```

`login` is the user's OS Login name. Omit `ycProfile` to use the current YC
profile. The selected profile is used for both controller invocation and SSH
certificate issuance. The CLI reuses an audience-bound ID token in the Linux
per-user keyring for up to two minutes when the default YC configuration file
is available and there are no `YC_*` environment overrides. Without a keyring
it requests a fresh token. Keep credentials in the local YC and GitHub CLI stores.
Test access with `workshop git --version`. Run `workshop` from a terminal to
open an interactive login shell. Piped input stays non-interactive. Use `-i`
to request a terminal for an explicit command, such as `workshop -i bash`.

All authorized users share the same remote Unix account, files, service names,
and build caches. Use only with trusted teammates. Use distinct absolute paths
such as `/home/alice/src/project` and `/home/bob/src/project` and unique job
names. Identical absolute paths address the same remote workspace.

```sh
workshop run --sync . alice-build-1 devenv shell -- cargo build --locked
workshop run --workspace . alice-test-1 devenv shell -- cargo test --locked
```

The first command syncs before launch. Resync after changes or worker replacement.
Put user-wide Git-style exclusions in `~/.config/workshop/ignore`. No project
configuration or Git changes are needed. Reconnect with `workshop wait NAME`.

For parallel verification, sync once and launch several `--workspace` jobs.
Submissions queue behind an active upload and use the last committed workspace
when they acquire the lock. A later sync waits for all named workspace services
to finish, including passive ones. Stop long-lived services before resyncing.
The directory stays writable: use independent worktrees for incompatible writers.
Raw commands and `--cwd` do not participate.

## Build queue

`workshop queue` reports running, allowed and waiting builds. Only on explicit
user request, use `workshop queue --slots N` (1–128) to change concurrency or
`workshop queue --reset` to restore the default. The selection survives reboots
and worker replacement. Increasing slots
allows immediate admission; reducing them lets running jobs finish.

`workshop status --watch` streams updates until interrupted. `workshop status`
shows the age of the observation, worker sizing, maintenance progress, running build and
benchmark names, queue counts and named CPU leases. Passive services do not
block a reboot and are omitted. Only on explicit
user request, use `workshop reboot --cpu 32 --memory 64GiB` to schedule a
stop/resize/start of the same VM. Add `--slots 16` to persist a new queue
limit (1–128) after a successful restart. Omitting it preserves the current
limit. A failed resize leaves the queue unchanged. `--dry-run` checks quota
without scheduling; it cannot guarantee platform availability. Shapes above
96 vCPUs or 640 GiB use AMD Zen 4 (`standard-v4a`). Smaller shapes use Intel
Ice Lake (`standard-v3`). The worker requires at least 8 GiB. Compute enforces
supported CPU and memory combinations.
`--now` requires explicit permission to interrupt running work. Normally, builds,
running benchmarks and active sessions drain first. Idle CPU leases are released,
and queued reservation requests are cancelled; request them again after restart.
Passive services stop. Older clients'
queued builds drain normally. Keep updated submitting clients connected: they
retry skipped builds with fresh Git relays, preserving relative priority among
requeued jobs. Disconnected clients cannot resubmit. Changed workspaces require
explicit resubmission. Verified sizing survives VM replacement.

Ordinary `workshop run` jobs default to three concurrent slots across all clients
and checkouts on the worker. Submit all independent jobs immediately. The
worker's systemd user manager queues excess starts in `workshop-active-build.slice`
using `ConcurrencySoftMax=3` (systemd 258 or newer). A single job can still
use every CPU. Systemd prefers higher priorities and dispatches ready builds
of equal priority in worker submission order, after uploads and synchronization.
The worker prefixes each build unit with a fixed-width monotonic timestamp
(`zzws:TIMESTAMP:NAME.service`) for systemd's alphabetical tie-breaker. Running
jobs are not preempted. A continuous stream of higher priority jobs can still
delay lower priorities.

Non-passive `workshop run` jobs have a two-hour execution limit, excluding time
in the queue. Override it before the job name, for example
`workshop run --timeout 30m test-name cargo test`. At the limit Workshop sends
SIGTERM and gives the service 30 seconds to exit before killing its remaining
processes. This works even when the submitting client is disconnected.

`wait NAME` follows a queued start through completion. Cancel queued or running
work with `workshop systemctl --user stop NAME`. Both commands resolve the
original name. For raw systemctl operations use the full unit ID shown by
`workshop systemctl --user list-jobs`. A queued workspace job holds
its source against resync. Use plain shell commands or `run --light` for short
diagnostics. Sync, passive services and standalone Docker commands do not
consume slots. Never wait inside a build for another build slot to become free.

## CPU reservations for benchmarks

Build the executable through the regular queue first. For one measurement:

```sh
workshop run --reserve-cores=2 --ttl=5m --workspace . alice-speed ./target/release/bench
```

For comparisons on the same cores, wait for `reserve` to succeed, then run:

```sh
workshop reserve --cores=2 --smt=off --ttl=15m alice-perf
workshop run --reservation=alice-perf --workspace . alice-base ./baseline
workshop run --reservation=alice-perf --workspace . alice-next ./candidate
workshop release alice-perf
```

`workshop reservations` lists active and waiting requests, usable CPU IDs,
remaining time and member commands. Reservation names and run names are shared
worker-wide; use unique names. Use `release` for named reservations (including
queued requests), and `workshop systemctl --user stop NAME` for individual runs.
`workshop wait NAME` follows a run across admission and completion.

Reservations queue separately in FIFO order after sync. Named reservations
default to two cores. At most four guest cores or half the worker, whichever
is smaller, can be reserved at once. Each allocation excludes all sibling
threads from regular Workshop builds, diagnostics, passive services and Docker
workloads. `--smt=off` uses one thread per core and leaves its siblings unused
by Workshop. It does not change host SMT. Commands sharing one lease run one
at a time. Only processes in the benchmark service use the reserved CPUs;
external daemons, including Docker, do not move into the reservation.

The default TTL is 15 minutes (1s to 24h). It starts at admission and survives
SSH disconnects. Expiry or release stops associated commands. One-shot runs
automatically return their cores on exit. Reservations count as active work.
Guest CPU affinity does not isolate memory, disk, host scheduling or kernel work.

## Git checkouts

Run `workshop run --sync . NAME COMMAND ...` at an ordinary Git root or a
registered linked worktree. This also upgrades existing source-only workspaces.
`--workspace .` reuses the result, including the same index and history. The
worker uses a managed `.git` pointer and detached HEAD. Only HEAD ancestry
available locally and staged objects are eligible, including unpublished commits.
Git configuration, hooks, reflogs, other branches and worktree registrations
are not copied. Sync rebuilds the index from modes, IDs, stages and paths, not
local stat data. Local Git is authoritative. Do not edit the worker repository.

Ignored files, protected paths and user exclusions are withheld from source
and Git blob delivery. All other source is included by default. Names such as
`secrets` do not affect selection. Once per session, review current and historical
paths and manually add sensitive inputs to `~/.config/workshop/ignore`.
Original commit messages, paths and tree hashes are visible. Withheld index
entries are marked skip-worktree. Commands reading excluded blobs, such as a
full fsck of a filtered repository, may fail. Shallow checkouts stay shallow;
submodule repositories, LFS objects and private Git configuration are not mirrored.

Workshop uses cgroups and adds no namespace sandbox or sudo restriction. The
development worker supports mapped user, mount, network and PID namespaces via
`unshare`. Use regular `sudo` for additional privileged setup and run the test
under its required identity. Workloads on this worker are mutually trusted.

## Workspace permissions

Sync and named services use umask `0022`. Source permissions are capped at
`0755`, including executable bits. Sync tightens writable directories only
when it can verify that it created them. It leaves sticky `/tmp` and `/var/tmp`
alone. If a legacy or shared parent is unsafe, ask its owner to check the
reported path and remove group/other write permission on that directory only
(`chmod go-w -- PATH`), or use a fresh checkout path. For a private OS Login
home, the owner must allow `workshop` traversal (`setfacl -m u:workshop:--x
PATH`). Sync does not recursively change caches or generated files.

## Recover a named job

Run `workshop wait NAME` even if submission disconnected. It never submits a
command. Each call starts a new replay, so replace any partial transcript.
It follows the same systemd invocation until completion and returns its exit
code. A command exiting 255 is labelled `completed`; a broken SSH channel
reports an unconfirmed result. A signal returns 128 plus its number. Launch
failure (125), unknown name (66) and expired result (69) have distinct
diagnostics. Unknown means no evidence on this worker, not proof the command
never ran: submission may still be in flight or the VM may have been replaced.
Retry `wait` on transport errors. Tasks and the VM disk are transient. Once a
task or result is unavailable, resync and restart repeatable verification with
a new name. Check for side effects before retrying a mutation. Downloads are
separate; use `rsync-down` after recovery.

Replay is available for up to 24 hours after exit on the same worker, subject
to unit and journal retention. Reboot, VM deletion, name reuse or journal
rotation can shorten this. Each replay starts with at most 4,096 journal
records (including service markers), then streams live records. Missing start
markers or lost cursors produce a warning. Storage is bounded by the worker's
shared journald limits; the replay cutoff does not delete journal entries.
As with the original services, journald combines stdout and stderr into a
line-oriented log on stdout. Empty lines, whitespace and binary data may be
normalized, and individual records lost by journald cannot always be detected.
Workshop diagnostics go to stderr. Use file downloads for byte-exact artifacts.

## Private GitHub dependencies

Sign in locally with `gh`. Shell commands and non-passive `run` jobs rewrite
GitHub HTTPS, `git@github.com:` and `ssh://git@github.com/` fetches through an
SSH reverse forward to the local read-only Go Git relay. It uses the client's
GitHub permissions for all repositories and revisions. No checkout registration,
lockfile parsing or worker credentials. The trusted worker shares relay access
while connected and may retain fetched source. The token stays local.

Keep the submitting client connected until fetches finish. `wait` recovers the
job, not the tunnel. Passive jobs, containers, Git LFS, pushes, APIs and tools
that clear Git configuration are outside this mechanism. Fetch before detaching.
