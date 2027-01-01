"""Exercise profile selection and per-login SSH channels without cloud access."""

import json
import os
import tempfile
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from receiver import configure_queue

from workshop import (
    connect,
    load_config,
    maintenance,
    recovery_generation,
    show_jobs,
    yc,
)


def check(base):
    data = base / "persistent"
    data.mkdir()
    runtime = base / "runtime"
    home = base / "home"
    path = Path("systemd/user/workshop-active-build.slice.d/90-workshop-slots.conf")
    (runtime / path).parent.mkdir(parents=True)
    (runtime / path).write_text("old")
    with patch.object(Path, "is_mount", return_value=True):
        configure_queue("8", runtime, home, data)
        assert not (runtime / path).exists()
        assert (data / "queue-slots").read_text() == "8\n"
        assert (
            home / ".config" / path
        ).read_text() == "[Slice]\nConcurrencySoftMax=8\n"
        configure_queue("reset", runtime, home, data)
        assert not (data / "queue-slots").exists()
        assert not (home / ".config" / path).exists()
    report = StringIO()
    with redirect_stdout(report):
        show_jobs(
            {
                "running": 0,
                "queued": 0,
                "passive": 1,
                "details": {
                    "builds": [],
                    "benchmarks": ["speed"],
                    "waiting": [],
                    "leases": {"cpu": "idle"},
                },
            },
            True,
        )
    assert "Benchmark: speed (blocking reboot)" in report.getvalue()
    assert "CPU reservation: cpu (idle)" in report.getvalue()
    assert "passive" not in report.getvalue()
    channels = []
    for login, profile in [("alice", None), ("bob", "team")]:
        path = base / login
        data = {
            "endpoint": "https://example.net/workshop/v1",
            "operatorAccount": "example",
            "organizationId": "example",
            "login": login,
        }
        if profile:
            data["ycProfile"] = profile
        path.write_text(json.dumps(data))
        with (
            patch.dict(
                os.environ, WORKSHOP_CONFIG=str(path), XDG_RUNTIME_DIR=str(base)
            ),
            patch("workshop.subprocess.run") as probe,
        ):
            probe.return_value.returncode = 0
            config = load_config()
            assert yc(config) == (["yc", "--profile", profile] if profile else ["yc"])
            channel = connect(config)
            assert channel[channel.index("-l") + 1] == login
            channels.append(channel[channel.index("-S") + 1])
    assert channels[0] != channels[1]

    with (
        patch.dict(os.environ, XDG_RUNTIME_DIR=str(base)),
        patch("workshop.time.monotonic_ns", side_effect=[10, 20, 15, 21, 22, 23]),
        patch(
            "workshop.ensure",
            side_effect=[{"generation": "a" * 32}, {"generation": "b" * 32}],
        ) as ensure,
    ):
        assert recovery_generation(config) == "a" * 32
        # A concurrent waiter started before the first confirmation.
        assert recovery_generation(config) == "a" * 32
        assert recovery_generation(config) == "b" * 32
        assert ensure.call_count == 2

    with (
        patch("workshop.time.sleep"),
        patch(
            "workshop.invoke",
            side_effect=[
                (429, {}),
                (503, {"code": "unavailable"}),
                (
                    200,
                    {"state": "RUNNING", "cpu": 16, "memoryGiB": 32, "baking": False},
                ),
            ],
        ) as invoke,
    ):
        assert maintenance(config, "status", []) == 0
        assert invoke.call_count == 3

    status = dict(
        state="RUNNING",
        cpu=64,
        memoryGiB=64,
        baking=False,
        generation="one",
        cloudId="cloud",
        zone="zone",
    )
    quotas = {
        "quota_limits": [
            dict(quota_id="compute.instanceCores.count.zone", usage=64, limit=256),
            dict(
                quota_id="compute.instanceMemory.size.zone",
                usage=64 << 30,
                limit=2048 << 30,
            ),
        ]
    }
    args = ["--cpu", "128", "--memory", "1024GiB", "--slots", "16"]
    with (
        patch("workshop.subprocess.check_output", return_value=json.dumps(quotas)),
        patch(
            "workshop.invoke",
            side_effect=[(200, status), (202, dict(id="one", phase="scheduled"))],
        ) as invoke,
    ):
        assert maintenance(config, "reboot", args) == 0
        assert invoke.call_args.args[1] == "/reboot"
        assert invoke.call_args.kwargs["slots"] == 16
        assert invoke.call_args.kwargs["memoryGiB"] == 1024
    with patch(
        "workshop.invoke",
        return_value=(
            200,
            dict(
                status,
                maintenance=dict(
                    id="one",
                    phase="scheduled",
                    cpu=128,
                    memoryGiB=1024,
                    slots=16,
                    now=False,
                ),
            ),
        ),
    ) as invoke:
        assert maintenance(config, "reboot", args) == 0
        try:
            maintenance(config, "reboot", args[:-2])
        except SystemExit as error:
            assert "not available" in str(error)
        else:
            raise AssertionError("distinct queue targets coalesced")
        assert invoke.call_count == 2


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
