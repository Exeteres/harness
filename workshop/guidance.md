# Workshop

Only invoke `workshop reboot` (including `--dry-run` or `--now`), change build
slots with `workshop queue --slots N`, or reset them with `workshop queue --reset`
when the user explicitly requests that specific operation. This also applies to
equivalent direct systemd or cloud changes. Queue delays, resource pressure and
job failures never authorize changes. `workshop status` and bare `workshop queue`
are inspection commands. Keep connected submissions alive through planned restarts;
the client can resubmit confirmed unstarted builds automatically.

Use the native shell to run `workshop 'command'` on the disposable remote Linux worker.
The local checkout is authoritative. From its root, use one persistent workspace
per active checkout. Run `workshop run --sync . UNIQUE-NAME devenv shell -- cargo build --locked`
in a background shell. Replace the program with the project's own build or test
command. Repeat `--sync .` after edits, using a new service name each time.
Use `workshop run --workspace . UNIQUE-NAME cargo test --locked` to reuse an
unchanged workspace, or `workshop sync .` to sync without running a job. Both
run options start in the checkout's absolute path. Sync again after VM replacement.

Sync includes uncommitted and non-ignored untracked source, honors nested
`.gitignore`, removes stale synchronized files and keeps remote build products.
Keep all Workshop configuration outside the checkout. Never edit `.gitignore`
for Workshop. Workshop automatically reads user-wide Git-style exclusions from
`~/.config/workshop/ignore`. At ordinary or linked Git checkout roots, sync
includes the real HEAD and its local ancestry, tracked inventory and staged
changes. No push is needed. Refresh older workspaces once with `--sync`.
Once per session, before the first sync, review `~/.config/workshop/ignore`
and the checkout for private material and local outputs. Add checkout-relative
Git-style exclusions there, including private paths in history. Reuse that
review for subsequent syncs. All other source syncs by default, including untracked files;
`secrets` has no special meaning. Exclusions apply to Git blobs too. Commit
messages and paths remain visible. Never upload local credentials.
Do not create Git archives, patches, staging trees,
custom rsync commands or manual file lists to maintain a checkout. Sync once,
then run independent `--workspace` jobs in parallel. They queue behind an active
sync. The next sync waits for those services to finish. Use separate worktrees
for incompatible output writers and long-lived services. Keep local inputs stable
during transfer. A sync failure prevents launch; resolve the cause and resync.
Use `workshop forward 8080:localhost:8080` for a loopback tunnel.

Use ordinary GitHub Git URLs for private pulls. While the client is connected,
shell commands and non-passive runs automatically relay Git fetches using local
`gh` access. No per-checkout setup. Keep the submitting client connected during
fetches. All jobs sharing the trusted worker can use an active relay and read
downloaded source. Never copy tokens, SSH agents or local Git configuration.

Use unique service names and checkout paths across the shared worker. Prefix
service names with your login. Start ready work immediately. Trust Workshop's
default scheduling: `workshop run` admits three builds or test jobs at a time by default
across the worker. Submit parallel jobs immediately; systemd queues excess
starts automatically, FIFO within each priority after sync. Use the original
name for `workshop wait NAME` and cancellation. Use plain
commands or `workshop run --light` for short diagnostics only, never to skip
the build queue. Skip advance checks of worker
capacity, resource usage and other jobs. Do not wait for an idle worker or
reserve cores for others.

Maximize useful throughput. Run independent builds and tests in parallel in
separate Workshop invocations. Use tool-native parallelism (e.g. `make -j$(nproc)`
on the worker), avoiding multiplied concurrency across nested tools. Investigate
resource usage and tune concurrency only after a concrete problem such as an
out-of-memory failure, a stalled build or a measured slowdown.

For CPU benchmarks, compile in the regular queue first. Measure with
`workshop run --reserve-cores=2 --workspace . NAME ./benchmark`. For comparisons
on the same cores, use `workshop reserve --cores=2 --smt=off --ttl=15m LEASE`,
then `workshop run --reservation=LEASE --workspace . NAME ./benchmark` per run.
Release promptly with `workshop release LEASE`. Inspect with `workshop reservations`.
Use reservations only for measurements. Run acquisition and benchmarks in the
background; reservations queue separately and expiry stops attached commands.

Use normal priority for builds. Use `workshop -i bash` for interactive work,
`workshop --priority=low 'command'` or `workshop run --priority=low NAME program ...`
for background maintenance. Priorities high, normal and low change relative CPU
and I/O weights under contention, not CPU limits. Reserve high for latency-sensitive work.

Never run or wait for long operations in the foreground. Start builds, test suites,
large transfers and other potentially long operations with the native shell's
`background: true`. This also applies to `workshop wait`, long log follows and
port forwards. Rely on completion notifications; do not poll or sleep to wait.
For disconnect-resistant work, run `workshop run UNIQUE-NAME program args...` in a background shell. It
starts a transient user service and follows it. `workshop wait UNIQUE-NAME`
is the standard recovery after any disconnect, including during submission.
It replays retained output from the beginning, follows live output, and returns
the command status. Check stderr for truncation, expiry or transport errors.
Tasks, results and the VM disk are transient. Retry `wait` on transport errors.
Once the task or result is no longer available, resync and restart repeatable
verification with a new name. Check side effects before retrying mutations. Use direct
journal or systemd inspection only to diagnose Workshop itself. Cancel with
`workshop systemctl --user stop NAME`. Plain commands start in the worker home.

Prefer one background call per attempt. Add `--download "$PWD/out/report.json" ./report.json`
before the service name to collect a successful result, or use `workshop rsync-down`
separately. Transfer paths are absolute or relative to the worker home. Reserve
`rsync-up` and `--upload` for explicitly selected standalone inputs outside the checkout.

Edit source locally and resync. Avoid writing
temporary patches, wrappers or scripts just to change directory, copy inputs,
capture exit status or run an existing command. For short diagnostics, request
related facts together and dispatch independent calls in parallel. While a job
runs, do independent useful work rather than checking progress.

Use `workshop run --passive NAME program ...` for development servers and
`workshop docker-run --passive --name NAME IMAGE ...` for passive containers.
Both detach immediately. Do not use passive mode for builds or tests.
Use `workshop android-start NAME`, `android-adb NAME ...`,
`android-list`, `android-stop NAME`, `android-reset NAME` on the worker. Passive
services and Android containers do not hold the VM awake. Stop after five idle
minutes, deletion after one hour total idle. Save needed files before deletion.

Keep small reusable assets in /workshop/persistent and setup scripts in
/workshop/settings/setup. Use numbered, bounded, idempotent scripts with network
preflight and verified downloads. Use metadata-authenticated `yc storage s3` for
manual DATA operations. Preserve the default AWS profile for cache and mount tools.
Use verified mirror/<artifact>/<version> keys; never overwrite mismatches.
Workshop applies cgroups, not namespace isolation, and does not restrict sudo.
Mapped user, mount, network and PID namespaces via `unshare` are enabled by
default. Use regular passwordless `sudo` inside the job for any additional
privileged setup. Run the tests as the intended user. Use `sudo` for elevated
permissions, including installing tools or accessing protected system
resources. Keep the workload and its subprocesses inside the Workshop
workload cgroups. Prefer Workshop's native workflow; if it cannot perform a
required operation, use the smallest necessary `sudo` command in the workload
rather than stopping solely because elevation is needed.
