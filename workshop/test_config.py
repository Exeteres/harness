"""Exercise profile selection and per-login SSH channels without cloud access."""

import json
import os
import tempfile
from pathlib import Path
from unittest.mock import patch

from workshop import connect, load_config, yc


def check(base):
    channels = []
    for login, profile in [("alice", None), ("bob", "team")]:
        path = base / login
        data = {"functionId": "example", "organizationId": "example", "login": login}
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


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
