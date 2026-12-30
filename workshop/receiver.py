"""Worker side of a single Workshop sync. Uses only Python's standard library."""

import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

STATE = Path.home() / ".local/state/workshop-sync"
BUILD_SLICE = "workshop-active-build.slice"
MAINTENANCE = Path("/run/workshop-maintenance")


def owned_directory(path, created, mode=None, stack=None):
    """Only tighten a directory we created and can still identify."""
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise NotADirectoryError(path)
    if (
        info.st_uid == 0
        and info.st_mode & stat.S_ISVTX
        and path in (Path("/tmp"), Path("/var/tmp"))
    ):
        return
    unsafe = info.st_mode & 0o022
    if (
        not created
        and not unsafe
        and (mode is None or (mode & 0o700 == 0o700 and info.st_mode & 0o777 == mode))
    ):
        return
    # Keep provenance on the inode itself: a path or inode number alone can
    # later refer to an unrelated directory. No files in the workspace.
    marker = "user.workshop.created"
    identity = hashlib.sha256(os.fsencode(path)).digest()
    managed = info.st_uid == os.getuid() and not path.is_mount()
    if managed and not created:
        try:
            managed = os.getxattr(path, marker, follow_symlinks=False) == identity
        except OSError:
            managed = False
    if not managed:
        if unsafe:
            raise ValueError(
                f"Unsafe writable directory {path}; cannot prove Workshop ownership. "
                "Have its owner verify it and remove group/other write access (chmod go-w), or sync from a new path."
            )
        return
    final = info.st_mode & 0o755
    if mode is not None:
        final &= mode
    # A read-only source directory still needs owner write while installing.
    temporary = final | 0o700 if stack is not None else final
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if not os.path.samestat(info, os.fstat(fd)):
            raise ValueError(f"Directory changed during synchronization: {path}")
        if created:
            try:
                os.setxattr(fd, marker, identity)
            except OSError as error:
                # Without xattrs, future unsafe modes need owner intervention.
                if error.errno != errno.ENOTSUP:
                    raise
        if temporary != final:
            saved = os.dup(fd)
            stack.callback(os.close, saved)
            stack.callback(os.fchmod, saved, final)
        if stat.S_IMODE(info.st_mode) != temporary:
            os.fchmod(fd, temporary)
    finally:
        os.close(fd)


def directory(root, create, mode=None, stack=None):
    if not root.is_absolute() or len(root.parts) < 3 or ".." in root.parts:
        raise ValueError("Expected an absolute project path")
    if (
        root in STATE.parents
        or root.is_relative_to(STATE)
        or root.is_relative_to("/workshop")
    ):
        raise ValueError("Reserved workspace path")
    current = Path("/")
    for part in root.parts[1:]:
        current /= part
        if current.is_symlink():
            raise ValueError(f"Refusing symlink directory: {current}")
        created = False
        if create and not current.exists():
            initial = (
                (mode | 0o700) & 0o755
                if current == root and mode is not None
                else 0o755
            )
            try:
                current.mkdir(mode=initial)
                created = True
            except FileExistsError:
                pass
            except PermissionError:
                if (
                    current.parts[1] != "home"
                    or len(current.parts) < 4
                    or part.startswith(".")
                ):
                    raise
                # Another checkout may be creating the same parent concurrently.
                with tempfile.TemporaryDirectory(dir=STATE) as temp:
                    parent = Path(temp) / "parent"
                    parent.mkdir(mode=initial)
                    result = subprocess.run(
                        ["sudo", "-n", "mv", "-Tn", "--", parent, current], check=False
                    )
                    if result.returncode or current.is_symlink():
                        raise PermissionError(current) from None
                    created = not parent.exists()
        owned_directory(
            current,
            created,
            mode if current == root else None,
            stack if current == root else None,
        )
        if not os.access(current, os.X_OK):
            raise PermissionError(
                f"Cannot traverse {current}; ask the owner to grant workshop traversal or use a different checkout path"
            )


def kind(path):
    try:
        mode = path.lstat().st_mode
    except (FileNotFoundError, NotADirectoryError):
        return None
    if stat.S_ISDIR(mode):
        return "d"
    if stat.S_ISLNK(mode):
        return "l"
    if stat.S_ISREG(mode):
        return "f"
    raise ValueError(f"Unsupported remote file: {path}")


def save(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, separators=(",", ":")))
    temp.replace(path)


