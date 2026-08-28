"""Python contract tests against whisper-server.

Ports over just what's needed from ``src/audio/wav.ts`` and
``src/transcribe/client.ts`` to verify, from the HTTP client side, the
contract that the real ``whisper-server`` binary exposes — a layer a frontend
test in jsdom can't structurally reach. See ``tests-integration/README.md``.
"""

from whisper_contract.client import (
    EDGE_MARKERS,
    TranscribeHttpError,
    TranscribeResult,
    server_alive,
    transcribe,
)
from whisper_contract.wav import WavHeader, encode_wav16, parse_wav_header

__all__ = [
    "EDGE_MARKERS",
    "TranscribeHttpError",
    "TranscribeResult",
    "WavHeader",
    "encode_wav16",
    "parse_wav_header",
    "server_alive",
    "transcribe",
]
