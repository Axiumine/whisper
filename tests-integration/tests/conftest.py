"""Fixtures shared by the contract tests.

Per the user's explicit decision, tests marked ``live`` are NEVER skipped when
whisper-server doesn't respond: they fail, loudly, with the exact command to
start it. A skip here would be indistinguishable from "green because there
was nothing to verify" — the opposite of what this suite must demonstrate.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
import requests

#: Defaults to http://127.0.0.1:8081; overridable to point at another
#: instance (different port, another machine). See vite.config.ts / CLAUDE.md
#: for the only other copy of this port number in the repo.
_DEFAULT_SERVER_URL = "http://127.0.0.1:8081"

#: Real speech sample used by the `live` tests. Machine-specific path — not
#: copied into the repo (tests-integration/README.md, "Environment
#: variables" section) — hence overridable. 16 kHz mono, as the contract
#: requires.
_DEFAULT_SAMPLE_WAV = "/path/to/workdir/whisper.cpp/samples/jfk.wav"

#: Command that starts whisper-server — repeated in the
#: failure message so whoever reads the test output finds it without having
#: to open the README.
START_SERVER_COMMAND = (
    "cd /path/to/workdir/whisper.cpp && "
    "./build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 16 --port 8081"
)


@pytest.fixture(scope="session")
def server_url() -> str:
    """Base URL of whisper-server, from ``WHISPER_SERVER_URL`` or the local default."""
    return os.environ.get("WHISPER_SERVER_URL", _DEFAULT_SERVER_URL).rstrip("/")


@pytest.fixture(scope="session")
def sample_wav_path() -> str:
    """Path to a real 16 kHz mono speech WAV, for the `live` tests.

    Fails (doesn't skip) if the file doesn't exist: a `live` test without a
    sample isn't a test that passes for lack of work — it's a test that
    couldn't run.
    """
    path = os.environ.get("WHISPER_SAMPLE_WAV", _DEFAULT_SAMPLE_WAV)
    if not Path(path).is_file():
        pytest.fail(
            f"speech sample missing: {path!r} does not exist on this machine.\n"
            "Set WHISPER_SAMPLE_WAV to point at a 16 kHz mono WAV of real speech "
            "(here it's whisper.cpp/samples/jfk.wav).",
            pytrace=False,
        )
    return path


@pytest.fixture(scope="session")
def _server_reachable(server_url: str) -> None:
    """Required only by the `live` tests: fails the whole session if the server is down.

    Session-scoped, not function-scoped, so the probe runs just once: with the
    server down, every `live` test would fail on this same fixture anyway, but
    there's no point repeating a failed GET for each one.
    """
    try:
        requests.get(f"{server_url}/", timeout=3)
    except requests.RequestException as exc:
        pytest.fail(
            f"whisper-server unreachable at {server_url} ({exc}).\n\n"
            "Start it with:\n\n"
            f"    {START_SERVER_COMMAND}\n\n"
            "(or point WHISPER_SERVER_URL at an instance already running elsewhere).",
            pytrace=False,
        )
