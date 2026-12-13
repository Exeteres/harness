# Workshop integration

Workshop is disabled by default. Enable it only in Rebecca's Home Manager
configuration, alongside `programs.harness.enable = true;`:

```nix
programs.harness.workshop.enable = true;
```

This registers the OpenCode V2 plugin, loads its guidance and installs its
dependencies. ExetRouter works independently. `default.nix` packages the
TypeScript sources in `server/` and a background runner. There is no separate
Workshop CLI.

Set `programs.harness.workshop.configFile` to the absolute runtime path of a
JSON file containing `functionId`, `organizationId`, and `login`.
The host provisions this file. If the option is unset, the plugin uses
`WORKSHOP_CONFIG` in the OpenCode service environment. Keep
credentials out of the Nix store. The local YC profile must have Function invocation and OS
Login access. The SSH login must be able to invoke the installed task controller.
The runner provisions each admitted workspace under `/var/lib/workshop-workspaces`
with uploader and runner access; the client preserves that access during source sync.

The tools are available in the `workshop` Code Mode namespace. Builds,
port forwards and Android previews run as native OpenCode background shell commands.
OpenCode reports their exit and output; Workshop sends no extra notification.
`workshop.shell` and `workshop.android_adb` return their results directly.
Shell calls wake stopped workers and wait for verified readiness before
connecting, without creating a build or uploading a checkout. Startup is
bounded to five minutes, separately from the command execution timeout.
Retries of a keyed API request are duplicate-safe when the original key,
payload and session are preserved, even after an ambiguous transport failure.
Agents should retry transient failures rather than avoid retrying for fear of
duplicates. A fresh task-tool call generates a new key and is a new request,
not recovery of the original one.
Build permissions
match the submitted command; Android permissions match the device name.
The executors enforce these checks regardless of how the tool is invoked.

The controller reconciles on its timer, on explicit queue advancement, and on
worker callbacks, not during a client GET. It can return
the same `ready` status for a newly admitted task and a worker task that is
still queued. The client uses the same capability on retries, persists the
upload marker before launching, and never resynchronizes an admitted checkout.
The controller interrupts tasks on worker generation changes; the client
does not replay a command on a replacement VM. The API result only mirrors
status, exit code, and usage. The SSH worker's `wait` record supplies output.
The worker currently returns a 64 KiB tail per stream without an original
truncation flag; the client bounds that tail further.

Source snapshots honor Git's standard ignore files and `.workshopignore`.
Rsync performs delta transfer to a task-specific workspace; there is no
cross-task source mirror. `workshop.task.cwd` selects a local Git checkout and
working directory: use an absolute local directory or a path relative to the
session's Git root. An explicit path can select a different checkout. With
`remoteCwd`, the command instead starts at that absolute worker directory;
this does not change which local checkout is uploaded.

Artifact paths and globs are evaluated on the worker, relative to the uploaded
checkout root or absolute, and are lexically normalized. They never name a
local destination. Artifacts go to private XDG state, not the checkout. When
absolute patterns are used, results are separated under `checkout/` and
`remote/` within the task's artifact directory. Do not request secrets.
Validate SSH host-key rotation, rsync permissions, certificate export, and
artifact retrieval before worker retirement. Verify the controller accepts
authenticated Function invocation envelopes and that scrcpy inherits the
server session's desktop environment. Android renewal requires a verified
live ADB connection through the SSH gateway. The current DELETE route marks
the API resource released; guest-side liveness and Android VM retirement are
still governed by their respective timers.

## DATA bucket artifact mirror

For dependency files that Workshop cannot reliably download, first check the
shared `s3://<DATA-bucket>/mirror/<artifact>/<version>` key. Reuse the object
only if it matches the expected checksum from a trusted source. Do not overwrite
an existing object whose checksum differs. If the object is missing, fetch the
artifact locally and verify its checksum. Upload it with
`yc storage s3 cp <LocalPath> <S3Uri>` either locally with your own `yc`
credentials or from the worker using VM metadata authentication as
`workshop-worker`. Do not use the worker's static key. Use `yc storage s3`
for all manual S3 operations. On the worker, the preinstalled `yc` uses guest
metadata authentication as `workshop-worker`. Static `~/.aws/credentials` and
`~/.aws/config` are reserved for S3-backed cache tools and mounts.

