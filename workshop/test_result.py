"""Exercise retention and journal loss without changing the worker clock."""

import json
import time
import unittest
from typing import ClassVar
from unittest.mock import patch

import wait


class Recovery(unittest.TestCase):
    state: ClassVar[dict[str, str]] = {
        "InvocationID": "a" * 32,
        "SubState": "failed",
        "ExecMainExitTimestampMonotonic": "1000000",
        "ActiveEnterTimestampMonotonic": "500000",
        "ExecMainCode": "1",
        "ExecMainStatus": "203",
    }

    @patch("wait.unit_state", return_value=state)
    def test_expired(self, _state):
        with patch("wait.time.monotonic", return_value=86402):
            code, message = wait.wait("old.service")
        self.assertEqual(code, 69)
        self.assertIn("expired", message)

    def test_admission_failure_without_invocation(self):
        failure = self.state | {"InvocationID": "", "Result": "start-limit-hit"}
        with patch("wait.unit_state", return_value=failure):
            self.assertEqual(
                wait.wait("failed.service"), (125, "launch failed: start-limit-hit")
            )

    def test_only_skipped_command_emits_reboot_ticket(self):
        invocation = "a" * 32
        nonce = "b" * 32
        generation = "c" * 32
        order = "1" * 20
        entry = {
            "__REALTIME_TIMESTAMP": int(time.time() * 1e6),
            "_SYSTEMD_INVOCATION_ID": invocation,
            "_SYSTEMD_USER_UNIT": f"zzws:{order}-123-{nonce}:build.service",
            "_COMM": "(echo)",
        }
        with (
            patch("wait.subprocess.run") as run,
            patch("wait.Path.exists", return_value=True),
            patch("wait.Path.read_text", return_value=generation),
            patch("sys.stderr") as errors,
        ):
            run.return_value.returncode = 0
            for result in ("exit-code exited 75", "exec-condition"):
                entry["MESSAGE"] = f"WS-END {invocation} {result}"
                run.return_value.stdout = json.dumps(entry)
                self.assertEqual(wait.released("build.service")[1][0], 75)
                if result != "exec-condition":
                    errors.write.assert_not_called()
            errors.write.assert_any_call(
                f"WORKSHOP_POSTPONED={nonce}/{generation}/{order}/123"
            )

    def test_queued_then_collected(self):
        pending = {"Job": "42", "SubState": "dead", "InvocationID": ""}
        with (
            patch(
                "wait.unit_state", side_effect=[pending, pending, pending | {"Job": ""}]
            ),
            patch("wait.time.sleep"),
            patch("wait.released", return_value=("a" * 32, (0, "completed"))),
            patch("wait.stream", return_value=(0, "completed")) as replay,
            patch("sys.stderr") as errors,
        ):
            self.assertEqual(wait.wait("queued.service"), (0, "completed"))
        self.assertIn("queued, waiting", str(errors.write.call_args_list))
        replay.assert_called_once_with(
            "queued.service", "a" * 32, pending | {"Job": ""}
        )

    @patch("wait.unit_state", return_value=state)
    def test_missing_journal_preserves_command_status(self, _state):
        with (
            patch("wait.time.monotonic", return_value=10),
            patch("wait.stream", side_effect=OSError("journal missing")),
            patch("sys.stderr") as errors,
        ):
            self.assertEqual(wait.wait("failed.service"), (203, "completed"))
        self.assertIn("output unavailable", str(errors.write.call_args_list))


if __name__ == "__main__":
    unittest.main()
