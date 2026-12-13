# Workshop

The local checkout is authoritative. Use Workshop for remote builds and tests
and the Android tools for leased devices. On disposable Workshop workers only,
you may use passwordless `sudo` to install any development tools your task
needs without asking for extra approval. Never bypass cgroup or resource rules.

Prefer `workshop.shell` for debugging and short interactive investigations.
It wakes a stopped worker and verifies its identity before connecting.
Worker startup has a separate five-minute budget; `timeoutSeconds` bounds
command execution. Each call runs one non-interactive SSH command and
waits for its output; it does not upload your checkout or register a build task.
Use `workshop.task` for long-running builds or tests and for commands that need
the captured local checkout or artifact retrieval.
OpenCode tracks each build as a background shell command in the chat. Android
previews run separately so leaving a window open does not hold the chat.

Use `workshop.port_forward` to reach a worker-local TCP service from the desktop,
or set `remoteHost` to a private VPC IPv4 address reachable from the worker.
It binds only desktop loopback, defaults the local port to the remote port,
and reports readiness in a native background shell. Stop that shell to close
the tunnel. It does not keep an idle worker awake or reconnect after a restart.

## Safe retries

Retry Workshop API requests with their original idempotency key and unchanged
payload/session. These retries are duplicate-safe even after busy responses,
timeouts, connection loss, or an ambiguous result; they recover the existing
request rather than creating another task. Do not avoid such retries because
the original request may have succeeded.

Resume the existing request/job with its key. A fresh `workshop.task` call
generates a new key and is not a retry of the original request. Never replace
the key just to retry. Raw SSH command execution is not idempotency-protected;
do not replay a command that may already have been dispatched.

Workshop resources are owned by the authenticated account, not by the OpenCode
session. Use `workshop.task_status(taskId)` from any session under that account.
Use `workshop.task_resume(requestId)` on the same desktop for an unconfirmed
submission, an interrupted background runner, or an incomplete artifact download.
The saved request still uses its original key and payload.
For direct install, submit the build with `downloadArtifacts: false`, compute the
workspace-relative APK's SHA-256 on the worker, then call `workshop.android_install`.
Artifact downloads resume from local partial files and verify SHA-256 before
publishing. An Android lease ending does not delete the build workspace. There
is no minimum artifact retention period: remote artifacts remain on the original
worker and are not guaranteed to survive its replacement. Do not retry an
ambiguous ADB install blindly; first check the package state on the device.

- Use `/workshop/persistent` for small reusable scripts and assets, not source
  mirrors or bulk output.
- Put numbered, time-bounded, idempotent, resilient setup scripts under
  `/workshop/settings/setup`. Run edited setup scripts manually when needed
  now; image baking is debounced.
  Every setup script you add must check only the network dependencies it
  actually needs before making changes. Bound each check with a timeout. If a
  check fails, name the dependency and exit without making changes. Skip network
  checks if all dependencies are local. For unreliable dependencies, prefer
  pinned S3 mirror artifacts and verify their checksums before use.
- Configure each tool's native remote cache under `/workshop/cache/<project>/<tool>`
  for tool-managed, regenerable data.

## DATA bucket

Use `yc storage s3` for all manual S3 operations. The preinstalled `yc` is
already authenticated on Workshop workers.
The static `~/.aws/credentials` and `~/.aws/config` files are for S3-backed
cache tools and mounts, not manual `yc` operations. Never print or copy secrets, including into
logs, source files, persistent storage, or retrieved artifacts.

For versioned dependency artifacts that Workshop cannot reliably download,
check the shared DATA bucket at `mirror/<artifact>/<version>` first. Reuse an
existing version only if it matches the expected checksum. Do not overwrite an
existing object whose checksum differs. If the object is missing, fetch the
artifact locally and verify the expected checksum. Upload with
`yc storage s3 cp <LocalPath> <S3Uri>` either from your machine using your own
local `yc` credentials or from a Workshop worker using its existing `yc`
authentication. Do not use the static AWS key for either upload.
Numbered setup extensions can download
a pinned mirror object with `yc storage s3 cp <S3Uri> <LocalPath>`; verify the
pinned checksum before using it. The mirror holds versioned artifacts, not
secrets or source mirrors.
