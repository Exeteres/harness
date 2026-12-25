"""Exercise user-wide exclusions without changing the real user's settings."""

import tempfile
from pathlib import Path
from unittest.mock import patch

from workspace import sources


def test_user_ignore():
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        ignore = home / ".config/workshop/ignore"
        ignore.parent.mkdir(parents=True)
        ignore.write_text("extra-*\n!extra-ok\n!private\n")
        with patch.object(Path, "home", return_value=home):
            for name in ("first", "second"):
                root = home / name
                root.mkdir()
                (root / ".gitignore").write_text("private\n!extra-no\n")
                for item in ("extra-no", "extra-ok", "private"):
                    (root / item).touch()
                assert set(sources(root)) == {".gitignore", "extra-ok"}


if __name__ == "__main__":
    test_user_ignore()
