"""Python port of ``src/transcribe/client.ts`` — the same HTTP contract with
whisper-server (same multipart fields, same liveness probe, same non-speech
marker filtering), so the contract tests can hit the real server with the
exact same payload the frontend sends.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

import requests

#: Transcription path, relative to the server's base URL (e.g. http://127.0.0.1:8081).
INFERENCE_PATH = "/inference"

#: Root path, used only to check that the server responds.
ROOT_PATH = "/"

#: Timeout for the `server_alive` probe: the server must respond quickly or it's considered down.
ALIVE_TIMEOUT_S = 3.0

#: Timeout for a single transcription — generous because real GPU inference
#: on an utterance a few seconds long can take several times that.
TRANSCRIBE_TIMEOUT_S = 60.0

# Marker that whisper-server emits on audio with no real speech (silence,
# music, noise): a single token wrapped in `[]` or `()` with no nested
# brackets, e.g. `[BLANK_AUDIO]`, `[Music]`, `(noise)`. The negated character
# classes are deliberate — with a greedy `.*`, text like
# `[BLANK_AUDIO] Hello [BLANK_AUDIO]` would get wiped out entirely, real
# speech included. Same regex as `EDGE_MARKERS` in src/transcribe/client.ts.
_MARKER_SOURCE = r"(?:\[[^\[\]]*\]|\([^()]*\))"

#: Markers at the start and end: only stripped at the edges, never mid-sentence.
#: `re.sub` replaces every non-overlapping occurrence by default, which is the
#: same behavior as the `g` flag on the JS side.
EDGE_MARKERS = re.compile(rf"^(?:\s*{_MARKER_SOURCE})+|(?:{_MARKER_SOURCE}\s*)+$")


@dataclass(frozen=True, slots=True)
class TranscribeResult:
    """Outcome of `transcribe`: just the text, already cleaned up."""

    text: str


class TranscribeHttpError(Exception):
    """HTTP error from the transcription server: exposes status and body for logging."""

    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"whisper-server responded {status}")
        self.status = status
        self.body = body


def _extract_text(payload: object) -> str:
    """Extracts the ``text`` field from the JSON response, tolerating malformed shapes."""
    if isinstance(payload, dict) and isinstance(payload.get("text"), str):
        return payload["text"]
    return ""


def transcribe(base_url: str, wav_bytes: bytes, *, language: str = "it") -> TranscribeResult:
    """Sends the WAV to whisper-server and returns the transcribed text.

    Same multipart fields as ``transcribe()`` in client.ts: ``file`` (named
    ``audio.wav``), ``temperature=0.0``, ``temperature_inc=0.2``,
    ``response_format=json``, ``language``. Text is trimmed and non-speech
    markers are stripped at the edges.
    """
    files = {"file": ("audio.wav", wav_bytes, "audio/wav")}
    data = {
        "temperature": "0.0",
        "temperature_inc": "0.2",
        "response_format": "json",
        "language": language,
    }
    response = requests.post(
        f"{base_url}{INFERENCE_PATH}", files=files, data=data, timeout=TRANSCRIBE_TIMEOUT_S
    )

    if not (200 <= response.status_code < 300):
        raise TranscribeHttpError(response.status_code, response.text)

    try:
        payload = response.json()
    except ValueError:
        payload = None

    text = EDGE_MARKERS.sub("", _extract_text(payload).strip()).strip()
    return TranscribeResult(text=text)


def server_alive(base_url: str) -> bool:
    """Checks whether whisper-server responds (any HTTP status counts as "alive")."""
    try:
        requests.get(f"{base_url}{ROOT_PATH}", timeout=ALIVE_TIMEOUT_S)
    except requests.RequestException:
        return False
    return True
