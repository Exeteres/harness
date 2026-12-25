"""Local-only authorization and acquisition of pinned GitHub source snapshots."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import subprocess
import tempfile
import tomllib
from pathlib import Path


def pin(repo, rev):
    if (
        not isinstance(repo, str)
        or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}", repo
        )
        or repo.split("/")[1] in {".", ".."}
        or repo.endswith(".git")
    ):
        raise ValueError("Expected GitHub OWNER/REPO without a URL or .git suffix")
    if rev != "*" and (
        not isinstance(rev, str) or not re.fullmatch("[a-f0-9]{40}", rev)
    ):
        raise ValueError("Expected an exact 40-character lowercase Git commit")
    return repo, rev


def config_dir(root):
    base = Path.home() / ".config/workshop/checkouts"
    return base / hashlib.sha256(os.fsencode(root)).hexdigest()


def pins(root):
    path = config_dir(root) / "pins.json"
    if not path.exists():
        return {}
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError(f"Invalid pin mapping in {path}")  # noqa: TRY004
    return dict(pin(repo, rev) for repo, rev in data.items())


def configure(args):
    parser = argparse.ArgumentParser(prog="workshop deps")
    parser.add_argument("action", choices=["allow", "revoke"])
    parser.add_argument("repository")
    parser.add_argument(
        "revision",
        nargs="?",
        help="Exact commit; omit to follow any revision pinned in Cargo.lock",
    )
    opts = parser.parse_args(args)
    try:
        repo, rev = pin(
            opts.repository, "*" if opts.revision is None else opts.revision
        )
    except ValueError as error:
        parser.error(str(error))
    root = Path.cwd().resolve()
    path = config_dir(root) / "pins.json"
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = pins(root)
        if opts.action == "allow":
            data[repo] = rev
        elif repo in data and (opts.revision is None or data[repo] == rev):
            del data[repo]
        else:
            parser.error("No matching active pin for this checkout")
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(data))
        temp.replace(path)
    print(f"{root}: {opts.action} {repo}@{rev}")
    return 0


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def acquire(repo, rev):
    base = Path.home() / ".cache/workshop/github" / repo
    base.mkdir(parents=True, mode=0o700, exist_ok=True)
    target = base / rev
    with (base / (rev + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not target.exists():
            with tempfile.TemporaryDirectory(dir=base) as tmp:
                path = Path(tmp)
                env = {
                    k: v
                    for k, v in os.environ.items()
                    if not k.startswith(("GIT_", "GH_DEBUG"))
                }
                env.update(
                    GIT_CONFIG_NOSYSTEM="1",
                    GIT_CONFIG_GLOBAL="/dev/null",
                    GIT_TERMINAL_PROMPT="0",
                    GH_PROMPT_DISABLED="1",
                )

                def git(*args, **kwargs):
                    return subprocess.run(
                        ["git", *args],
                        env=env,
                        cwd=path,
                        stderr=subprocess.DEVNULL,
                        check=True,
                        timeout=300,
                        **kwargs,
                    )

                try:
                    git("init", "--bare", "--template=", "-q")
                    git(
                        "-c",
                        "credential.helper=workshop",
                        "-c",
                        "http.followRedirects=false",
                        "-c",
                        "fetch.fsckObjects=true",
                        "fetch",
                        "--no-tags",
                        "--no-write-fetch-head",
                        "--depth=1",
                        f"https://github.com/{repo}.git",
                        rev,
                    )
                    if (
                        git(
                            "cat-file", "-t", rev, stdout=subprocess.PIPE
                        ).stdout.strip()
                        != b"commit"
                    ):
                        raise ValueError("Dependency revision is not a commit")
                    # Explicitly enumerate only the commit and its tree, never history,
                    # refs, configuration, local Git metadata or helper state.
                    objects = git(
                        "rev-list",
                        "--objects",
                        "--no-object-names",
                        rev + "^!",
                        stdout=subprocess.PIPE,
                    ).stdout
                    artifact = path / "export"
                    artifact.mkdir(mode=0o700)
                    with (artifact / "source.pack").open("wb") as stream:
                        git("pack-objects", "--stdout", input=objects, stdout=stream)
                    (artifact / "digest").write_text(sha(artifact / "source.pack"))
                    artifact.rename(target)
                except (subprocess.SubprocessError, OSError):
                    raise ValueError(
                        f"Cannot acquire {repo}@{rev}; check local gh auth, repository permission, revision and connectivity"
                    ) from None
        pack = target / "source.pack"
        digest = (target / "digest").read_text()
        if not re.fullmatch("[0-9a-f]{64}", digest) or sha(pack) != digest:
            raise ValueError(f"Invalid local dependency cache for {repo}@{rev}")
        return digest, pack


def locked_revisions(root, approved):
    """Only a local approval selects a repository. The lock supplies a commit."""
    path = root / "Cargo.lock"
    if path.is_symlink():
        raise ValueError("Refusing to resolve approvals through a Cargo.lock symlink")
    if not path.exists():
        return {}
    if not path.is_file():
        raise ValueError("Expected a regular Cargo.lock")
    with path.open("rb") as stream:
        packages = tomllib.load(stream).get("package", [])
    if not isinstance(packages, list):
        raise ValueError("Invalid Cargo.lock package list")  # noqa: TRY004
    result = {}
    for package in packages:
        source = package.get("source") if isinstance(package, dict) else None
        if not isinstance(source, str):
            continue
        match = re.fullmatch(
            r"git\+(?:https://github\.com/|ssh://git@github\.com/)([^/?#]+/[^/?#]+)(?:\?[^#]*)?(?:#(.*))?",
            source,
        )
        if not match:
            continue
        repo = match[1].removesuffix(".git")
        if repo not in approved:
            continue
        rev = match[2]
        if not rev or not re.fullmatch("[a-f0-9]{40}", rev):
            raise ValueError(f"Expected a full locked commit for {repo} in Cargo.lock")
        if repo in result and result[repo] != rev:
            raise ValueError(
                f"Multiple locked commits for {repo}; Workshop supports one per checkout"
            )
        result[repo] = rev
    return result


def prepare(root, reuse):
    specs, artifacts = [], {}
    policy = pins(root)
    follow = {repo for repo, rev in policy.items() if rev == "*"}
    locked = locked_revisions(root, follow) if follow else {}
    for repo, rev in policy.items():
        if rev == "*":
            if repo not in locked:
                continue
            rev = locked[repo]
        digest = None
        if not reuse:
            digest, pack = acquire(repo, rev)
            artifacts[digest] = pack
        specs.append([repo, rev, digest])
    return specs, artifacts
