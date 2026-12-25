"""Local selection and orchestration for Workshop source synchronization."""

import hashlib
import json
import os
import shlex
import stat
import subprocess
import sys
from pathlib import Path

from dependencies import prepare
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
credentials credentials.json credentials.toml secrets .secrets id_rsa id_ed25519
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
    ".secrets.json",
    ".secrets.yaml",
    ".secrets.yml",
)


def excluded(name):
    if name in {".env.example", ".env.sample", ".env.template"}:
        return False
    return (
        name in EXCLUDE
        or name.endswith(PRIVATE)
        or ".tfstate" in name
        or name.startswith((".env.", "secrets."))
    )


def rules(path):
    if not path.is_file():
        return None
    with path.open(encoding="utf-8-sig", errors="surrogateescape") as stream:
        return GitIgnoreSpec.from_lines(stream)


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
                if excluded(name):
                    continue
                path = prefix + name
                is_dir = entry.is_dir(follow_symlinks=False)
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
                    if not (name == "result" or name.startswith("result-")):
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
    specs, artifacts = prepare(root, reuse)
    files = None if reuse else sources(root)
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
                "dependencies": specs,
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
            if artifacts:
                # Only send pre-authorized packs, never resolve a worker request
                # into a local file path, repository, credential or Git command.
                line = proc.stdout.readline()
                if not line:
                    return proc.wait() or 1
                missing = json.loads(line)
                if not isinstance(missing, list) or not all(
                    isinstance(item, str) and item in artifacts for item in missing
                ):
                    raise ValueError("Invalid dependency request")
                workspace_id = hashlib.sha256(os.fsencode(root)).hexdigest()
                for digest in set(missing):
                    subprocess.run(
                        [
                            *rsync,
                            "--checksum",
                            str(artifacts[digest]),
                            f"workshop:.local/state/workshop-sync/{workspace_id}/{digest}.pack",
                        ],
                        check=True,
                    )
                proc.stdin.write(b"packs\n")
                proc.stdin.flush()
            if not reuse:
                stage = proc.stdout.readline().decode().strip()
                if not stage:
                    return proc.wait() or 1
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
                proc.stdin.write(b"commit\n")
                proc.stdin.flush()
            return proc.wait()
        finally:
            proc.stdin.close()
