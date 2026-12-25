"""One verified OpenSSH master per account. No local or remote task registry."""

import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)
from dependencies import configure
from workspace import excluded, install_helper, synchronize


def load_config():
    path = Path(
        os.environ.get("WORKSHOP_CONFIG", Path.home() / ".config/workshop/config.json")
    )
    try:
        config = json.loads(path.read_bytes())
    except (OSError, ValueError):
        sys.exit(f"Workshop: cannot read JSON configuration at {path}")
    required = {"login", "functionId", "organizationId"}
    if (
        not isinstance(config, dict)
        or not required <= config.keys()
        or not all(
            isinstance(config[k], str) and config[k].strip()
            for k in required | ({"ycProfile"} & config.keys())
        )
    ):
        sys.exit(
            "Workshop: expected login, functionId, organizationId and optional ycProfile strings"
        )
    return config


def yc(config):
    return ["yc", "--profile", config["ycProfile"]] if "ycProfile" in config else ["yc"]


def ensure(config):
    deadline = time.monotonic() + 300
    phase = None
    while time.monotonic() < deadline:
        try:
            call = subprocess.run(
                [
                    *yc(config),
                    "serverless",
                    "function",
                    "invoke",
                    "--id",
                    config["functionId"],
                    "--data-stdin",
                ],
                input=b'{"httpMethod":"POST","path":"/ensure"}',
                check=False,
                capture_output=True,
                timeout=35,
            )
            if call.returncode:
                if re.search(rb"PermissionDenied|Unauthenticated", call.stderr):
                    sys.exit(
                        "Workshop: check YC login and function invocation permission"
                    )
                result = {"phase": "controller unavailable"}
            else:
                envelope = json.loads(call.stdout)
                result = json.loads(envelope["body"])
                if envelope["statusCode"] == 200 and result.get("state") == "ready":
                    return result
                if envelope["statusCode"] in (403, 404):
                    sys.exit("Workshop: /ensure denied or unavailable")
        except subprocess.TimeoutExpired:
            result = {"phase": "controller timeout"}
        current = result.get("phase", result.get("code"))
        if current != phase:
            print("Workshop:", current, file=sys.stderr)
            phase = current
        time.sleep(min(10, max(1, result.get("retryAfter", 2))))
    sys.exit("Workshop did not become ready in five minutes")


def memory_file(value):
    fd = os.memfd_create("workshop")
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "wb", closefd=False) as stream:
        stream.write(value)
    return f"/proc/{os.getpid()}/fd/{fd}"


