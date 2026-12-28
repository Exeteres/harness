"""CPU reservations: systemd owns execution, expiry and cancellation."""

import fcntl
import json
import os
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

MAINTENANCE = Path("/run/workshop-maintenance")


def cpulist(spec):
    result = set()
    for item in spec.strip().split(","):
        lo, _, hi = item.partition("-")
        result.update(range(int(lo), int(hi or lo) + 1))
    return result


def mask(cpus):
    return ",".join(map(str, sorted(cpus)))


def topology():
    root = Path("/sys/devices/system/cpu")
    online = cpulist((root / "online").read_text())
    groups = set()
    for cpu in online:
        siblings = root / f"cpu{cpu}/topology/thread_siblings_list"
        groups.add(tuple(sorted(cpulist(siblings.read_text()) & online)))
    return sorted(groups)


def allocate(groups, records, index):
    # One FIFO for whole cores and one serial queue per named lease.
    request = records[index]
    earlier = records[:index]
    parent = request["parent"]
    if parent:
        lease = next((r for r in records if r["unit"] == parent), None)
        if not lease or not lease["cpus"] or lease["until"] <= time.monotonic():
            raise ValueError("Reservation unavailable or expired")
        if any(r["parent"] == parent for r in earlier):
            return None
        return lease["cpus"], lease["allowed"], lease["until"]

    count = request["cores"]
    limit = min(4, len(groups) // 2)
    if not 1 <= count <= limit:
        raise ValueError(f"This worker allows at most {limit} reserved cores")
    if any(not r["parent"] and not r["cpus"] for r in earlier):
        return None
    used = {cpu for r in records for cpu in r["cpus"]}
    free = [g for g in groups if used.isdisjoint(g)]
    if len(groups) - len(free) + count > limit:
        return None
    selected = free[-count:]
    cpus = [cpu for group in selected for cpu in group]
    allowed = cpus if request["smt"] == "on" else [g[0] for g in selected]
    return cpus, allowed, time.monotonic() + request["ttl"]


@contextmanager
def locked():
    root = Path(os.environ["XDG_RUNTIME_DIR"]) / "workshop-reservations"
    root.mkdir(exist_ok=True, mode=0o700)
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = root / "leases.json"
        yield path, json.loads(path.read_text()) if path.exists() else []


def save(path, records):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(records))
    tmp.replace(path)


def pin(unit, cpus, system=False):
    ctl = ["sudo", "-n", "systemctl"] if system else ["systemctl", "--user"]
    subprocess.run(
        [*ctl, "set-property", "--runtime", unit, "AllowedCPUs=" + mask(cpus)],
        check=True,
        timeout=10,
    )


def ordinary(groups, records):
    reserved = {cpu for r in records for cpu in r["cpus"]}
    # Clearing AllowedCPUs can leave an active kernel cpuset unchanged.
    # Explicitly restore all online CPUs when the last lease ends.
    available = {cpu for group in groups for cpu in group} - reserved
    for lane in ("active", "passive"):
        pin(f"workshop-{lane}.slice", available)
        # Docker places its scopes under the system manager, not user@UID.
        pin(f"user-{os.getuid()}-{lane}.slice", available, system=True)


def acquire(unit, parent, cores, smt, ttl):
    groups = topology()
    request = {
        "unit": unit,
        "parent": parent,
        "cores": int(cores),
        "smt": smt,
        "ttl": int(ttl),
        "cpus": [],
        "allowed": [],
        "until": 0,
    }
    registered = False
    while True:
        with locked() as (path, records):
            if MAINTENANCE.exists():
                raise ValueError("Reservation cancelled for planned reboot")
            if not registered:
                records.append(request)
                save(path, records)
                registered = True
            index = next(i for i, r in enumerate(records) if r["unit"] == unit)
            grant = allocate(groups, records, index)
            if grant:
                cpus, allowed, until = grant
                records[index].update(cpus=cpus, allowed=allowed, until=until)
                # Persist first: even an interrupted mask change is reversed
                # by ExecStopPost under the same lock.
                save(path, records)
                if not parent:
                    ordinary(groups, records)
                pin(unit, allowed)
                if os.sched_getaffinity(0) != set(allowed):
                    raise ValueError("Worker cpuset delegation unavailable")
                return
        time.sleep(0.5)


def cleanup(unit):
    with locked() as (path, records):
        remaining = [r for r in records if r["unit"] != unit]
        if len(remaining) == len(records):
            return
        before = {cpu for r in records for cpu in r["cpus"]}
        after = {cpu for r in remaining for cpu in r["cpus"]}
        if before != after:
            ordinary(topology(), remaining)
        save(path, remaining)


def show():
    with locked() as (_, records):
        print("NAME\tCORES\tCPUS\tREMAINING\tSTATE\tCOMMAND")
        for r in records:
            if r["parent"]:
                continue
            name = r["unit"].removeprefix("wslease:").removesuffix(".service")
            active = bool(r["cpus"])
            left = max(0, int(r["until"] - time.monotonic()))
            jobs = [
                j["unit"].removesuffix(".service")
                for j in records
                if j["parent"] == r["unit"]
            ]
            print(
                name,
                r["cores"],
                mask(r["allowed"]) or "-",
                f"{left}s" if active else "-",
                "active" if active else "queued",
                ",".join(jobs) or "-",
                sep="\t",
            )


def options(helper, unit, parent, cores, smt, ttl):
    hook = f"/usr/bin/python3 -I ${{HOME}}/{helper}"
    # app.slice children count as active work for the guest idle detector,
    # but do not inherit workshop-active.slice's ordinary CPU mask.
    props = [
        # Keep waiting hooks off the reserved cores. The allocator takes
        # groups from the high end, leaving the first core for ordinary work.
        "AllowedCPUs=0",
        "TimeoutStartSec=infinity",
        "TimeoutStopSec=30s",
        f"ExecStartPre={hook} acquire {unit} {parent or '-'} {cores} {smt} {ttl}",
        f"ExecStopPost={hook} cleanup {unit}",
    ]
    if parent:
        props.extend([f"BindsTo={parent}", f"After={parent}"])
    else:
        props.append(f"RuntimeMaxSec={ttl}s")
    return ["--slice=app-benchmark.slice", *("--property=" + p for p in props)]


def reserve(command):
    if not MAINTENANCE.exists():
        rc = subprocess.call(command)
        if not rc or not MAINTENANCE.exists():
            return rc
    print(
        "Workshop: reservation cancelled for planned reboot; reserve again after restart",
        file=sys.stderr,
    )
    return 75


if __name__ == "__main__":
    try:
        if sys.argv[1] == "reserve":
            sys.exit(reserve(sys.argv[2:]))
        if sys.argv[1] == "acquire":
            _, _, service, owner, count, mode, duration = sys.argv
            acquire(service, "" if owner == "-" else owner, count, mode, duration)
        elif sys.argv[1] == "cleanup":
            cleanup(sys.argv[2])
        elif sys.argv[1] == "show":
            show()
        else:
            sys.exit("Unknown reservation operation")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"Workshop reservation: {error}")
