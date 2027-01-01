"""One verified OpenSSH master per account. No local or remote task registry."""

import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import ExitStack
from pathlib import Path

import reservations
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
    PublicFormat,
)
from git_pull import pulls
from workspace import excluded, install_helper, synchronize


def load_config():
    path = Path(
        os.environ.get("WORKSHOP_CONFIG", Path.home() / ".config/workshop/config.json")
    )
    try:
        config = json.loads(path.read_bytes())
    except (OSError, ValueError):
        sys.exit(f"Workshop: cannot read JSON configuration at {path}")
    if isinstance(config, dict):
        for key, env in (
            ("endpoint", "WORKSHOP_ENDPOINT"),
            ("operatorAccount", "WORKSHOP_OPERATOR_ACCOUNT"),
        ):
            if os.getenv(env):
                config[key] = os.environ[env]
    required = {"login", "endpoint", "operatorAccount", "organizationId"}
    if (
        not isinstance(config, dict)
        or not required <= config.keys()
        or not re.fullmatch(r"https://[a-z0-9.-]+/workshop/v1", str(config["endpoint"]))
        or not re.fullmatch(r"[a-z0-9]+", str(config["operatorAccount"]))
        or not all(
            isinstance(config[k], str) and config[k].strip()
            for k in required | ({"ycProfile"} & config.keys())
        )
    ):
        sys.exit(
            "Workshop: expected login, HTTPS endpoint, operatorAccount, organizationId and optional ycProfile"
        )
    return config