def validate(root, old, files):
    # Inspect parents before children, including stale paths. Never unlink
    # through a parent replaced by a remote symlink.
    blocked = set()
    shared = set()
    for name in sorted(old.keys() | files.keys()):
        rel = Path(name)
        if rel.is_absolute() or ".." in rel.parts or not rel.parts or str(rel) != name:
            raise ValueError("Invalid manifest entry")
        if str(rel.parent) in blocked:
            blocked.add(name)
            continue
        actual = kind(root / name)
        if actual != "d":
            blocked.add(name)
        if actual is None:
            continue
        if actual != "d" and old.get(name) in {"d", "shared"}:
            raise ValueError(f"Remote directory replaced: {name}")
        if (actual == "d" and name not in old) or old.get(name) == "shared":
            shared.add(name)
        if (name not in old or name in shared) and not (
            actual == "d" and files.get(name, "d") == "d"
        ):
            raise ValueError(f"Remote-only path conflicts with source: {name}")
        if actual == "d" and files.get(name, "d") != "d":
            for child in (root / name).rglob("*"):
                relative = str(child.relative_to(root))
                if relative not in old or old[relative] == "shared":
                    raise ValueError(
                        f"Remote-only path conflicts with source: {relative}"
                    )
        if actual == "l" and files.get(name) == "d":
            raise ValueError(
                f"Remove the synchronized link before replacing it with a directory: {name}"
            )
    return shared


def owned_checkout(root, state):
    marker = root / ".git"
    return kind(marker) == "f" and marker.read_bytes() == os.fsencode(
        f"gitdir: {state}/repository\n"
    )


def pack_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare_checkout(root, state, metadata, stack):
    previous = state / "repository"
    if kind(root / ".git") and not owned_checkout(root, state):
        raise ValueError("Refusing to overwrite an unmanaged .git")
    tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=state)))
    draft = tmp / ".git"
    env = {
        "PATH": os.environ["PATH"],
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
    }

    def git(*args, **kwargs):
        return subprocess.check_output(["git", *args], cwd=tmp, env=env, **kwargs)

    git("init", "-q", "--template=", "--object-format=" + metadata["format"])
    packs = draft / "objects/pack"
    wanted = set(metadata["objects"])
    retained = {}
    record = previous / "workshop-cache.json"
    if owned_checkout(root, state) and record.is_file():
        # Carry forward only whole managed packs still entirely authorized.
        # Never inherit worker config, hooks, loose objects or extra refs.
        for name, cached in json.loads(record.read_text()).items():
            ids = cached["objects"]
            if (
                not re.fullmatch(r"pack-[0-9a-f]{40,64}", name)
                or not set(ids) <= wanted
            ):
                continue
            old = previous / "objects/pack"
            parts = [name + suffix for suffix in (".idx", ".pack")]
            if all(
                kind(old / part) == "f" and pack_hash(old / part) == cached[part]
                for part in parts
            ):
                for part in parts:
                    os.link(old / part, packs / part)
                retained[name] = cached
                wanted.difference_update(ids)
    missing = sorted(wanted)
    print(json.dumps(missing), flush=True)

    def receive():
        if missing:
            with tempfile.TemporaryFile(dir=tmp) as pack:
                shutil.copyfileobj(sys.stdin.buffer, pack)
                pack.seek(0)
                digest = git("index-pack", "--stdin", stdin=pack).split()[-1].decode()
            name = "pack-" + digest
            with (packs / (name + ".idx")).open("rb") as index:
                ids = {
                    line.split()[1].decode()
                    for line in git("show-index", stdin=index).splitlines()
                }
            if ids != wanted:
                raise ValueError("Git pack inventory mismatch")
            retained[name] = {
                "objects": missing,
                name + ".idx": pack_hash(packs / (name + ".idx")),
                name + ".pack": pack_hash(packs / (name + ".pack")),
            }
        save(draft / "workshop-cache.json", retained)
        if metadata["shallow"]:
            (draft / "shallow").write_text(
                "".join(oid + "\n" for oid in metadata["shallow"])
            )
        if metadata["head"]:
            (draft / "HEAD").write_text(metadata["head"] + "\n")
            git("rev-parse", "--verify", "HEAD^{tree}")
        index = b"".join(
            os.fsencode(f"{mode} {oid} {stage}\t{path}\0")
            for mode, oid, stage, path in metadata["entries"]
        )
        git("update-index", "-z", "--index-info", input=index)
        if metadata["excluded"]:
            git(
                "update-index",
                "--skip-worktree",
                "-z",
                "--stdin",
                input=b"".join(
                    os.fsencode(path) + b"\0" for path in metadata["excluded"]
                ),
            )
        return draft

    return receive


def install_checkout(root, state, draft):
    marker = root / ".git"
    repository = state / "repository"
    if draft is None:
        if owned_checkout(root, state):
            marker.unlink()
            shutil.rmtree(repository, ignore_errors=True)
        return
    if kind(repository):
        repository.rename(draft.parent / "old")
    draft.rename(repository)
    if not owned_checkout(root, state):
        with marker.open("xb") as stream:
            stream.write(os.fsencode(f"gitdir: {repository}\n"))


