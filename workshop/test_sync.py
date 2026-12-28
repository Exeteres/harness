"""Opt-in end-to-end checks: python3 test_sync.py [path-to-workshop]."""

import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

CLI = sys.argv[1] if len(sys.argv) > 1 else "workshop"


def call(*args, success=True):
    result = subprocess.run(
        [CLI, *args], stdout=subprocess.PIPE, check=False, timeout=360
    )
    assert (result.returncode == 0) == success, (args, result.returncode)
    return result.stdout.strip()


def write(path, data="local"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data)


def check(base):
    repo = base / "checkout one"
    linked = base / "linked"
    plain = base / "plain"
    repo.mkdir()
    git = [
        "git",
        "-C",
        repo,
        "-c",
        "user.name=Workshop",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
    ]
    subprocess.run([*git, "init", "-q"], check=True)
    write(repo / "src/original")
    subprocess.run([*git, "add", "src/original"], check=True)
    subprocess.run([*git, "commit", "-qm", "fixture"], check=True)
    subprocess.run([*git, "worktree", "add", "-q", "--detach", linked], check=True)
    write(linked / "src/original", "linked")
    write(plain / "src/original", "plain")
    write(repo / ".gitignore", "*.tmp\n")
    write(repo / "src/.gitignore", "!keep.tmp\n*.ignored\n")
    write(repo / ".workshopignore", "extra-ok\n")
    write(repo / ".workshop-deps.json", "invalid")
    for path in (
        "target/junk",
        ".devenv/junk",
        "node_modules/a",
        ".env",
        ".ssh/config",
        "src/drop.tmp",
        "src/drop.ignored",
    ):
        write(repo / path)
    for path in (
        "extra-ok",
        "src/keep.tmp",
        ".hidden",
        "obsolete",
        "old name",
        "next-ignored",
        "src/file\nname",
    ):
        write(repo / path)
    (repo / "src/empty").mkdir()
    (repo / "link").symlink_to("src/original")
    (repo / "src/original").chmod(0o770)
    (repo / "src").chmod(0o700)
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        list(pool.map(lambda p: call("sync", p), [repo, linked, plain]))
    for directory, expected in (
        (linked, b"linked"),
        (plain, b"plain"),
        (repo, b"local"),
    ):
        assert call("cat", directory / "src/original") == expected
        if directory == plain:
            call("test", "!", "-e", directory / ".git")
        else:
            assert (
                call("git", "-C", directory, "rev-parse", "HEAD")
                == subprocess.check_output([*git, "rev-parse", "HEAD"]).strip()
            )
    paths = call("find", repo, "-printf", "%P\\0").split(b"\0")
    assert set(paths) == {
        b"",
        b".git",
        b".hidden",
        b".gitignore",
        b"extra-ok",
        b"link",
        b"src",
        b"src/.gitignore",
        b"src/original",
        b"src/empty",
        b"src/keep.tmp",
        b"src/file\nname",
        b"obsolete",
        b"old name",
        b"next-ignored",
    }, paths
    call("test", "-x", repo / "src/original")
    assert (
        call("stat", "-c", "%a", base, repo, repo / "src", repo / "src/original")
        == b"755\n755\n700\n750"
    )
    call("chmod", "g+w", base, repo, repo / "src")
    call("sync", repo)
    assert call("stat", "-c", "%a", base, repo, repo / "src") == b"755\n755\n700"
    call("mkdir", "-m", "0775", base / "foreign")
    (base / "foreign").mkdir()
    call("sync", base / "foreign", success=False)
    assert call("stat", "-c", "%a", base / "foreign") == b"775"
    assert call("readlink", repo / "link") == b"src/original"
    call("mkdir", "-p", repo / "target", repo / ".devenv")
    call("mkdir", repo / "shared")
    write(repo / "shared/source")
    call("touch", repo / "target/cache", repo / ".devenv/cache", repo / "src/generated")
    old = (repo / "src/original").stat()
    write(repo / "src/original", "other")
    os.utime(repo / "src/original", ns=(old.st_atime_ns, old.st_mtime_ns))
    write(repo / "src/new")
    (repo / "old name").rename(repo / "renamed")
    (repo / "obsolete").unlink()
    write(repo / ".gitignore", "*.tmp\nnext-ignored\n")
    job = base.name
    assert call("run", "--sync", repo, job, "pwd") == os.fsencode(repo)
    assert call("cat", repo / "link") == b"other"
    for path in ("obsolete", "old name", "next-ignored"):
        call("test", "!", "-e", repo / path)
    for path in (
        "renamed",
        "src/new",
        "src/generated",
        "target/cache",
        ".devenv/cache",
    ):
        call("test", "-e", repo / path)
    write(repo / "src/original", "later")
    (repo / "shared/source").unlink()
    (repo / "shared").rmdir()
    assert (
        call("run", "--workspace", repo, job + "-reuse", "cat", "src/original")
        == b"other"
    )
    # Hold the real receiver between staging and commit, then drop its input.
    helper = base / "receiver.py"
    call("rsync-up", Path(__file__).with_name("receiver.py").resolve(), helper)
    with subprocess.Popen(
        [CLI, "python3", helper], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as held:
        held.stdin.write(
            json.dumps(
                {
                    "root": str(repo),
                    "files": {"partial": "f"},
                    "launch": None,
                }
            ).encode()
            + b"\n"
        )
        held.stdin.flush()
        stage = held.stdout.readline().decode().strip()
        assert stage
        call("rsync-up", repo / "src/original", stage + "/partial")
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            queued = [
                pool.submit(
                    call,
                    "run",
                    "--workspace",
                    repo,
                    f"{job}-queued{i}",
                    "cat",
                    "src/original",
                )
                for i in range(3)
            ]
            try:
                call("sync", plain)
                assert not any(task.done() for task in queued)
            finally:
                held.stdin.close()
            assert held.wait(timeout=20) != 0
            assert [task.result() for task in queued] == [b"other"] * 3
    assert call("cat", repo / "link") == b"other"
    # A running command keeps its source even if the submitting waiter dies.
    call("mkfifo", repo / "release")
    with subprocess.Popen(
        [
            CLI,
            "run",
            "--workspace",
            repo,
            job + "-reader",
            "bash",
            "-ec",
            "echo started; read -r line < release; cat src/original",
        ],
        stdout=subprocess.PIPE,
    ) as reader:
        assert reader.stdout.readline().strip() == b"started"
        reader.terminate()
        reader.wait(timeout=10)
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        sync = pool.submit(call, "sync", repo)
        try:
            call("sync", linked)
            assert not sync.done()
        finally:
            call("bash", "-c", 'echo release > "$1"', "bash", repo / "release")
        sync.result()
    assert call("wait", job + "-reader").splitlines()[-1] == b"other"
    assert call("cat", repo / "link") == b"later"
    call("test", "-d", repo / "shared")
    call("test", "!", "-e", repo / "shared/source")
    call("test", "!", "-e", repo / "partial")
    call("test", "!", "-e", repo / "should-not-run")
    write(repo / "src/generated")
    call(
        "run",
        "--sync",
        repo,
        job + "-collision",
        "touch",
        "should-not-run",
        success=False,
    )
    call("test", "!", "-e", repo / "should-not-run")
    print("Workshop workspace checks passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="ws-sync-") as directory:
        try:
            check(Path(directory))
        finally:
            call("rm", "-rf", "--", directory)
