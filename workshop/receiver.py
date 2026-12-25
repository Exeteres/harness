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
from contextlib import ExitStack
from pathlib import Path

STATE = Path.home() / ".local/state/workshop-sync"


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


def apply(root, state, files, pins, modes, stack):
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
        if sys.stdin.buffer.readline() != b"commit\n":
            raise ValueError("Transfer interrupted before commit")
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
        save(manifest, files)
        save(state / "pins.json", pins)
        pending.unlink()
        print(
            f"Workshop synced {root}: {changed} updated, {removed} removed",
            file=sys.stderr,
        )


def install(repo, rev, digest, mirror, state):
    pack = state / (digest + ".pack")
    with (mirror.parent / (rev + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if mirror.exists():
            return
        with (
            tempfile.TemporaryDirectory(dir=mirror.parent) as tmp,
            pack.open("rb") as data,
        ):
            if hashlib.file_digest(data, "sha256").hexdigest() != digest:
                raise ValueError(f"Corrupt dependency transfer: {repo}@{rev}")
            data.seek(0)
            env = {
                "PATH": os.environ["PATH"],
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_CONFIG_NOSYSTEM": "1",
            }

            def git(*args, **kwargs):
                subprocess.run(
                    ["git", *args],
                    cwd=tmp,
                    env=env,
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    **kwargs,
                )

            git("init", "--bare", "--template=", "-q")
            (Path(tmp) / "shallow").write_text(rev + "\n")
            git("index-pack", "--stdin", stdin=data)
            git("update-ref", "HEAD", rev)
            git("fsck", "--strict", "--no-dangling", rev)
            Path(tmp).rename(mirror)
        print(f"Workshop installed {repo}@{rev}", file=sys.stderr)


def dependencies(specs, reuse, state):
    if not specs:
        return []
    mirrors = []
    missing = []
    for repo, rev, digest in specs:
        if not re.fullmatch("[a-f0-9]{40}", rev) or not re.fullmatch(
            r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repo
        ):
            raise ValueError("Invalid dependency")
        mirror = STATE / "git" / hashlib.sha256(repo.encode()).hexdigest() / rev
        mirror.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        if not mirror.exists():
            if reuse:
                raise ValueError("Missing dependency; use --sync first")
            if not re.fullmatch("[a-f0-9]{64}", digest):
                raise ValueError("Invalid dependency digest")
            missing.append(digest)
        mirrors.append((repo, rev, digest, mirror))
    if not reuse:
        print(json.dumps(missing), flush=True)
        if sys.stdin.buffer.readline() != b"packs\n":
            raise ValueError("Dependency transfer interrupted")
    env = ["CARGO_NET_GIT_FETCH_WITH_CLI=true", "GIT_TERMINAL_PROMPT=0"]
    count = 0
    paths = {}
    for repo, rev, digest, mirror in mirrors:
        if not mirror.exists():
            install(repo, rev, digest, mirror, state)
        else:
            subprocess.run(
                ["git", "--git-dir", mirror, "fsck", "--strict", "--no-dangling", rev],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        paths[repo] = str(mirror)
        if (
            subprocess.check_output(
                ["git", "--git-dir", mirror, "rev-parse", "--verify", "HEAD^{commit}"],
                stderr=subprocess.DEVNULL,
            ).strip()
            != rev.encode()
        ):
            raise ValueError(f"Wrong cached revision for {repo}")
        for prefix in (
            "https://github.com/",
            "git@github.com:",
            "ssh://git@github.com/",
        ):
            for suffix in (".git", ""):
                env.extend(
                    [
                        f"GIT_CONFIG_KEY_{count}=url.{mirror.as_uri()}.insteadOf",
                        f"GIT_CONFIG_VALUE_{count}={prefix}{repo}{suffix}",
                    ]
                )
                count += 1
    for digest in set(missing):
        (state / (digest + ".pack")).unlink(missing_ok=True)
    env.append("WORKSHOP_GIT_MIRRORS=" + json.dumps(paths, separators=(",", ":")))
    env.append(f"GIT_CONFIG_COUNT={count}")
    return ["--setenv=" + entry for entry in env]


def launch(command):
    rc = subprocess.call(command, stdin=subprocess.DEVNULL, stdout=sys.stderr)
    if rc:
        # systemd-run can reject the executable before a unit even exists.
        unit = next(
            arg.removeprefix("--unit=") for arg in command if arg.startswith("--unit=")
        )
        subprocess.run(["logger", "-t", "workshop-" + unit, "WS-REJECT"], check=False)
        print(f"Workshop: launch failed for {unit}", file=sys.stderr)
    return rc


def main():
    os.umask(0o022)
    if sys.argv[1:]:
        return launch(sys.argv[1:])
    request = json.loads(sys.stdin.buffer.readline())
    root = Path(request["root"])
    state = STATE / hashlib.sha256(os.fsencode(root)).hexdigest()
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (state / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError(f"Sync already running for {root}") from None
        specs = request["dependencies"]
        pins = {repo: rev for repo, rev, _ in specs}
        record = state / "pins.json"
        if request["files"] is None:
            if pins != (json.loads(record.read_text()) if record.exists() else {}):
                raise ValueError("Dependency declarations changed; use --sync first")
            if (
                not (state / "manifest.json").exists()
                or (state / "pending.json").exists()
                or not root.is_dir()
            ):
                raise ValueError(f"Workspace unavailable; sync {root} first")
            directory(root, create=False)
            options = dependencies(specs, True, state)
        else:
            modes = request.get("modes", {})
            with ExitStack() as stack:
                directory(root, True, modes.get("", 0o755), stack)
                options = dependencies(specs, False, state)
                apply(root, state, request["files"], pins, modes, stack)
        if request["launch"]:
            request["launch"][2:2] = options
            return launch(request["launch"])
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Workshop workspace: {error}")