def start(config, target, ssh, forward=None):
    host = str(ipaddress.IPv4Address(target["address"]))
    keytype, blob = target["hostKey"].split()[:2]
    if keytype != "ssh-ed25519" or not re.fullmatch("[A-Za-z0-9+/]+=*", blob):
        sys.exit("Invalid Workshop host key")
    key = rsa.generate_private_key(65537, 2048)
    public = (
        key.public_key().public_bytes(Encoding.OpenSSH, PublicFormat.OpenSSH).decode()
    )
    token = (
        subprocess.check_output([*yc(config), "iam", "create-token"], timeout=30)
        .decode()
        .strip()
    )
    request = urllib.request.Request(
        "https://organization-manager.api.cloud.yandex.net/organization-manager/v1/sshCertificates:generate",
        data=json.dumps(
            {
                "publicKey": public + " workshop",
                "organizationId": config["organizationId"],
                "osLogin": config["login"],
            }
        ).encode(),
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        certificate = json.load(response)["signedCertificate"]
    identity = memory_file(
        key.private_bytes(Encoding.PEM, PrivateFormat.OpenSSH, NoEncryption())
    )
    cert = memory_file((certificate + "\n").encode())
    known = memory_file(f"{host} {keytype} {blob}\n".encode())
    options = (
        ["-N", "-o", "ExitOnForwardFailure=yes", "-L", "127.0.0.1:" + forward]
        if forward
        else ["-MNf", "-o", "ControlPersist=120"]
    )
    try:
        return subprocess.run(
            [
                *ssh,
                *options,
                "-o",
                "ServerAliveInterval=10",
                "-o",
                "ServerAliveCountMax=2",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "BatchMode=yes",
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "IdentityAgent=none",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "GlobalKnownHostsFile=/dev/null",
                "-o",
                "UpdateHostKeys=no",
                "-o",
                "UserKnownHostsFile=" + known,
                "-o",
                "CertificateFile=" + cert,
                "-i",
                identity,
                host,
            ],
            check=not forward,
            timeout=None if forward else 30,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
        ).returncode
    finally:
        for path in (identity, cert, known):
            os.close(int(path.rsplit("/", 1)[1]))


def connect(config):
    name = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()[:16]
    root = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / (
        "workshop-" + name
    )
    root.mkdir(mode=0o700, exist_ok=True)
    ssh = ["ssh", "-F", "/dev/null", "-S", str(root / "master"), "-l", config["login"]]
    channel = [*ssh, "-o", "ProxyCommand=false"]
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            check = subprocess.run(
                [*channel, "-O", "check", "workshop"],
                check=False,
                capture_output=True,
                timeout=3,
            )
            if not check.returncode:
                return channel
        except subprocess.TimeoutExpired:
            pass
        (root / "master").unlink(missing_ok=True)
        for attempt in range(3):
            try:
                start(config, ensure(config), ssh)
                return channel
            except (subprocess.SubprocessError, OSError):
                if attempt == 2:
                    sys.exit("Could not establish verified Workshop SSH connection")


WEIGHTS = {"high": 200, "normal": 100, "low": 20}
# Docker takes v1 shares; runc converts these to cgroup v2 weights.
SHARES = {"high": 2450, "normal": 1024, "low": 120}


def scheduling(args, named):
    priority = None
    passive = interactive = False
    while args:
        opt = args[0]
        if opt.startswith("--priority="):
            priority = opt.partition("=")[2]
            if priority not in WEIGHTS:
                sys.exit("Expected --priority=high, normal or low")
        elif opt == "--passive":
            if not named:
                sys.exit(
                    "Use workshop run --passive NAME or workshop docker-run --passive"
                )
            passive = True
        elif opt == "-i" and not named:
            interactive = True
        elif opt == "--":
            args = args[1:]
            break
        else:
            break
        args = args[1:]
    return (
        args,
        priority or ("low" if passive else "high" if interactive else "normal"),
        passive,
        interactive,
    )


def transfer(upload, source, destination):
    paths = [source, destination]
    remote = 1 if upload else 0
    paths[remote] = "workshop:" + paths[remote].removeprefix("~/")
    return subprocess.call(
        [
            "rsync",
            "-a",
            "--no-owner",
            "--no-group",
            "--partial-dir=.rsync-partial",
            "-s",
            "-e",
            "workshop ssh",
            *(["--mkpath"] if upload else []),
            "--",
            *paths,
        ]
    )


def project(path):
    root = Path(path).resolve()
    settings = Path.home() / ".config/workshop"
    if (
        not root.is_dir()
        or root == Path.home()
        or root.is_relative_to(settings)
        or settings.is_relative_to(root)
        or len(root.parts) < 3
        or excluded(root.name)
    ):
        raise argparse.ArgumentTypeError("Expected a local project directory")
    return root


def run_options(args):
    parser = argparse.ArgumentParser(prog="workshop run", allow_abbrev=False)
    parser.add_argument("--priority", choices=WEIGHTS)
    parser.add_argument("--passive", action="store_true")
    location = parser.add_mutually_exclusive_group()
    location.add_argument("--sync", type=project, help="Sync checkout and run there")
    location.add_argument(
        "--workspace",
        type=project,
        help="Reuse synchronized checkout without uploading",
    )
    location.add_argument(
        "--cwd", help="Worker directory, relative to the worker home or absolute"
    )
    parser.add_argument(
        "--upload", nargs=2, action="append", default=[], metavar=("LOCAL", "REMOTE")
    )
    parser.add_argument(
        "--download", nargs=2, action="append", default=[], metavar=("REMOTE", "LOCAL")
    )
    parser.add_argument("name")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    opts = parser.parse_args(args)
    if not opts.command:
        parser.error("Expected a program")
    if opts.passive and opts.download:
        parser.error("Detached services cannot collect output on completion")
    opts.root = opts.sync or opts.workspace
    if opts.root:
        if opts.upload:
            parser.error("Use --upload separately from workspace synchronization")
        opts.cwd = str(opts.root)
    return opts


def wait(config, name):
    ssh = connect(config)
    helper = install_helper(ssh, "wait.py")
    command = shlex.join(["python3", "-I", helper, name + ".service"])
    status = None
    with subprocess.Popen(
        [*ssh, "workshop", command], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE
    ) as proc:
        for line in proc.stderr:
            match = re.fullmatch(rb"WORKSHOP_STATUS=(\d+)\n", line)
            if match:
                status = int(match[1])
            else:
                sys.stderr.buffer.write(line)
                sys.stderr.buffer.flush()
    if proc.returncode or status is None:
        error = "transport interrupted" if proc.returncode == 255 else "waiter failed"
        print(
            f"Workshop {error}; result unconfirmed. Use workshop wait {name}",
            file=sys.stderr,
        )
        return 255 if proc.returncode == 255 else 125
    return status


def main(args):
    if args and args[0] in ("-h", "--help"):
        print(
            "workshop [-i] [--priority=high|normal|low] [command ...]\n"
            "workshop sync [DIR]\n"
            "workshop deps allow|revoke OWNER/REPO [COMMIT] (omit commit for repository-wide approval in this checkout)\n"
            "workshop run [--priority=...] [--passive] [--sync DIR | --workspace DIR | --cwd DIR] [--upload LOCAL REMOTE] [--download REMOTE LOCAL] NAME program ...\n"
            "workshop docker-run [--priority=...] [--passive] [docker options] IMAGE ...\n"
            "workshop wait NAME | rsync-up SRC DEST | rsync-down SRC DEST | forward PORT:HOST:PORT | ssh workshop ..."
        )
        return 0
    action = args[0] if args else ""
    if action == "deps":
        return configure(args[1:])
    config = load_config()
    if action == "sync":
        parser = argparse.ArgumentParser(prog="workshop sync")
        parser.add_argument("directory", nargs="?", type=project, default=".")
        root = parser.parse_args(args[1:]).directory
        return synchronize(connect(config), root)
    interactive = False
    priority = None
    if action == "run":
        opts = run_options(args[1:])
        passive = opts.passive
        priority = opts.priority or ("low" if passive else "normal")
        args = [action, opts.name, *opts.command]
    elif action == "docker-run":
        rest, priority, passive, _ = scheduling(args[1:], True)
        if not rest:
            sys.exit("Expected a Docker image")
        options = ["docker", "run", f"--cpu-shares={SHARES[priority]}"]
        if passive:
            options.append("--detach")
        command = shlex.join(options)
        if passive:
            command += " --cgroup-parent=user-$UID-passive.slice"
        args = [command + " " + shlex.join(rest)]
    elif action.startswith("--priority=") or action in ("-i", "--passive", "--"):
        args, priority, _, interactive = scheduling(args, False)
    if action in ("rsync-up", "rsync-down"):
        if len(args) != 3:
            sys.exit("Expected source and destination")
        return transfer(action == "rsync-up", *args[1:])
    if action in ("run", "wait"):
        if len(args) < 2 or not re.fullmatch(
            "[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}", args[1]
        ):
            sys.exit("Expected a unique service name")
        name = args[1].removesuffix(".service")
        if action == "run":
            for source, destination in opts.upload:
                rc = transfer(True, source, destination)
                if rc:
                    return rc
            launch = [
                "systemd-run",
                "--user",
                "--quiet",
                "--collect" if passive else "--remain-after-exit",
                "--slice=workshop-passive.slice"
                if passive
                else "--slice=workshop-active.slice",
                f"--property=CPUWeight={WEIGHTS[priority]}",
                f"--property=IOWeight={WEIGHTS[priority]}",
                "--property=OOMPolicy=kill",
                "--property=UMask=0022",
                "--property=StandardOutput=journal",
                "--property=LogRateLimitIntervalSec=0",
                "--property=SyslogLevelPrefix=no",
                f"--property=SyslogIdentifier=workshop-{name}.service",
                "--property=ExecStartPre=/usr/bin/echo WS-START $INVOCATION_ID",
                "--property=ExecStopPost=/usr/bin/echo WS-END $INVOCATION_ID $SERVICE_RESULT $EXIT_CODE $EXIT_STATUS",
                "--service-type=exec",
                "--expand-environment=no",
                *(
                    ["--working-directory=" + opts.cwd.removeprefix("~/")]
                    if opts.cwd
                    else []
                ),
                "--unit=" + name + ".service",
                "--",
                *args[2:],
            ]
            if opts.root:
                rc = synchronize(
                    connect(config), opts.root, launch, bool(opts.workspace)
                )
            else:
                ssh = connect(config)
                helper = install_helper(ssh, "receiver.py")
                rc = subprocess.call(
                    [*ssh, "workshop", shlex.join(["python3", "-I", helper, *launch])]
                )
            if rc or passive:
                if rc == 255:
                    print(
                        "Launch uncertain. Use workshop wait " + args[1],
                        file=sys.stderr,
                    )
                return rc
        rc = wait(config, name)
        if action == "run" and rc == 0:
            for source, destination in opts.download:
                result = transfer(False, source, destination)
                if result:
                    print(
                        "Service succeeded; retry only the transfer with workshop rsync-down",
                        file=sys.stderr,
                    )
                    return result
        return rc
    for attempt in range(4):
        if action == "forward":
            if len(args) != 2 or not re.fullmatch(r"\d+:[a-zA-Z0-9.-]+:\d+", args[1]):
                sys.exit("Expected PORT:HOST:PORT")
            # A dedicated connection keeps the lifetime of the listener tied to this process.
            rc = start(
                config,
                ensure(config),
                ["ssh", "-F", "/dev/null", "-l", config["login"]],
                args[1],
            )
        else:
            ssh = connect(config)
            if action == "ssh":
                if args[1:2] != ["workshop"]:
                    sys.exit("Expected workshop host")
                os.execvp("ssh", [*ssh, *args[1:]])
            command = args if len(args) <= 1 else [shlex.join(args)]
            if command:
                command = ["umask 022; " + command[0]]
            if interactive:
                ssh = [*ssh, "-t"]
            if priority:
                command = [
                    f"WORKSHOP_PRIORITY={priority} "
                    + (command[0] if command else "exec bash -l")
                ]
            rc = subprocess.call([*ssh, "workshop", *command])
        if rc != 255 or action != "forward":
            return rc
        time.sleep(2)
    return rc


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except subprocess.CalledProcessError:
        sys.exit(
            "Workshop transport: helper transfer failed; use workshop wait NAME for an existing job"
        )