The mirror stores versioned artifacts, not secrets or source mirrors.
`/workshop/persistent` is for small reusable scripts and assets;
`/workshop/cache/<project>/<tool>` is for regenerable, tool-managed data.
Never print or copy credential files. Numbered setup extensions may consume
pinned mirror objects downloaded with `yc storage s3 cp <S3Uri> <LocalPath>`.
Verify the pinned checksum
after downloading and before using the artifact. Before activation, verify
with infra that the worker uses metadata authentication and the bake can read
the pinned object.

## Rebecca acceptance test

Run `nix build path:.#checks.x86_64-linux.workshop --no-link` from the harness
checkout to test the runtime and packaged plugin before deployment.

Do not activate until the deployment coordinator supplies the **new** Function
ID and confirms the build and Android images are ready. Update only the
`functionId` in the host's SOPS-managed controller configuration.
Confirm the evaluated value against the handoff
without printing private configuration. From the dotfiles checkout:

```sh
nix flake update harness --flake path:.
nix flake check path:. --no-build
nix build path:.#nixosConfigurations.rebecca.config.system.build.toplevel --no-link
sudo nixos-rebuild switch --flake path:.#rebecca
```

Run the remaining commands as the desktop user with the YC profile and a
working OpenCode model. Use the shared OpenCode service, not `--standalone`, so
it can deliver notifications after `opencode run` exits. Run `/reload` in the
TUI if the existing service has not loaded the new harness configuration.

```sh
scratch=$(mktemp -d /tmp/opencode/workshop-e2e.XXXXXX)
mkdir "$scratch/checkout"
cd "$scratch/checkout"
git init -q
printf 'workshop-e2e artifact\n' > fixture.txt
git add fixture.txt
opencode api GET /api/plugin | jq -e '.data[] | select(.id == "workshop")'

opencode run --format json --title workshop-build-e2e \
  'Use execute (Code Mode), not a direct tool or shell. Find the Workshop task tool in the workshop namespace. Call it exactly once with {"command":"mkdir -p out && cp fixture.txt out/probe.txt && sha256sum out/probe.txt","artifacts":["out/probe.txt"],"timeoutSeconds":120}. Print its queued task ID and end this turn without polling or resubmitting.' \
  | tee "$scratch/build.jsonl"
```

Check the JSONL for the `execute` call and the queued task ID. Use the OpenCode
session ID from the run (not the Workshop task ID). After the background task
completes, inspect the same session without sending it another prompt:

```sh
opencode api GET "/api/session/$build_session/context" > "$scratch/build-context.json"
jq -r '.. | strings | select(contains("Workshop result"))' "$scratch/build-context.json"
```

Require a background shell result for the queued ID with terminal state
`succeeded` and exit code `0`. Set `artifact` to the retrieved absolute path
reported in that result, then verify both content and checksum:

```sh
cmp fixture.txt "$artifact"
sha256sum fixture.txt "$artifact"
test ! -e out/probe.txt
```

Use a coordinator-approved device name in `device`. The PNG test verifies ADB
binary output without modifying the device. Use the same OpenCode session for
both preview calls so the second must reuse the first window.

```sh
opencode run --format json --title workshop-adb-e2e \
  "Through execute and the workshop namespace only, call the Android ADB tool for device $device with args [\"exec-out\",\"screencap\",\"-p\"] and timeoutSeconds 60. Return the tool's reported exit code, truncation and file path." \
  | tee "$scratch/adb.jsonl"

opencode run --format json --title workshop-preview-e2e \
  "Through execute and the workshop namespace only, call the Android preview tool twice sequentially for device $device with identical inputs. Return both tool results; do not close the window." \
  | tee "$scratch/preview.jsonl"
```

Check ADB reports exit `0`, no truncation, and a path with PNG signature
(`od -An -tx1 -N8 "$png"` should show `89 50 4e 47 0d 0a 1a 0a`). Check
preview reports `opening` then `reused` and exactly one scrcpy window is
visible. Close that window normally and look for the background shell's `closed`
result in `/api/session/$preview_session/context`. Ask the controller operator
to confirm the associated preview lease is `released`; an API release is not
proof of immediate VM retirement.
