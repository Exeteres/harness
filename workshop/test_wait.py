"""Opt-in live recovery checks: python3 test_wait.py [workshop executable]."""

import getpass
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def workload(name, status):
    # Exclusive creation makes a duplicate launch fail observably.
    Path(name).touch(exist_ok=False)
    print("first", flush=True)
    for i in range(40):
        time.sleep(0.15)
        print(i, flush=True)
    print("last", file=sys.stderr, end="", flush=True)
    sys.exit(int(status))


def check(root, cli):
    prefix = root.name
    fixture = root / "fixture.py"
    fixture.write_bytes(Path(__file__).read_bytes())
    fixture.chmod(0o750)

    def call(*args, rc=0):
        p = subprocess.run([cli, *args], check=False, capture_output=True, timeout=120)
        assert p.returncode == rc, (args, p.returncode, p.stderr)
        return p

    # Drop the submitting SSH channel immediately at the sync/launch boundary.
    # Either the unit exists or the disconnect prevented admission. Never retry.
    submission = prefix + "-submit"
    with subprocess.Popen(
        [cli, "run", "--sync", root, submission, "mkdir", "once"],
        stderr=subprocess.PIPE,
        start_new_session=True,
    ) as client:
        assert b"Workshop synced" in client.stderr.readline()
        os.killpg(client.pid, signal.SIGKILL)
    recovered = subprocess.run(
        [cli, "wait", submission], check=False, capture_output=True, timeout=90
    )
    assert recovered.returncode in (0, 66), recovered.stderr
    call("test", "-d", root / "once", rc=int(recovered.returncode != 0))
    print("submission disconnect:", recovered.returncode, flush=True)
    assert call("stat", "-c", "%a", fixture).stdout == b"750\n"
    expected = b"first\n" + b"".join(f"{i}\n".encode() for i in range(40)) + b"last"
    for code in (0, 255):
        name = f"{prefix}-{code}"
        with subprocess.Popen(
            [
                cli,
                "run",
                "--workspace",
                root,
                name,
                "python3",
                fixture,
                "fixture",
                name,
                str(code),
            ],
            stdout=subprocess.PIPE,
            start_new_session=True,
        ) as client:
            assert client.stdout.readline() == b"first\n"
            os.killpg(client.pid, signal.SIGKILL)
        if code:
            time.sleep(7)
        with subprocess.Popen(
            [cli, "wait", name],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        ) as waiter:
            assert waiter.stdout.readline() == b"first\n"
            if not code:
                assert waiter.poll() is None
            data, errors = waiter.communicate(timeout=90)
            assert waiter.returncode == code and b"first\n" + data == expected, (
                data,
                errors,
            )
        assert call("wait", name, rc=code).stdout == expected
        print(name, "disconnect, replay and repeated wait passed", flush=True)
    name = prefix + "-large"
    call("run", name, "seq", "10000")
    tail = call("wait", name)
    assert tail.stdout.splitlines() == [str(i).encode() for i in range(5905, 10001)]
    assert b"truncated" in tail.stderr
    assert b"unknown" in call("wait", prefix + "-unknown", rc=66).stderr
    call("run", prefix + "-bad", "/nonexistent-workshop-executable", rc=1)
    assert b"launch failed" in call("wait", prefix + "-bad", rc=125).stderr
    print("large output, unknown job and launch failure passed", flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["fixture"]:
        workload(*sys.argv[2:])
    executable = sys.argv[1] if len(sys.argv) > 1 else "workshop"
    with tempfile.TemporaryDirectory(prefix=getpass.getuser() + "-wait-") as directory:
        try:
            check(Path(directory), executable)
        finally:
            subprocess.run([executable, "rm", "-rf", "--", directory], check=True)