def apply(root, state, files, modes, stack, metadata):
    manifest = state / "manifest.json"
    pending = state / "pending.json"
    old = json.loads(manifest.read_text()) if manifest.exists() else {}
    if pending.exists():
        # A file-to-directory conversion may not have reached the unlink yet.
        # Accept the previous kind only when it was already ours.
        pending_files = json.loads(pending.read_text())
        for name, previous in old.items():
            if (
                previous == "f"
                and pending_files.get(name) == "d"
                and kind(root / name) == "f"
            ):
                pending_files[name] = previous
        old = pending_files
    validate(root, old, files)
    # Orphaned stages contain only uncommitted source, never build products.
    for orphan in state.glob("incoming-*"):
        shutil.rmtree(orphan)
    with tempfile.TemporaryDirectory(prefix="incoming-", dir=state) as temp:
        stage = Path(temp)
        print(stage, flush=True)
        receive = prepare_checkout(root, state, metadata, stack) if metadata else None
        if sys.stdin.buffer.readline() != b"commit\n":
            raise ValueError("Transfer interrupted before commit")
        draft = receive() if receive else None
        shared = validate(root, old, files)
        for name in sorted(old.keys() | files.keys()):
            if (old.get(name) in ("d", "shared") or files.get(name) == "d") and kind(
                root / name
            ) == "d":
                owned_directory(root / name, False, modes.get(name, 0o755), stack)
        for name in shared & files.keys():
            files[name] = "shared"
        # A disconnect during installation leaves a recoverable ownership union.
        # The next sync reconciles even files added by the interrupted attempt.
        save(pending, old | files)
        removed = changed = 0
        for name in sorted(old, reverse=True):
            if old[name] == "shared" or (name in files and old[name] == files[name]):
                continue
            path = root / name
            if kind(path) == "d":
                if not any(path.iterdir()):
                    path.rmdir()
            elif path.is_symlink() or path.is_file():
                path.unlink()
                removed += 1
        for name in sorted(files):
            dest = root / name
            if files[name] in {"d", "shared"}:
                if not dest.exists():
                    mode = modes.get(name, 0o755)
                    dest.mkdir(mode=(mode | 0o700) & 0o755)
                    owned_directory(dest, True, mode, stack)
            elif kind(stage / name) is not None:
                (stage / name).replace(dest)
                changed += 1
            elif kind(dest) != files[name]:
                raise ValueError(f"Missing synchronized file: {name}")
        install_checkout(root, state, draft)
        save(manifest, files)
        pending.unlink()
        print(
            f"Workshop synced {root}: {changed} updated, {removed} removed",
            file=sys.stderr,
        )


def active(unit):
    # Pending systemd start jobs also own their workspace while queued.
    output = subprocess.check_output(
        ["systemctl", "--user", "show", "--property=SubState,Job", "--", unit],
        text=True,
        timeout=15,
    )
    fields = dict(line.split("=", 1) for line in output.splitlines())
    return bool(fields["Job"]) or fields["SubState"] not in {"exited", "failed", "dead"}


def readers(state, wait):
    record = state / "readers.json"
    units = json.loads(record.read_text()) if record.exists() else []
    while True:
        units = [unit for unit in units if active(unit)]
        save(record, units)
        if not wait or not units:
            return units
        print("Workshop sync waiting for " + ", ".join(units), file=sys.stderr)
        while active(units[0]):
            time.sleep(1)


def configure_queue(setting, runtime, home, persistent):
    # Keep a local copy for ordinary boots when the DATA mount is not yet
    # available. New machines restore it from DATA before becoming ready.
    relative = Path("systemd/user") / (BUILD_SLICE + ".d") / "90-workshop-slots.conf"
    override = home / ".config" / relative
    saved = persistent / "queue-slots"
    if not persistent.is_mount():
        raise ValueError("Workshop persistent storage is not mounted")
    if setting == "reset":
        saved.unlink(missing_ok=True)
        override.unlink(missing_ok=True)
    else:
        slots = int(setting)
        if not 1 <= slots <= 128:
            raise ValueError("Invalid slot count")
        override.parent.mkdir(parents=True, exist_ok=True)
        temp = override.with_suffix(".tmp")
        temp.write_text(f"[Slice]\nConcurrencySoftMax={slots}\n")
        # GeeseFS uploads the single object on fsync. Do not rely on an
        # asynchronous cross-object rename to publish a setting.
        with saved.open("w") as stream:
            stream.write(f"{slots}\n")
            stream.flush()
            os.fsync(stream.fileno())
        temp.replace(override)
    (runtime / relative).unlink(missing_ok=True)


