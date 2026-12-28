"""Forward the worker's Git requests to the local Go relay for this session."""

import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path


def environment(port):
    prefixes = ("https://github.com/", "ssh://git@github.com/", "git@github.com:")
    base = f"http://127.0.0.1:{port}/"
    config = [(f"url.{base}.insteadOf", prefix) for prefix in prefixes]
    config.append((f"http.{base}.postBuffer", str(16 * 1024**2)))
    env = [
        "CARGO_NET_GIT_FETCH_WITH_CLI=true",
        "GIT_TERMINAL_PROMPT=0",
        f"GIT_CONFIG_COUNT={len(config)}",
    ]
    for i, (key, value) in enumerate(config):
        env.extend([f"GIT_CONFIG_KEY_{i}={key}", f"GIT_CONFIG_VALUE_{i}={value}"])
    return env


@contextmanager
def pulls(ssh):
    # EOF on stdin retires the relay even if the SSH master outlives the CLI.
    with (
        tempfile.TemporaryDirectory(dir="/tmp", prefix="ws-git-") as temp,
        subprocess.Popen(
            [Path(__file__).with_name("git-relay"), "native", temp + "/git"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        ) as relay,
    ):
        if relay.stdout.readline() != b"ready\n":
            raise RuntimeError("Git relay failed to start")
        spec = ["-R", "127.0.0.1:0:" + temp + "/git", "workshop"]
        port = int(subprocess.check_output([*ssh, "-O", "forward", *spec], timeout=15))
        try:
            yield environment(port)
        finally:
            relay.stdin.close()
            subprocess.run(
                [*ssh, "-O", "cancel", *spec],
                check=False,
                timeout=15,
                stderr=subprocess.DEVNULL,
            )
