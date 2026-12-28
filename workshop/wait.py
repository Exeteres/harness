"""Read a transient unit's result and merged journal. Never starts a unit."""

import json
import os
import re
import selectors
import signal
import subprocess
import sys
import time
from pathlib import Path

JOURNAL = ["sudo", "-n", "journalctl", "--quiet", "--no-pager"]
HISTORY = 4096
LIFETIME = 24 * 3600
MAINTENANCE = Path("/run/workshop-maintenance")


def resolve(name):
    # --all includes queued units, which are still inactive. Once collected,
    # the logical journal tag is sufficient for replay.
    service = name.removesuffix(".service") + ".service"
    matches = subprocess.check_output(
        [
            "systemctl",
            "--user",
            "show",
            "--all",
            "-p",
            "Id",
            "--value",
            "--",
            "zzws:*:" + service,
        ],
        text=True,
        timeout=15,
    ).split()
    if len(matches) > 1:
        raise ValueError(f"Ambiguous service name: {name}")
    return matches[0] if matches else name


def tag(unit):
    return "workshop-" + unit.rsplit(":", 1)[-1]


def unit_state(unit):
    fields = "Job,InvocationID,SubState,Result,ExecMainCode,ExecMainStatus,ExecMainExitTimestampMonotonic,ActiveEnterTimestampMonotonic,SyslogIdentifier,Slice"
    data = subprocess.check_output(
        ["systemctl", "--user", "show", unit, "--property=" + fields], text=True
    )
    return dict(line.split("=", 1) for line in data.splitlines())


def finished(state):
    return (
        state["SubState"] in ("exited", "failed", "dead") or not state["InvocationID"]
    )


def result(state):
    code = int(state["ExecMainCode"])
    status = int(state["ExecMainStatus"])
    if state["ActiveEnterTimestampMonotonic"] == "0" and state["SubState"] == "failed":
        return 125, f"launch failed: {state['Result']} (systemd status {status})"
    if code == 1:
        return status, "completed"
    if code in (2, 3):
        return 128 + status, "interrupted by signal " + str(status)
    return 125, "launch failed: " + state["Result"]


def released(unit):
    # Stopping a service unloads it. systemd supplies the final disposition to
    # ExecStopPost. Use it only when the manager no longer has the invocation.
    subprocess.run([*JOURNAL, "--sync"], check=True)
    query = subprocess.run(
        [
            *JOURNAL,
            "-t",
            tag(unit),
            "-n",
            "1",
            "-o",
            "json",
            "--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID,_SYSTEMD_USER_UNIT,_COMM",
            "--grep=^WS-(START|END|REJECT)( |$)",
        ],
        capture_output=True,
        check=False,
    )
    if query.returncode and (query.returncode != 1 or query.stderr):
        raise RuntimeError("cannot query the journal")
    if not query.stdout:
        return "", (66, "unknown job (no retained evidence on this worker)")
    entry = json.loads(query.stdout)
    fields = entry["MESSAGE"].split()
    if time.time() - int(entry["__REALTIME_TIMESTAMP"]) / 1e6 > LIFETIME:
        return "", (69, "expired; output unavailable")
    if fields[0] == "WS-REJECT":
        return "", (125, "launch failed")
    if (
        len(fields) in (3, 5)
        and fields[0] == "WS-END"
        and entry.get("_COMM") in ("echo", "(echo)")
        and fields[1] == entry.get("_SYSTEMD_INVOCATION_ID")
        and re.fullmatch("[a-f0-9]{32}", fields[1])
    ):
        if len(fields) == 3:
            # Only systemd's skipped ExecCondition proves the payload never
            # started. The submitting client must also match its random nonce.
            match = re.fullmatch(
                r"zzws:-?(\d{20})-(\d+)-([a-f0-9]{32}):"
                + re.escape(unit.rsplit(":", 1)[-1]),
                entry.get("_SYSTEMD_USER_UNIT", ""),
            )
            if fields[2] == "exec-condition" and match and MAINTENANCE.exists():
                generation = Path("/etc/workshop-generation").read_text().strip()
                order, stamp, nonce = match.groups()
                print(
                    f"WORKSHOP_POSTPONED={nonce}/{generation}/{order}/{stamp}",
                    file=sys.stderr,
                    flush=True,
                )
                return "", (75, "planned reboot; command did not start")
            return "", (125, "command did not start")
        if fields[3] in ("killed", "dumped"):
            sig = getattr(signal, "SIG" + fields[4], 0)
            return fields[1], (128 + sig, "interrupted by signal " + fields[4])
        if fields[3] == "exited" and fields[4].isdigit():
            return fields[1], (int(fields[4]), "completed")
    return "", (69, "expired or interrupted; unit no longer retained")