def yc(config):
    return ["yc", "--profile", config["ycProfile"]] if "ycProfile" in config else ["yc"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def keyctl(*args, payload=None):
    return subprocess.check_output(
        ["keyctl", *args], input=payload, stderr=subprocess.DEVNULL, timeout=1
    ).strip()


def operator_token(config):
    # Keep only audience-bound ID tokens in the per-user kernel keyring. A
    # profile switch or login change invalidates the lookup. Sandboxes without
    # keyrings and clients with custom YC environments mint a fresh token.
    endpoint = config["endpoint"]
    key = None
    if not any(k.startswith("YC_") for k in os.environ):
        try:
            path = Path.home() / ".config/yandex-cloud/config.yaml"
            stamp = path.stat()
            scope = [
                os.getuid(),
                endpoint,
                config["operatorAccount"],
                config.get("ycProfile"),
                str(path),
                stamp.st_ino,
                stamp.st_mtime_ns,
            ]
            key = "workshop:" + hashlib.sha256(json.dumps(scope).encode()).hexdigest()
            serial = keyctl("search", "@u", "user", key)
            cached = keyctl("pipe", serial)
            if cached:
                return cached.decode()
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        token = subprocess.check_output(
            [
                *yc(config),
                "iam",
                "create-id-token",
                "--subject-id",
                config["operatorAccount"],
                "--audience",
                endpoint,
            ],
            timeout=15,
        ).strip()
    except subprocess.CalledProcessError:
        sys.exit(
            "Workshop: cannot obtain Workshop ID token; check YC login and operator permissions"
        )
    if key:
        try:
            serial = keyctl("padd", "user", key, "@u", payload=token)
            try:
                keyctl("timeout", serial, "120")
            except (OSError, subprocess.SubprocessError):
                keyctl("unlink", serial, "@u")
        except (OSError, subprocess.SubprocessError):
            pass
    return token.decode()


def request(config, path, data=None):
    endpoint = config["endpoint"]
    token = operator_token(config)
    req = urllib.request.Request(
        endpoint + path,
        data=data,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    return urllib.request.build_opener(NoRedirect()).open(req, timeout=15)


def invoke(config, path, **params):
    try:
        data = json.dumps(params).encode() if path in ("/reboot", "/ensure") else None
        with request(config, path, data) as result:
            return result.status, json.load(result)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            sys.exit("Workshop: check YC login and operator permissions")
        try:
            return error.code, json.load(error)
        except (ValueError, OSError):
            return error.code, {"code": "controller unavailable"}
    except (OSError, ValueError):
        return 503, {"code": "controller unavailable"}


def show_jobs(jobs, draining):
    print(f"Builds: {jobs['running']} running, {jobs['queued']} queued")
    details = jobs.get("details")
    if details is None:
        if jobs.get("reservations"):
            print(f"Benchmarks and reservations: {jobs['reservations']}")
        return
    running, waiting = details["benchmarks"], details["waiting"]
    print(f"Benchmarks: {len(running)} running, {len(waiting)} queued")
    for label, names in (("Build", details["builds"]), ("Benchmark", running)):
        for name in names:
            print(f"  {label}: {name}" + (" (blocking reboot)" if draining else ""))
    for name in waiting:
        print(f"  Queued benchmark: {name}")
    for name, state in details["leases"].items():
        print(f"  CPU reservation: {name} ({state})")
    if draining and not any(
        (jobs["running"], jobs["queued"], running, waiting, details["leases"])
    ):
        print("Waiting for active sessions, transfers or other worker activity")


def maintenance(config, action, args):
    parser = argparse.ArgumentParser(prog="workshop " + action, allow_abbrev=False)
    if action == "reboot":
        parser.add_argument("--cpu", type=int, required=True)
        parser.add_argument("--memory", required=True, metavar="NGiB")
        parser.add_argument(
            "--slots",
            type=int,
            metavar="N",
            help="persist N build slots after a successful reboot (1-128)",
        )
        parser.add_argument("--now", action="store_true")
        parser.add_argument("--dry-run", action="store_true")
    if action == "status":
        parser.add_argument("--watch", action="store_true")
    opts = parser.parse_args(args)
    if action == "status" and opts.watch:
        return watch_status(config)
    for delay in (0, 0.4, 1, 2, 4):
        if delay:
            time.sleep(delay + secrets.randbelow(500) / 1000)
        try:
            status, info = invoke(config, "/status")
        except subprocess.TimeoutExpired:
            sys.exit("Workshop status: controller timed out")
        if status not in (429, 502, 503, 504):
            break
    if status != 200:
        sys.exit("Workshop status: " + info["code"])
    show_status(info)
    if action == "status":
        return 0
    return schedule(config, info, opts, parser)


def watch_status(config):
    try:
        with request(config, "/events") as stream:
            for line in stream:
                if line.startswith(b"data: "):
                    show_status(json.loads(line[6:]))
                    sys.stdout.flush()
    except BrokenPipeError:
        sys.stdout = None
        return 0
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, subprocess.TimeoutExpired):
        sys.exit("Workshop: event stream unavailable; check workshop status")
    return 0


def show_status(info):
    if "code" in info:
        print("Workshop:", info["code"])
        return
    plan = info.get("maintenance")
    print(f"Worker: {info['state']} {info['cpu']} vCPU / {info['memoryGiB']} GiB")
    if plan:
        print(
            f"Maintenance: {plan['phase']} → {plan['cpu']} vCPU / {plan['memoryGiB']} GiB"
            + (f" / {plan['slots']} build slots" if plan.get("slots") else "")
        )
    elif info.get("lastReboot"):
        print("Last reboot:", info["lastReboot"]["phase"])
    jobs = (plan or info).get("jobs")
    if jobs and (not plan or plan["phase"] == "draining"):
        show_jobs(jobs, bool(plan))
    if info["baking"]:
        print("Image builder active; maintenance waits for it to finish.")
    if "ageMs" in info:
        print(f"Observed: {info['ageMs'] / 1000:.1f}s ago")


def schedule(config, info, opts, parser):
    match = re.fullmatch(r"(\d+)GiB", opts.memory, re.IGNORECASE)
    memory = int(match[1]) if match else 0
    if opts.cpu < 1 or memory < 8:
        parser.error("Expected a positive CPU count and at least 8 GiB for the worker")
    if opts.slots is not None and not 1 <= opts.slots <= 128:
        parser.error("Expected 1 to 128 build slots")
    plan = info.get("maintenance")
    if plan and (plan["cpu"], plan["memoryGiB"], plan["now"], plan.get("slots")) == (
        opts.cpu,
        memory,
        opts.now,
        opts.slots,
    ):
        print("Reboot already scheduled:", plan["id"])
        return 0
    if plan or info["state"] != "RUNNING":
        sys.exit("Workshop: worker is not available for a new reboot")
    limits = json.loads(
        subprocess.check_output(
            [
                *yc(config),
                "quota-manager",
                "quota-limit",
                "list",
                "--service",
                "compute",
                "--resource-type",
                "resource-manager.cloud",
                "--resource-id",
                info["cloudId"],
                "--format",
                "json",
            ],
            timeout=30,
        )
    )["quota_limits"]
    for kind, requested, current, builder in (
        ("Cores.count", opts.cpu, info["cpu"], 4),
        ("Memory.size", memory << 30, info["memoryGiB"] << 30, 8 << 30),
    ):
        key = f"compute.instance{kind}.{info['zone']}"
        quota = next((q for q in limits if q["quota_id"] == key), None)
        if not quota or requested + max(
            0, int(quota["usage"]) - current - (builder if info["baking"] else 0)
        ) > int(quota["limit"]):
            sys.exit("Workshop: insufficient quota for " + key)
    platform = "standard-v4a" if opts.cpu > 96 or memory > 640 else "standard-v3"
    print(
        f"Target: {opts.cpu} vCPU / {memory} GiB ({platform}); "
        + ("interrupt active jobs" if opts.now else "drain active jobs")
        + (f"; set {opts.slots} build slots after reboot" if opts.slots else "")
    )
    if opts.dry_run:
        return 0
    request_id = secrets.token_hex(16)
    for delay in (0, 0.5, 1):
        if delay:
            time.sleep(delay)
        try:
            code, result = invoke(
                config,
                "/reboot",
                id=request_id,
                generation=info["generation"],
                cpu=opts.cpu,
                memoryGiB=memory,
                now=opts.now,
                **({"slots": opts.slots} if opts.slots is not None else {}),
            )
        except subprocess.TimeoutExpired:
            continue
        if code < 500:
            break
    else:
        sys.exit(
            f"Workshop: scheduling uncertain ({request_id}); check workshop status"
        )
    if code != 202:
        sys.exit(f"Workshop: {result['code']}; check workshop status")
    print(
        f"Reboot {result['id']}: {result['phase']}. Check workshop status --watch for progress."
    )
    return 0


def ensure(config, *, postponed=False):
    deadline = time.monotonic() + (86400 if postponed else 300)
    phase = None
    while time.monotonic() < deadline:
        try:
            code, result = invoke(config, "/ensure")
            if code == 200 and result.get("state") == "ready":
                return result
            if code in (403, 404):
                sys.exit("Workshop: /ensure denied or unavailable")
            if result.get("phase") == "draining":
                deadline = max(deadline, time.monotonic() + 300)
        except subprocess.TimeoutExpired:
            result = {"phase": "controller timeout"}
        current = result.get("phase", result.get("code"))
        if current != phase:
            print("Workshop:", current, file=sys.stderr)
            phase = current
        time.sleep(min(10, max(1, result.get("retryAfter", 2))))
    sys.exit("Workshop did not become ready before the recovery deadline")


def memory_file(stack, value):
    # Container sandboxes can deny a child access to /proc/<parent>/fd.
    # Use only a verified memory mount there, never the default temporary path.
    if os.environ.get("KUBERNETES_SERVICE_HOST"):
        if not any(
            line.split()[4] == "/dev/shm" and " - tmpfs " in line
            for line in Path("/proc/self/mountinfo").read_text().splitlines()
        ):
            sys.exit("Workshop requires tmpfs at /dev/shm in Kubernetes")
        directory = stack.enter_context(tempfile.TemporaryDirectory(dir="/dev/shm"))
        path = Path(directory) / "ssh"
        with path.open("xb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(value)
        return str(path)
    fd = os.memfd_create("workshop")
    stack.callback(os.close, fd)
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
    options = (
        ["-N", "-o", "ExitOnForwardFailure=yes", "-L", "127.0.0.1:" + forward]
        if forward
        else ["-MNf", "-o", "ControlPersist=120"]
    )
    with ExitStack() as stack:
        identity = memory_file(
            stack,
            key.private_bytes(Encoding.PEM, PrivateFormat.OpenSSH, NoEncryption()),
        )
        cert = memory_file(stack, (certificate + "\n").encode())
        known = memory_file(stack, f"{host} {keytype} {blob}\n".encode())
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


def runtime_root(config):
    name = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()[:16]
    root = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / (
        "workshop-" + name
    )
    root.mkdir(mode=0o700, exist_ok=True)
    return root


def recovery_generation(config):
    # One waiter drives /ensure per account. Share only a generation confirmed
    # after this caller started waiting, never a previous reboot's result.
    started = time.monotonic_ns()
    with (runtime_root(config) / "recovery.lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        lock.seek(0)
        receipt = re.fullmatch(r"(\d+) ([a-f0-9]{32})", lock.read())
        if receipt and started <= int(receipt[1]) <= time.monotonic_ns():
            return receipt[2]
        generation = ensure(config, postponed=True)["generation"]
        lock.truncate(0)
        lock.write(f"{time.monotonic_ns()} {generation}")
        lock.flush()
        return generation


def connect(config):
    root = runtime_root(config)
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
SERVICE_NAME = re.compile("[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}")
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


def lease_unit(name):
    if not SERVICE_NAME.fullmatch(name):
        raise argparse.ArgumentTypeError("Expected a reservation name")
    return f"wslease:{name}.service"


def duration(value):
    match = re.fullmatch(r"([0-9]+)([smh]?)", value)
    if match:
        seconds = int(match[1]) * {"": 1, "s": 1, "m": 60, "h": 3600}[match[2]]
        if 1 <= seconds <= 86400:
            return seconds
    raise argparse.ArgumentTypeError("Expected a duration from 1s to 24h")


def lease_options(parser):
    parser.add_argument(
        "--ttl", type=duration, help="Time after admission (default 15m)"
    )
    parser.add_argument(
        "--smt", choices=("on", "off"), help="Use both sibling threads (default on)"
    )


def reservation_command(config, action, args):
    parser = argparse.ArgumentParser(prog="workshop " + action, allow_abbrev=False)
    if action == "reserve":
        parser.add_argument("--cores", type=int, choices=range(1, 5), default=2)
        lease_options(parser)
    if action != "reservations":
        parser.add_argument("name", type=lease_unit)
    opts = parser.parse_args(args)
    ssh = connect(config)
    if action == "release":
        command = ["systemctl", "--user", "stop", opts.name]
    else:
        helper = install_helper(ssh, "reservations.py")
        if action == "reservations":
            command = ["python3", "-I", helper, "show"]
        else:
            command = [
                "python3",
                "-I",
                helper,
                "reserve",
                "systemd-run",
                "--user",
                "--collect",
                "--service-type=exec",
                "--unit=" + opts.name,
                *reservations.options(
                    helper,
                    opts.name,
                    None,
                    opts.cores,
                    opts.smt or "on",
                    opts.ttl or 900,
                ),
                "--",
                "/usr/bin/sleep",
                "infinity",
            ]
    return subprocess.call([*ssh, "workshop", shlex.join(command)])


def run_options(args):
    parser = argparse.ArgumentParser(prog="workshop run", allow_abbrev=False)
    parser.add_argument("--priority", choices=WEIGHTS)
    parser.add_argument(
        "--timeout",
        type=run_timeout,
        metavar="DURATION",
        help="Execution limit (e.g. 30m or 4h; default 2h)",
    )
    lane = parser.add_mutually_exclusive_group()
    lane.add_argument("--passive", action="store_true")
    lane.add_argument("--reserve-cores", type=int, choices=range(1, 5))
    lane.add_argument("--reservation", type=lease_unit, metavar="NAME")
    lease_options(parser)
    lane.add_argument(
        "--light", action="store_true", help="Short diagnostics outside the build queue"
    )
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
    if (opts.ttl or opts.smt) and not opts.reserve_cores:
        parser.error("--ttl and --smt require --reserve-cores")
    if not opts.command:
        parser.error("Expected a program")
    if opts.passive and opts.download:
        parser.error("Detached services cannot collect output on completion")
    if opts.passive and opts.timeout is not None:
        parser.error("--timeout is for non-passive jobs")
    opts.root = opts.sync or opts.workspace
    if opts.root:
        if opts.upload:
            parser.error("Use --upload separately from workspace synchronization")
        opts.cwd = str(opts.root)
    return opts


def run_timeout(value):
    match = re.fullmatch(r"([1-9][0-9]{0,8})([smh]?)", value)
    if not match:
        raise argparse.ArgumentTypeError(
            "Expected positive seconds, minutes (m), or hours (h)"
        )
    count, unit = match.groups()
    return int(count) * {"": 1, "s": 1, "m": 60, "h": 3600}[unit]


class Postponed(Exception):
    """The worker positively confirmed that no payload was launched."""


def wait(config, name, nonce=None):
    ssh = connect(config)
    helper = install_helper(ssh, "wait.py")
    command = shlex.join(["python3", "-I", helper, name + ".service"])
    status = None
    ticket = None
    with subprocess.Popen(
        [*ssh, "workshop", command], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE
    ) as proc:
        for line in proc.stderr:
            deferred = re.fullmatch(
                rb"WORKSHOP_POSTPONED=([a-f0-9]{32}/[a-f0-9]{32}/\d{20}/\d+)\n", line
            )
            if deferred:
                ticket = deferred[1].decode()
                continue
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
    if status == 75 and ticket and nonce and ticket.startswith(nonce + "/"):
        raise Postponed(ticket)
    return status


def main(args):
    resume = None
    while True:
        try:
            with ExitStack() as stack:
                return dispatch(args, stack, resume)
        except Postponed as error:
            resume = error.args[0] or resume
            print(
                "Workshop: planned reboot; waiting to resubmit unstarted work",
                file=sys.stderr,
                flush=True,
            )
            generation = recovery_generation(load_config())
            if resume and generation != resume.split("/")[1]:
                sys.exit("Workshop: worker replaced; resync before resubmitting")
            print("Workshop: worker ready; resubmitting", file=sys.stderr, flush=True)


def dispatch(args, stack, resume=None):
    if args and args[0] in ("-h", "--help"):
        print(
            "workshop [-i] [--priority=high|normal|low] [command ...]\n"
            "workshop status [--watch] | reboot --cpu N --memory NGiB [--slots N] [--dry-run] [--now]\n"
            "workshop queue [--slots N | --reset]\n"
            "workshop sync [DIR]\n"
            "  sync and run --sync include Git HEAD history and index at checkout roots; --workspace reuses the last sync.\n"
            "workshop run [--priority=...] [--passive | --light | --reserve-cores N [--ttl 15m] [--smt off] | --reservation LEASE] [--sync DIR | --workspace DIR | --cwd DIR] [--upload LOCAL REMOTE] [--download REMOTE LOCAL] NAME program ...\n"
            "workshop reserve [--cores 2] [--ttl 15m] [--smt off] LEASE | reservations | release LEASE\n"
            "workshop docker-run [--priority=...] [--passive] [docker options] IMAGE ...\n"
            "workshop wait NAME | rsync-up SRC DEST | rsync-down SRC DEST | forward PORT:HOST:PORT | ssh workshop ..."
        )
        return 0
    action = args[0] if args else ""
    config = load_config()
    if action in ("status", "reboot"):
        return maintenance(config, action, args[1:])
    if action == "queue":
        parser = argparse.ArgumentParser(prog="workshop queue", allow_abbrev=False)
        limit = parser.add_mutually_exclusive_group()
        limit.add_argument("--slots", type=int, metavar="N")
        limit.add_argument("--reset", action="store_true")
        opts = parser.parse_args(args[1:])
        if opts.slots is not None and not 1 <= opts.slots <= 128:
            parser.error("Expected 1 to 128 build slots")
        ssh = connect(config)
        helper = install_helper(ssh, "receiver.py")
        command = [
            "python3",
            "-I",
            helper,
            "--queue",
            "reset" if opts.reset else str(opts.slots or "show"),
        ]
        return subprocess.call([*ssh, "workshop", shlex.join(command)])
    if action in ("reserve", "reservations", "release"):
        return reservation_command(config, action, args[1:])
    if (
        args[:3] == ["systemctl", "--user", "stop"]
        and args[3:]
        and all(SERVICE_NAME.fullmatch(name) for name in args[3:])
    ):
        ssh = connect(config)
        helper = install_helper(ssh, "wait.py")
        command = shlex.join(["python3", "-I", helper, "--stop", *args[3:]])
        return subprocess.call([*ssh, "workshop", command])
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
        if len(args) < 2 or not SERVICE_NAME.fullmatch(args[1]):
            sys.exit("Expected a unique service name")
        name = args[1].removesuffix(".service")
        nonce = None
        if action == "run":
            for source, destination in [] if resume else opts.upload:
                rc = transfer(True, source, destination)
                if rc:
                    return rc
            ssh = connect(config)
            env = [] if passive else stack.enter_context(pulls(ssh))
            # Do not keep successful builds active: exited services count
            # against ConcurrencySoftMax. ExecStopPost retains the result.
            if passive:
                scheduling_options = ["--collect", "--slice=workshop-passive.slice"]
            elif opts.light:
                scheduling_options = ["--slice=workshop-active.slice"]
            elif opts.reserve_cores or opts.reservation:
                helper = install_helper(ssh, "reservations.py")
                scheduling_options = [
                    "--no-block",
                    *reservations.options(
                        helper,
                        name + ".service",
                        opts.reservation,
                        opts.reserve_cores or 0,
                        opts.smt or "on",
                        opts.ttl or 900,
                    ),
                ]
            else:
                scheduling_options = [
                    "--no-block",
                    "--slice=workshop-active-build.slice",
                    # systemd 262 counts admission retries against the start
                    # limit even before ExecStart. Builds never auto-restart.
                    "--property=StartLimitIntervalSec=0",
                ]
            launch = [
                "systemd-run",
                "--user",
                *("--setenv=" + item for item in env),
                "--quiet",
                *scheduling_options,
                *(
                    []
                    if opts.passive
                    else [
                        f"--property=RuntimeMaxSec={opts.timeout or 7200}",
                        "--property=TimeoutStopSec=30",
                        "--property=KillMode=control-group",
                    ]
                ),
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
            if "--slice=workshop-active-build.slice" in scheduling_options:
                nonce = os.urandom(16).hex()
                ticket = nonce + ("/" + resume.split("/", 1)[1] if resume else "")
                launch.insert(0, "--workshop-ticket=" + ticket)
            if opts.root:
                rc = synchronize(ssh, opts.root, launch, bool(opts.workspace or resume))
            else:
                helper = install_helper(ssh, "receiver.py")
                rc = subprocess.call(
                    [*ssh, "workshop", shlex.join(["python3", "-I", helper, *launch])]
                )
            if rc == 75 and nonce:
                raise Postponed(None)
            if rc == 75 and (opts.reserve_cores or opts.reservation):
                print(
                    "Workshop: reservation unavailable during planned reboot",
                    file=sys.stderr,
                )
            if rc or passive:
                if rc == 255:
                    print(
                        "Launch uncertain. Use workshop wait " + args[1],
                        file=sys.stderr,
                    )
                return rc
        rc = wait(config, name, nonce)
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
            if action != "docker-run":
                env = stack.enter_context(pulls(ssh))
                command = [
                    "export "
                    + shlex.join(env)
                    + "; "
                    + (command[0] if command else "exec bash -l")
                ]
            if command:
                command = ["umask 022; " + command[0]]
            # The Git relay supplies a remote command even for a login shell,
            # so SSH no longer requests a terminal automatically.
            if interactive or (not args and sys.stdin.isatty()):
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
