"""Read a worktree's logical index and export only selected reachable objects."""

import os
import subprocess
import sys
from pathlib import Path

from pathspec import GitIgnoreSpec


class Checkout:
    def __init__(self, root):
        self.root = root
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(
            GIT_NO_REPLACE_OBJECTS="1",
            GIT_NO_LAZY_FETCH="1",
            GIT_TERMINAL_PROMPT="0",
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL="/dev/null",
            GIT_ALLOW_PROTOCOL="",
        )
        self.options = {"cwd": root, "env": env, "stderr": subprocess.DEVNULL}
        self.command = [
            "git",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
        ]
        marker = root / ".git"
        paths = self.git(
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
            "--show-toplevel",
        ).splitlines()
        admin, common, top = (Path(os.fsdecode(path)).resolve() for path in paths)
        # A stray .git file must not turn a checkout into an export of another
        # local repository. Require Git's registration back to this worktree.
        if marker.is_symlink() or top != root:
            raise ValueError("Invalid Git checkout root")
        if admin == common:
            if admin != marker:
                raise ValueError("Expected a Git root or registered linked worktree")
        elif (
            admin.parent != common / "worktrees"
            or (
                admin / os.fsdecode((admin / "gitdir").read_bytes().removesuffix(b"\n"))
            ).resolve()
            != marker
        ):
            raise ValueError("Invalid linked worktree registration")
        self.algorithm = self.git("rev-parse", "--show-object-format").decode().strip()
        self.width = {"sha1": 20, "sha256": 32}[self.algorithm]
        self.head = self.revision()
        self.index = self.git("ls-files", "--stage", "-z")
        self.entries = []
        for raw in self.index.split(b"\0")[:-1]:
            info, path = raw.split(b"\t", 1)
            mode, oid, stage = info.decode().split()
            self.entries.append([mode, oid, stage, os.fsdecode(path)])
        self.objects = set()

    def git(self, *args, **kwargs):
        return subprocess.check_output([*self.command, *args], **self.options, **kwargs)

    def revision(self):
        try:
            return self.git("rev-parse", "--verify", "HEAD^{commit}").strip().decode()
        except subprocess.CalledProcessError:
            self.git("symbolic-ref", "HEAD")
            return None

    def snapshot(self, permitted, local):
        # Do not use rev-list --objects' single representative name per blob:
        # the same object can occur under different policies in different trees.
        history = (
            self.git(
                "rev-list", "--no-commit-header", "--format=%H %T", self.head
            ).splitlines()
            if self.head
            else []
        )
        roots = set()
        commits = set()
        for line in history:
            commit, tree = line.decode().split()
            commits.add(commit)
            roots.add(tree)
        self.objects.update(commits)
        shallow = []
        if self.git("rev-parse", "--is-shallow-repository").strip() == b"true":
            path = Path(
                os.fsdecode(
                    self.git(
                        "rev-parse", "--path-format=absolute", "--git-path", "shallow"
                    ).rstrip(b"\n")
                )
            )
            shallow = sorted(commits.intersection(path.read_text().splitlines()))
        seen = set()
        candidates = {}
        filters = {}
        with subprocess.Popen(
            [*self.command, "cat-file", "--batch"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            **self.options,
        ) as batch:

            def read(oid, kind):
                batch.stdin.write(oid.encode() + b"\n")
                batch.stdin.flush()
                header = batch.stdout.readline().split()
                if len(header) != 3 or header[0] != oid.encode() or header[1] != kind:
                    raise ValueError(f"Missing Git object {oid}")
                data = batch.stdout.read(int(header[2]))
                if batch.stdout.read(1) != b"\n":
                    raise ValueError("Incomplete Git object")
                return data

            def blob(path, oid, mode):
                if mode == "160000":
                    return
                candidates.setdefault(path, set()).add(oid)

            def visit(oid, prefix, layers, denied):
                key = (oid, prefix, layers, denied)
                if key in seen:
                    return
                seen.add(key)
                self.objects.add(oid)
                data = read(oid, b"tree")
                pos = 0
                entries = []
                while pos < len(data):
                    end = data.index(b"\0", pos)
                    mode, name = data[pos:end].split(b" ", 1)
                    pos = end + 1 + self.width
                    child = data[end + 1 : pos].hex()
                    entries.append((mode.decode(), os.fsdecode(name), child))
                    if not denied and name == b".gitignore" and mode.startswith(b"100"):
                        if child not in filters:
                            filters[child] = GitIgnoreSpec.from_lines(
                                read(child, b"blob")
                                .decode("utf-8-sig", "surrogateescape")
                                .splitlines()
                            )
                        layers += ((len(prefix), child),)
                for mode, name, child in entries:
                    directory = mode == "40000"
                    path = prefix + name + ("/" if directory else "")
                    skip = (
                        denied
                        or not permitted(name, mode == "120000")
                        or (local is not None and local.match_file(path))
                    )
                    if not skip:
                        for start, rule in layers:
                            match = filters[rule].check_file(path[start:]).include
                            if match is not None:
                                skip = match
                    if directory:
                        visit(child, path, layers, skip)
                    elif not skip:
                        blob(path, child, mode)

            for tree in roots:
                visit(tree, "", (), False)
            for mode, oid, _, path in self.entries:
                parts = path.split("/")
                if all(
                    permitted(
                        part,
                        i == len(parts) - 1 and mode == "120000",
                    )
                    and not (
                        local
                        and local.match_file(
                            "/".join(parts[: i + 1])
                            + ("/" if i < len(parts) - 1 else "")
                        )
                    )
                    for i, part in enumerate(parts)
                ):
                    blob(path, oid, mode)
            batch.stdin.close()
            if batch.wait():
                raise ValueError("Git object traversal failed")
        # Apply today's ignore rules even to paths deleted from the checkout.
        if candidates:
            result = subprocess.run(
                [*self.command, "check-ignore", "--no-index", "--stdin", "-z"],
                input=b"".join(os.fsencode(path) + b"\0" for path in candidates),
                stdout=subprocess.PIPE,
                check=False,
                **self.options,
            )
            if result.returncode not in (0, 1):
                raise ValueError("Cannot evaluate Git exclusions")
            for path in result.stdout.split(b"\0")[:-1]:
                candidates.pop(os.fsdecode(path), None)
        for blobs in candidates.values():
            self.objects.update(blobs)
        excluded = sorted(
            {
                path
                for _, oid, stage, path in self.entries
                if stage == "0" and oid not in candidates.get(path, set())
            }
        )
        if excluded:
            print(
                f"Workshop: withholding {len(excluded)} tracked paths by source policy: "
                + ", ".join(ascii(p) for p in excluded[:10]),
                file=sys.stderr,
            )
        return {
            "head": self.head,
            "format": self.algorithm,
            "shallow": shallow,
            "entries": self.entries,
            "excluded": excluded,
            "objects": sorted(self.objects),
        }

    def send(self, missing, stream):
        # The worker may request a subset, never arbitrary local object names.
        if not isinstance(missing, list) or not set(missing) <= self.objects:
            raise ValueError("Invalid Git object request")
        if self.revision() != self.head or self.index != self.git(
            "ls-files", "--stage", "-z"
        ):
            raise ValueError("Git checkout changed during synchronization; retry")
        stream.write(b"commit\n")
        stream.flush()
        if missing:
            subprocess.run(
                [*self.command, "pack-objects", "--no-reuse-delta", "--stdout"],
                input="".join(oid + "\n" for oid in missing).encode(),
                stdout=stream,
                check=True,
                **self.options,
            )