def stream(unit, invocation, state):
    query = [
        *JOURNAL,
        "--all",
        "--output=json",
        "--output-fields=MESSAGE,_LINE_BREAK,_COMM",
        "_SYSTEMD_INVOCATION_ID=" + invocation,
    ]
    cursor = None
    start = False
    tagged = state.get("SyslogIdentifier") == tag(unit) or not state["InvocationID"]
    if tagged:
        # Replay merged stdout/stderr, not incidental syslog records such
        # as sudo audit events from CPU reservation setup and cleanup.
        query.append("_TRANSPORT=stdout")

    def emit(line):
        nonlocal cursor, start
        entry = json.loads(line)
        if entry["__CURSOR"] == cursor:
            return
        cursor = entry["__CURSOR"]
        value = entry.get("MESSAGE")
        if value is None:
            print("Workshop: journal entry unavailable", file=sys.stderr)
            return
        if tagged and entry.get("_COMM") in ("echo", "(echo)"):
            if value == "WS-START " + invocation:
                start = True
                return
            if isinstance(value, str) and value.startswith(
                "WS-END " + invocation + " "
            ):
                return
        data = value.encode() if isinstance(value, str) else bytes(value)
        ending = {None: b"\n", "nul": b"\0"}.get(entry.get("_LINE_BREAK"), b"")
        sys.stdout.buffer.write(data + ending)

    tail = ["-n", str(HISTORY)]
    if not finished(state):
        # A single journal reader spans history and live delivery. Keep only
        # the cursor of the last *fully emitted* entry, never a partial line.
        with subprocess.Popen(
            [*query, *tail, "--follow"], stdout=subprocess.PIPE
        ) as reader:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(reader.stdout, selectors.EVENT_READ)
                    partial = b""
                    deadline = time.monotonic() + 0.4
                    while not finished(state):
                        if selector.select(max(0, deadline - time.monotonic())):
                            block = os.read(reader.stdout.fileno(), 65536)
                            if not block:
                                raise RuntimeError("journal follow ended unexpectedly")
                            *lines, partial = (partial + block).split(b"\n")
                            for line in lines:
                                emit(line)
                            sys.stdout.buffer.flush()
                        if time.monotonic() >= deadline:
                            state = unit_state(unit)
                            if state["InvocationID"] not in ("", invocation):
                                return 69, "expired; unit name reused"
                            deadline = time.monotonic() + 0.4
            finally:
                reader.terminate()
                reader.stdout.close()
    # A service exit and the journal receiving its last write are separate
    # events. Drain the journal after the terminal state, inclusively seeking
    # to the last cursor so rotation can be detected rather than hidden.
    subprocess.run([*JOURNAL, "--sync"], check=True)
    seek = ["--cursor=" + cursor] if cursor else tail
    with subprocess.Popen([*query, *seek], stdout=subprocess.PIPE) as reader:
        first = reader.stdout.readline()
        if cursor and (not first or json.loads(first)["__CURSOR"] != cursor):
            print("Workshop: journal cursor lost; output incomplete", file=sys.stderr)
        if first:
            emit(first)
        for line in reader.stdout:
            emit(line)
        if reader.wait():
            raise RuntimeError("cannot drain journal")
    sys.stdout.buffer.flush()
    if not start:
        print(
            f"Workshop: output truncated or unavailable (journal rotation or {HISTORY}-record replay limit)",
            file=sys.stderr,
        )
    if not state["InvocationID"]:
        previous, outcome = released(unit)
        return (
            outcome if previous == invocation else (69, "expired; result unavailable")
        )
    return result(state)


def wait(unit):
    state = unit_state(unit)
    # A queued start job exists before systemd assigns an invocation ID.
    # The unit may have already finished and unloaded by the next snapshot.
    queued = False
    notified = False
    benchmark = state.get("Slice") == "app-benchmark.slice"
    while state.get("Job") and (
        state["SubState"] == "dead" or (benchmark and state["SubState"] == "start-pre")
    ):
        if not queued:
            resource = "reserved CPUs" if benchmark else "a build slot"
            print(
                f"Workshop: {unit.rsplit(':', 1)[-1]}: queued, waiting for {resource}",
                file=sys.stderr,
                flush=True,
            )
            queued = True
        if not notified and MAINTENANCE.exists():
            if benchmark:
                print(
                    "Workshop: planned reboot cancels waiting benchmark requests; retry after restart",
                    file=sys.stderr,
                    flush=True,
                )
            else:
                print(
                    f"Workshop: planned reboot to {MAINTENANCE.read_text().strip()}; waiting for admission decision",
                    file=sys.stderr,
                    flush=True,
                )
            notified = True
        time.sleep(0.5)
        state = unit_state(unit)
    while state.get("SubState") == "condition" or (
        state.get("Result") == "exec-condition" and not finished(state)
    ):
        time.sleep(0.1)
        state = unit_state(unit)
    invocation = state["InvocationID"]
    if state.get("Result") == "exec-condition":
        return released(unit)[1]
    if not invocation:
        if state["SubState"] == "failed":
            return 125, f"launch failed: {state['Result']}"
        invocation, outcome = released(unit)
        if not invocation:
            if queued and outcome[0] == 66:
                return 125, "queued start cancelled or result unavailable"
            return outcome
    elif finished(state):
        exited = int(state["ExecMainExitTimestampMonotonic"]) / 1e6
        if exited and time.monotonic() - exited > LIFETIME:
            return 69, "expired; result older than 24 hours"
    try:
        return stream(unit, invocation, state)
    except BrokenPipeError:
        raise
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        # A journal failure must not mask a result still held by systemd.
        print(f"Workshop: output unavailable or incomplete: {error}", file=sys.stderr)
        if not state["InvocationID"]:
            return outcome
        while not finished(state):
            time.sleep(0.4)
            state = unit_state(unit)
            if state["InvocationID"] != invocation:
                return 69, "expired; result unavailable"
        return result(state)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "--stop":
            units = [resolve(name) for name in sys.argv[2:]]
            os.execvp("systemctl", ["systemctl", "--user", "stop", "--", *units])
        rc, detail = wait(resolve(sys.argv[1]))
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f"Workshop: output or result unavailable: {error}")
    if rc or detail != "completed":
        print(f"Workshop: {sys.argv[1]}: {detail} (exit {rc})", file=sys.stderr)
    # ssh reserves exit 255. Send status separately from journal output, which
    # systemd combines on stdout, and reserve SSH failures for the transport.
    print(f"WORKSHOP_STATUS={rc}", file=sys.stderr)