def queue(setting):
    ctl = ["systemctl", "--user"]
    root = Path(os.environ["XDG_RUNTIME_DIR"])
    with (root / "workshop-submit.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if setting != "show":
            if MAINTENANCE.exists():
                raise ValueError("Reboot pending")
            configure_queue(setting, root, Path.home(), Path("/workshop/persistent"))
            subprocess.run([*ctl, "daemon-reload"], check=True, timeout=30)
        output = subprocess.check_output(
            [*ctl, "show", BUILD_SLICE, "-p", "ConcurrencySoftMax,NCurrentlyActive"],
            text=True,
        )
        fields = dict(line.split("=", 1) for line in output.splitlines())
        slots = fields["ConcurrencySoftMax"]
        if setting not in ("reset", "show") and slots != setting:
            raise ValueError(f"Requested {setting} slots but systemd reports {slots}")
        services = subprocess.check_output(
            [*ctl, "show", "--all", "-p", "Slice,Job,SubState", "*.service"], text=True
        )
        pending = sum(
            f"Slice={BUILD_SLICE}\n" in block + "\n"
            and "SubState=dead" in block
            and re.search(r"Job=\d", block) is not None
            for block in services.split("\n\n")
        )
        print(
            f"Build queue: {fields['NCurrentlyActive']}/{slots} running, {pending} waiting"
        )


def launch(command, workspace=None, units=()):
    ticket = (
        command.pop(0).split("=", 1)[1]
        if command[0].startswith("--workshop-ticket=")
        else None
    )
    options = command[: command.index("--")]
    index = next(i for i, arg in enumerate(options) if arg.startswith("--unit="))
    name = options[index][7:]
    # Serialize registration only. systemd-run --no-block returns once the
    # manager owns the job, not when a build slot becomes available.
    with (Path(os.environ["XDG_RUNTIME_DIR"]) / "workshop-submit.lock").open(
        "a"
    ) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        loaded = subprocess.check_output(
            [
                "systemctl",
                "--user",
                "show",
                "--all",
                "-p",
                "LoadState",
                "--value",
                "--",
                name,
                "zzws:*:" + name,
            ],
            text=True,
            timeout=15,
        )
        if "loaded" in loaded.splitlines():
            raise ValueError(f"Service already exists: {name}")
        unit = name
        if "--slice=" + BUILD_SLICE in options:
            # systemd breaks equal-weight/nice ties with strcmp(unit id).
            # Colons cannot appear in logical Workshop names. Keep the
            # journal identifier logical so unloaded jobs need no index.
            stamp = (workspace / "manifest.json").stat().st_mtime_ns if workspace else 0
            nonce = ticket or os.urandom(16).hex()
            sequence = f"{time.monotonic_ns():020d}"
            if "/" in nonce:
                nonce, generation, order, original = nonce.split("/")
                if (
                    Path("/etc/workshop-generation").read_text().strip() != generation
                    or str(stamp) != original
                ):
                    raise ValueError(
                        "Worker or workspace changed during restart; resubmit explicitly"
                    )
                sequence = "-" + order
            unit = f"zzws:{sequence}-{stamp}-{nonce}:{name}"
            command[index] = "--unit=" + unit
            command.insert(
                index,
                f"--property=ExecCondition={shutil.which('test')} ! -e {MAINTENANCE}",
            )
        if workspace is not None:
            # Register before launch even if the submitting SSH channel dies.
            save(workspace / "readers.json", [*units, unit])
        rc = subprocess.call(command, stdin=subprocess.DEVNULL, stdout=sys.stderr)
    if rc:
        # systemd-run can reject the executable before a unit even exists.
        subprocess.run(["logger", "-t", "workshop-" + name, "WS-REJECT"], check=False)
        print(f"Workshop: launch failed for {name}", file=sys.stderr)
    return rc


def main():
    os.umask(0o022)
    if sys.argv[1:2] == ["--queue"]:
        return queue(sys.argv[2])
    if sys.argv[1:]:
        if MAINTENANCE.exists():
            return 75
        return launch(sys.argv[1:])
    request = json.loads(sys.stdin.buffer.readline())
    if MAINTENANCE.exists():
        return 75
    root = Path(request["root"])
    state = STATE / hashlib.sha256(os.fsencode(root)).hexdigest()
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        units = readers(state, wait=request["files"] is not None)
        if request["files"] is None:
            if (
                not (state / "manifest.json").exists()
                or (state / "pending.json").exists()
                or not root.is_dir()
            ):
                raise ValueError(f"Workspace unavailable; sync {root} first")
            directory(root, create=False)
            if request.get("require_git") and (
                not owned_checkout(root, state)
                or not (state / "repository/HEAD").is_file()
            ):
                raise ValueError(
                    "Workspace lacks managed Git metadata; run --sync first"
                )
        else:
            modes = request.get("modes", {})
            with ExitStack() as stack:
                directory(root, True, modes.get("", 0o755), stack)
                apply(root, state, request["files"], modes, stack, request.get("git"))
        if request["launch"]:
            return launch(request["launch"], state, units)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Workshop workspace: {error}")
