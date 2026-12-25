"""Worker side of a single Workshop sync. Uses only Python's standard library."""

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
from pathlib import Path

STATE = Path.home() / ".local/state/workshop-sync"


def directory(root, create):
    # OS Login owns /home/<login>; SSH commands run as workshop. Grant traversal
    # only, never ownership or listing of the login home or its existing files.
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
        if create and not current.exists():
            try:
                current.mkdir()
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
                    parent.mkdir(mode=0o755)
                    result = subprocess.run(
                        ["sudo", "-n", "mv", "-Tn", "--", parent, current], check=False
                    )
                    if result.returncode or current.is_symlink():
                        raise PermissionError(current) from None
        if not current.is_dir():
            raise NotADirectoryError(current)
        if (
            not os.access(current, os.X_OK)
            and current.parts[1] == "home"
            and len(current.parts) == 3
        ):
            subprocess.run(
                ["sudo", "-n", "setfacl", "-m", "u:workshop:--x", "--", current],
                check=True,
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


def apply(root, state, files, pins):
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
                dest.mkdir(exist_ok=True)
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


def main():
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
            directory(root, create=True)
            options = dependencies(specs, False, state)
            apply(root, state, request["files"], pins)
        if request["launch"]:
            request["launch"][2:2] = options
            return subprocess.call(
                request["launch"], stdin=subprocess.DEVNULL, stdout=sys.stderr
            )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Workshop workspace: {error}")
