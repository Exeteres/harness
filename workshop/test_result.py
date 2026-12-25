"""Exercise retention and journal loss without changing the worker clock."""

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
