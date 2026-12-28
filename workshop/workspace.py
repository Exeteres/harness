"""Local selection and orchestration for Workshop source synchronization."""

import hashlib
import json
import os
import shlex
import stat
import subprocess
import sys
from pathlib import Path

from checkout import Checkout
from pathspec import GitIgnoreSpec

# These exclusions cannot be undone by a project negation. Never follow links.
EXCLUDE = frozenset(
    """
.git .hg .svn .jj .bzr .direnv .devenv .venv venv .tox .nox .envrc.local
.workshopignore .workshop-deps.json
node_modules .pnpm-store .yarn-cache .gradle .dart_tool .next .nuxt .turbo
target build dist out coverage __pycache__ .cache .pytest_cache .ruff_cache
.mypy_cache .parcel-cache .vite .terraform .local .ssh .aws .gnupg .kube
.docker .azure .gcloud .config-local .netrc .npmrc .pypirc .git-credentials .gitconfig
.password-store .terraform.d .vault-token .yarnrc.yml .sops .opencode-auth.json
credentials credentials.json credentials.toml id_rsa id_ed25519
id_ecdsa id_dsa .env .envrc .env.local .DS_Store devenv.local.nix devenv.local.yaml
""".split()  # noqa: SIM905
)
PRIVATE = (
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".private.nix",
    ".pyc",
    ".pyo",
    ".env",
    ".env.local",
    ".kdbx",
    ".agekey",
)


def excluded(name):
    if name in {".env.example", ".env.sample", ".env.template"}:
        return False
    return (
        name in EXCLUDE
        or name.endswith(PRIVATE)
        or ".tfstate" in name
        or name.startswith(".env.")
    )


def rules(path):
    if not path.is_file():
        return None
    with path.open(encoding="utf-8-sig", errors="surrogateescape") as stream:
        return GitIgnoreSpec.from_lines(stream)


def permitted(name, link=False):
    if link and (name == "result" or name.startswith("result-")):
        return False
    return not excluded(name)


def sources(root):
    """Local exclusions are independent of the checkout's nested Git rules."""
    local = rules(Path.home() / ".config/workshop/ignore")

    def walk(directory, prefix, inherited):
        layers = list(inherited)
        path = directory / ".gitignore"
        spec = None if path.is_symlink() else rules(path)
        if spec:
            layers.append((len(prefix), spec))
        with os.scandir(directory) as entries:
            for entry in entries:
                name = entry.name
                path = prefix + name
                is_dir = entry.is_dir(follow_symlinks=False)
                if not permitted(name, entry.is_symlink()):
                    continue
                candidate = path + "/" if is_dir else path
                ignored = False
                for start, spec in layers:
                    match = spec.check_file(candidate[start:]).include
                    if match is not None:
                        ignored = match
                if ignored or (local and local.match_file(candidate)):
                    continue
                if is_dir:
                    yield path, "d"
                    yield from walk(Path(entry.path), candidate, layers)
                elif entry.is_symlink():
                    yield path, "l"
                elif stat.S_ISREG(entry.stat(follow_symlinks=False).st_mode):
                    yield path, "f"

    return dict(sorted(walk(root, "", [])))


def synchronize(ssh, root, launch=None, reuse=False):
    try:
        return exchange(ssh, root, launch, reuse)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Workshop sync: {error}", file=sys.stderr)
        return 1


def rsync_command(ssh):
    return ["rsync", "-s", "-e", shlex.join(ssh), "--rsync-path=umask 022 && rsync"]


def install_helper(ssh, filename):
    helper = Path(__file__).with_name(filename)
    digest = hashlib.sha256(helper.read_bytes()).hexdigest()
    remote = f".local/state/workshop-sync/{helper.stem}-{digest}.py"
    # Pin all channels to the same verified master. A disconnect must not send
    # half of a transaction to another worker or replay a launch.
    rsync = rsync_command(ssh)
    subprocess.run(
        [*rsync, "--mkpath", "--checksum", str(helper), "workshop:" + remote],
        check=True,
    )
    return remote


def exchange(ssh, root, launch, reuse):
    checkout = None if reuse or not os.path.lexists(root / ".git") else Checkout(root)
    files = None if reuse else sources(root)
    metadata = (
        checkout.snapshot(
            permitted,
            rules(Path.home() / ".config/workshop/ignore"),
        )
        if checkout
        else None
    )
    remote = install_helper(ssh, "receiver.py")
    rsync = rsync_command(ssh)
    with subprocess.Popen(
        [*ssh, "workshop", shlex.join(["python3", "-I", remote])],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as proc:
        try:
            request = {
                "root": str(root),
                "files": files,
                "launch": launch,
                "git": metadata,
                "require_git": reuse and os.path.lexists(root / ".git"),
                "modes": {}
                if reuse
                else {
                    name: (root / name).stat().st_mode & 0o755
                    for name, kind in {"": "d", **files}.items()
                    if kind == "d"
                },
            }
            proc.stdin.write(
                json.dumps(request, separators=(",", ":")).encode() + b"\n"
            )
            proc.stdin.flush()
            if not reuse:
                stage = proc.stdout.readline().decode().strip()
                if not stage:
                    return proc.wait() or 1
                if checkout:
                    line = proc.stdout.readline()
                    if not line:
                        return proc.wait() or 1
                    missing = json.loads(line)
                names = b"".join(os.fsencode(name) + b"\0" for name in files)
                subprocess.run(
                    [
                        *rsync,
                        "-dlptc",
                        "--chmod=Fgo-w,Fu-s,Fg-s,Du+rwx,Dgo-w",
                        "--from0",
                        "--files-from=-",
                        "--no-recursive",
                        "--compare-dest=" + str(root),
                        "--",
                        str(root) + "/",
                        "workshop:" + stage + "/",
                    ],
                    input=names,
                    check=True,
                )
                if checkout:
                    checkout.send(missing, proc.stdin)
                else:
                    proc.stdin.write(b"commit\n")
                proc.stdin.close()
            return proc.wait()
        finally:
            proc.stdin.close()
