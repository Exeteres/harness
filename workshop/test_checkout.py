"""Offline export tests; pass a Workshop executable to exercise the real worker."""

import hashlib
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from checkout import Checkout
from workspace import permitted, rules, sources


def git(root, *args):
    return subprocess.check_output(
        [
            "git",
            "-C",
            root,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            *args,
        ]
    )


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text + "\n")


def commit(root, message):
    git(root, "add", "-A")
    git(root, "commit", "-qm", message)


def check(base, cli):
    repo = base / "primary"
    linked = base / "linked checkout"
    other = base / "other"
    repo.mkdir()
    git(repo, "init", "-q", "--template=")
    source = "modules/secrets/index.ts"
    manifest = "modules/secrets/highstate.toml"
    nested = "nested/secrets/src/secrets/types.ts"
    write(repo / source, "export const example = 1")
    write(repo / manifest, "[module]")
    write(repo / nested, "export type Example = number")
    write(repo / "run", "#!/bin/sh\nexit 0")
    (repo / "run").chmod(0o755)
    write(repo / "history", "old")
    write(repo / "deleted.key", "historical fixture")
    commit(repo, "old")
    forbidden = [git(repo, "rev-parse", "HEAD:deleted.key").decode().strip()]
    (repo / "deleted.key").unlink()
    write(repo / "history", "new")
    write(repo / ".gitignore", "excluded.txt")
    write(repo / "excluded.txt", "excluded synthetic data")
    git(repo, "add", "-f", "excluded.txt")
    write(repo / ".env", "synthetic environment")
    write(repo / "modules/secrets/config.ts", 'const password = "synthetic"')
    commit(repo, "unpublished")
    for path in ("excluded.txt", ".env"):
        forbidden.append(git(repo, "rev-parse", "HEAD:" + path).decode().strip())
    git(repo, "worktree", "add", "--detach", "-q", linked)
    git(repo, "worktree", "add", "--detach", "-q", other)
    write(other / "history", "other branch only")
    commit(other, "independent")
    unrelated = git(other, "rev-parse", "HEAD").decode().strip()
    git(repo, "config", "workshop.fixture", "local-only")
    write(repo / ".git/hooks/private-fixture", "local hook")
    for root in (repo, linked):
        write(root / source, f"// staged {root.name}")
        git(root, "add", source)
        write(root / source, f"// unstaged {root.name}")
        write(root / "untracked", "development")
        write(root / "modules/secrets/untracked.dat", "ordinary development input")
    # Never depend on the caller's personal ignore configuration for offline checks.
    with patch.object(Path, "home", return_value=base):
        ignore = base / ".config/workshop/ignore"
        write(ignore, "history\nmodules/secrets/config.ts")
        checkout = Checkout(linked)
        selection = sources(linked)
        data = checkout.snapshot(permitted, rules(ignore))
        assert {
            nested,
            source,
            manifest,
            "untracked",
            "modules/secrets/untracked.dat",
        } <= selection.keys()
        assert (
            not {
                "history",
                "modules/secrets/config.ts",
                ".env",
                "excluded.txt",
                ".git",
            }
            & selection.keys()
        )
        assert (
            not {
                *forbidden,
                unrelated,
                git(repo, "rev-parse", "HEAD:modules/secrets/config.ts")
                .decode()
                .strip(),
                git(repo, "rev-parse", "HEAD~1:history").decode().strip(),
            }
            & checkout.objects
        )
        assert data["head"] == git(repo, "rev-parse", "HEAD").decode().strip()
    if not cli:
        return

    def verify(root, name, mode="--sync"):
        checks = [
            "set -eo pipefail",
            "test -x run",
            "test -f modules/secrets/highstate.toml",
            "test -f nested/secrets/src/secrets/types.ts",
            "test -f untracked || test -f after",
            "test ! -e .env",
            "test ! -e excluded.txt",
            "test -f modules/secrets/config.ts",
            'test ! -e "$(git rev-parse --git-path hooks/private-fixture)"',
            "if git config --get workshop.fixture; then exit 1; fi",
            "git cat-file -e HEAD~1^{commit}",
            "git ls-files --error-unmatch modules/secrets/index.ts modules/secrets/highstate.toml >/dev/null",
        ]
        for oid in [*forbidden, *([unrelated] if root != other else [])]:
            checks.append(f"if git cat-file -e {oid} 2>/dev/null; then exit 1; fi")
        for args in (
            "rev-parse HEAD HEAD~1 HEAD^{tree}",
            "ls-files --stage -z",
            "status --porcelain=v1 -z --untracked-files=all",
            "diff --binary",
            "diff --cached --binary",
            "show HEAD~1:history",
            "hash-object modules/secrets/index.ts modules/secrets/highstate.toml run",
        ):
            expected = git(root, *args.split())
            digest = hashlib.sha256(expected).hexdigest()
            checks.append(
                f'git {args} | sha256sum | grep -q "^{digest} " || {{ echo "Mismatch: {args}"; exit 1; }}'
            )
        checks.append("git rev-parse --verify HEAD")
        subprocess.run(
            [
                cli,
                "run",
                mode,
                root,
                base.name + "-" + name,
                "bash",
                "-c",
                "\n".join(checks),
            ],
            check=True,
            timeout=180,
        )

    write(other / "after", "worktree")
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(verify, [repo, linked, other], ["primary", "linked", "other"]))
    verify(repo, "reuse", "--workspace")

    # A same-path edit and a new commit should reuse the preceding history pack.
    def packs(root):
        return set(
            subprocess.check_output(
                [
                    cli,
                    "bash",
                    "-ec",
                    'cd "$1"; gitdir=$(git rev-parse --absolute-git-dir); stat -c %i "$gitdir"/objects/pack/*.pack',
                    "bash",
                    root,
                ]
            ).splitlines()
        )

    before = packs(linked)
    write(linked / "after", "local commit")
    git(linked, "add", "after")
    git(linked, "commit", "-qm", "next")
    write(linked / source, "// more edits")
    verify(linked, "incremental")
    assert before and before < packs(linked)
    verify(repo, "unchanged", "--workspace")


if __name__ == "__main__":
    cli = sys.argv[1] if len(sys.argv) > 1 else None
    with tempfile.TemporaryDirectory(prefix="ws-git-test-") as tmp:
        try:
            check(Path(tmp).resolve(), cli)
        finally:
            if cli:
                subprocess.run(
                    [cli, "rm", "-rf", "--", os.path.realpath(tmp)], check=True
                )
