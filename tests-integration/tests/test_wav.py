"""Unit tests for `whisper_contract.wav` — no server involved.

Equivalence with the TypeScript port (`src/audio/wav.ts::encodeWav16`) is
demonstrated two ways: a header built by hand with `struct.pack`, independent
of `encode_wav16` (so a bug in the encoder could never self-confirm), and a
WAV fixture committed to the repo that pins the output byte-for-byte against
a future regression.
"""

from __future__ import annotations

import math
import struct
from pathlib import Path

import pytest

from whisper_contract.wav import encode_wav16, parse_wav_header

_FIXTURE_PATH = Path(__file__).parent / "fixtures" / "golden-440hz-16k.wav"

_TONE_SAMPLE_RATE = 16000
_TONE_FREQ_HZ = 440
_TONE_DURATION_S = 0.1
_TONE_AMPLITUDE = 0.5


def _tone_pcm() -> list[float]:
    """Deterministic 440 Hz tone, the same formula used to generate the fixture."""
    n = int(_TONE_SAMPLE_RATE * _TONE_DURATION_S)
    return [
        _TONE_AMPLITUDE * math.sin(2 * math.pi * _TONE_FREQ_HZ * i / _TONE_SAMPLE_RATE)
        for i in range(n)
    ]


def _hand_written_header(*, num_samples: int, sample_rate: int) -> bytes:
    """RIFF/WAVE header built from scratch, starting only from the spec in
    README.md/wav.ts — not from the `encode_wav16` implementation — so the
    comparison is a real cross-check and not a tautology.
    """
    data_size = num_samples * 2
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,  # numChannels
        sample_rate,
        sample_rate * 2,  # byteRate = sampleRate * blockAlign(2)
        2,  # blockAlign
        16,  # bitsPerSample
        b"data",
        data_size,
    )


def test_header_matches_hand_written_struct() -> None:
    pcm = [0.0, 0.5, -0.5, 1.0, -1.0]
    wav = encode_wav16(pcm, 16000)

    assert wav[:44] == _hand_written_header(num_samples=len(pcm), sample_rate=16000)
    assert len(wav) == 44 + len(pcm) * 2


def test_samples_are_little_endian_int16_with_truncation_toward_zero() -> None:
    # -0.5 * 32767 = -16383.5 -> truncates toward zero (like `| 0` in JS), not
    # rounds down: -16383, not -16384.
    pcm = [0.0, 0.5, -0.5, 1.0, -1.0]
    wav = encode_wav16(pcm, 16000)
    samples = struct.unpack_from("<5h", wav, 44)

    assert samples == (0, 16383, -16383, 32767, -32767)


def test_out_of_range_samples_are_clamped() -> None:
    wav = encode_wav16([2.0, -2.0], 16000)
    samples = struct.unpack_from("<2h", wav, 44)

    assert samples == (32767, -32767)


def test_empty_pcm_produces_header_only() -> None:
    wav = encode_wav16([], 16000)

    assert len(wav) == 44
    header = parse_wav_header(wav)
    assert header.data_size == 0


def test_encode_matches_committed_golden_fixture() -> None:
    """Regression pin: the same tone must always produce the same WAV.

    The fixture was generated once with this same function — see
    tests-integration/README.md, "Fixture" section — and exists to fail
    loudly on an accidental encoder change, not to validate its correctness
    (that's `test_header_matches_hand_written_struct`'s job).
    """
    wav = encode_wav16(_tone_pcm(), _TONE_SAMPLE_RATE)

    assert wav == _FIXTURE_PATH.read_bytes()


def test_parse_wav_header_round_trips_every_field() -> None:
    pcm = [0.1, -0.1, 0.2, -0.2]
    wav = encode_wav16(pcm, 22050)

    header = parse_wav_header(wav)

    assert header.num_channels == 1
    assert header.sample_rate == 22050
    assert header.bits_per_sample == 16
    assert header.block_align == 2
    assert header.byte_rate == 22050 * 2
    assert header.data_size == len(pcm) * 2
    assert header.chunk_size == 36 + len(pcm) * 2


def test_parse_wav_header_rejects_too_short_input() -> None:
    with pytest.raises(ValueError, match="too short"):
        parse_wav_header(b"RIFF\x00\x00\x00\x00WAVE")


def test_parse_wav_header_rejects_wrong_riff_wave_tags() -> None:
    wav = bytearray(encode_wav16([0.0], 16000))
    wav[0:4] = b"XXXX"

    with pytest.raises(ValueError, match="RIFF/WAVE"):
        parse_wav_header(bytes(wav))


def test_parse_wav_header_rejects_wrong_fmt_subchunk() -> None:
    wav = bytearray(encode_wav16([0.0], 16000))
    # audioFormat, at offset 20, little-endian uint16: 1 (PCM) -> 2 (not supported here).
    wav[20:22] = struct.pack("<H", 2)

    with pytest.raises(ValueError, match="fmt subchunk"):
        parse_wav_header(bytes(wav))


def test_parse_wav_header_rejects_wrong_data_marker() -> None:
    wav = bytearray(encode_wav16([0.0], 16000))
    wav[36:40] = b"XXXX"

    with pytest.raises(ValueError, match="data subchunk"):
        parse_wav_header(bytes(wav))
