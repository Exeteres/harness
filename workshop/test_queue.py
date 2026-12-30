"""Opt-in live dispatch test: python3 test_queue.py (local user systemd >=258)."""

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import receiver
import wait


def ctl(*args):
    subprocess.run(["systemctl", "--user", *args], check=True)


def check(root):
    prefix = f"wstest{os.getpid()}"
    lane = receiver.BUILD_SLICE = prefix + ".slice"
    # Never touch Workshop DATA or the user's real configuration in this test.
    persistent = root / "persistent"
    persistent.mkdir()
    configure = receiver.configure_queue

    def isolated(setting, runtime, _home, _data):
        with patch.object(Path, "is_mount", return_value=True):
            configure(setting, root / "old-runtime", root, persistent)

    # The test manager searches the runtime directory for the temporary slice.
    (root / ".config").symlink_to(Path(os.environ["XDG_RUNTIME_DIR"]))
    receiver.configure_queue = isolated
    (root / "manifest.json").write_text("{}")

    def submit(suffix, weight=100):
        name = f"{prefix}-{suffix}.service"
        command = [
            "systemd-run",
            "--user",
            "--quiet",
            "--no-block",
            "--collect",
            "--slice=" + lane,
            "--unit=" + name,
            f"--property=CPUWeight={weight}",
            "--property=StartLimitIntervalSec=0",
            "--",
            "sleep",
            "60",
        ]
        assert receiver.launch(command, root) == 0
        unit = wait.resolve(name)
        assert unit != name and wait.tag(unit) == "workshop-" + name
        assert json.loads((root / "readers.json").read_text()) == [unit]
        assert receiver.active(unit)
        return unit

    def running(unit):
        deadline = time.monotonic() + 5
        while wait.unit_state(unit)["SubState"] != "running":
            assert time.monotonic() < deadline, unit
            time.sleep(0.05)

    unit_file = Path(os.environ["XDG_RUNTIME_DIR"]) / "systemd/user" / lane
    unit_file.parent.mkdir(parents=True, exist_ok=True)
    with unit_file.open("x") as config:
        config.write("[Slice]\nConcurrencySoftMax=1\n")
    try:
        ctl("daemon-reload")
        blocker = submit("blocker")
        running(blocker)
        first = submit("z")
        second = submit("a")
        urgent = submit("urgent", 200)
        cancelled = submit("cancel")
        subprocess.run(
            [sys.executable, wait.__file__, "--stop", prefix + "-cancel"], check=True
        )
        assert not receiver.active(cancelled)
        start = time.monotonic()
        receiver.queue("2")
        running(urgent)
        print("Slot increase to admission:", time.monotonic() - start)
        receiver.queue("1")
        running(blocker)
        running(urgent)
        ctl("stop", blocker)
        assert wait.unit_state(first)["Job"]
        for before, after in [(urgent, first), (first, second)]:
            assert wait.unit_state(after)["Job"]
            ctl("stop", before)
            running(after)
        print("Priority, FIFO, logical stop and workspace tracking passed")
    finally:
        try:
            ctl("stop", lane)
        finally:
            receiver.queue("reset")
            unit_file.unlink()
            ctl("daemon-reload")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
