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

The operator supplies the controller function ID and organization ID. Each user
needs their own YC authentication, permission to invoke the function
(`functions.functionInvoker`), and OS Login access to the worker. The reference
deployment grants `compute.osLogin` and `resource-manager.auditor` on the worker
folder. Installing the client does not grant cloud access.

Create `~/.config/workshop/config.json` outside the checkout, or set
`WORKSHOP_CONFIG` to the file path. An explicit Home Manager `configFile` takes
precedence. Use a string, not a Nix path literal, to keep the contents out of
the Nix store. Example with placeholder identifiers:

```json
{
  "functionId": "controller-function-id",
  "organizationId": "cloud-organization-id",
  "login": "alice",
  "ycProfile": "engineering"
}
```

`login` is the user's OS Login name. Omit `ycProfile` to use the current YC
profile. The selected profile is used for both controller invocation and SSH
certificate issuance. Keep credentials in the local YC and GitHub CLI stores.
Test access with `workshop git --version`.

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
Retry `wait`, not `run`. Downloads are separate; use `rsync-down` after recovery.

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

From the checkout root, `workshop deps allow Owner/library SHA` approves one
full lowercase commit. Omit the SHA to follow any single resolved revision of
that repository in the root `Cargo.lock`. Use the same repository spelling as
the build. An approval replaces the previous one for this local checkout path
and repository. `workshop deps revoke Owner/library` removes it. Resync after
changes. Revocation does not erase source already delivered to the shared worker.

On a cache miss the client uses the local `gh` identity. Only the selected Git
commit and tree are delivered, not GitHub credentials or repository history.
Jobs use Git URL rewrites and Cargo's command-line Git support. Tools that
clear Git configuration can read `WORKSHOP_GIT_MIRRORS`, a JSON mapping from
repository name to local bare mirror path. Use exact revisions, not branch
names. The shallow mirror does not include LFS downloads or submodule contents.
