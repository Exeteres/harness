"""Offline receiver checks with fresh worker homes and a real Git pack."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from contextlib import chdir
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from dependencies import configure, prepare


def check(base):
    source = base / "source"
    source.mkdir()
    git = [
        "git",
        "-C",
        source,
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=Workshop",
        "-c",
        "commit.gpgsign=false",
    ]
    subprocess.run([*git, "init", "--template=", "-q"], check=True)
    for text in ("old", "new"):
        (source / "value").write_text(text)
        subprocess.run([*git, "add", "value"], check=True)
        subprocess.run([*git, "commit", "-qm", text], check=True)
    rev = subprocess.check_output([*git, "rev-parse", "HEAD"]).decode().strip()
    objects = subprocess.check_output(
        [*git, "rev-list", "--objects", "--no-object-names", rev + "^!"]
    )
    pack = subprocess.check_output([*git, "pack-objects", "--stdout"], input=objects)
    digest = hashlib.sha256(pack).hexdigest()
    root = base / "checkout"
    root.mkdir()
    repo = "Example/library"
    with patch.object(Path, "home", return_value=base / "local"), chdir(root):
        configure(["allow", repo, rev])
        assert prepare(root, True) == ([[repo, rev, None]], {})
        assert prepare(source, True) == ([], {})
        other = subprocess.check_output([*git, "rev-parse", "HEAD^"]).decode().strip()
        configure(["allow", repo, other])
        assert prepare(root, True) == ([[repo, other, None]], {})
        configure(["revoke", repo, other])
        assert prepare(root, True) == ([], {})
        assert not list(root.iterdir())
        configure(["allow", repo])
        assert prepare(root, True) == ([], {})
        lock = root / "Cargo.lock"

        def entry(name, commit):
            return f'[[package]]\nsource = "git+https://github.com/{name}.git?branch=main#{commit}"\n'

        lock.write_text(entry(repo, rev) * 2 + entry(repo + "-other", other))
        with patch("dependencies.acquire", return_value=(digest, source)) as acquire:
            assert prepare(root, False)[0] == [[repo, rev, digest]]
            acquire.assert_called_once_with(repo, rev)
        lock.write_text(
            f'[[package]]\nsource = "git+ssh://git@github.com/{repo}#{other}"\n'
        )
        assert prepare(root, True) == ([[repo, other, None]], {})
        check_error = TestCase().assertRaisesRegex
        for invalid, message in [
            (entry(repo, "main"), "full locked commit"),
            (entry(repo, rev) + entry(repo, other), "Multiple locked commits"),
        ]:
            lock.write_text(invalid)
            with check_error(ValueError, message):
                prepare(root, False)
        lock.write_text(entry(repo, other))
        configure(["allow", repo, rev])
        assert prepare(root, True) == ([[repo, rev, None]], {})
        configure(["allow", repo])
        configure(["revoke", repo])
        assert prepare(root, True) == ([], {})
        lock.unlink()

    def receive(home, payload, expected):
        request = {
            "root": str(root),
            "dependencies": [[repo, rev, digest]],
            "files": {},
            "launch": None,
        }
        with subprocess.Popen(
            [sys.executable, Path(__file__).with_name("receiver.py")],
            env={**os.environ, "HOME": str(home)},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        ) as proc:
            proc.stdin.write(json.dumps(request).encode() + b"\n")
            proc.stdin.flush()
            assert json.loads(proc.stdout.readline()) == expected
            if payload is not None:
                if expected:
                    state = (
                        home
                        / ".local/state/workshop-sync"
                        / hashlib.sha256(os.fsencode(root)).hexdigest()
                    )
                    (state / (digest + ".pack")).write_bytes(payload)
                proc.stdin.write(b"packs\ncommit\n")
            proc.stdin.close()
            return proc.wait(timeout=10)

    for home in (base / "first", base / "replacement"):
        assert receive(home, None, [digest]) != 0
        assert receive(home, pack[:-1], [digest]) != 0
        assert receive(home, pack, [digest]) == 0
        assert receive(home, b" ", []) == 0
        mirror = next((home / ".local/state/workshop-sync/git").glob("*/" + rev))
        assert (
            subprocess.check_output(["git", "--git-dir", mirror, "show", "HEAD:value"])
            == b"new"
        )
        assert (
            subprocess.check_output(
                ["git", "--git-dir", mirror, "rev-list", "--all"]
            ).strip()
            == rev.encode()
        )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
    print("Dependency checks passed")
