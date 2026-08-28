"""Python port of ``src/audio/wav.ts::encodeWav16`` — the cross-language oracle
used by the contract tests to prove that the binary layout the TypeScript
frontend produces and the one this suite builds by hand are the same thing.

Same canonical 44-byte RIFF/WAVE header (mono, 16-bit PCM), same clamping to
``[-1, 1]``, and the same truncation toward zero as ``(s * 0x7fff) | 0`` in JS:
``int()`` on a float in Python also truncates toward zero (equivalent to the C
cast ``(int)x``), so the per-sample computation is bit-for-bit identical for
every value in the range handled here.
"""

from __future__ import annotations

import struct
from collections.abc import Sequence
from dataclasses import dataclass

# "<" = little-endian, no padding — the same byte order that DataView.setUint32(...,
# true) enforces on the TypeScript side.
_HEADER_STRUCT = struct.Struct("<4sI4s4sIHHIIHH4sI")

_NUM_CHANNELS = 1
_BITS_PER_SAMPLE = 16
_BYTES_PER_SAMPLE = _BITS_PER_SAMPLE // 8
_MAX_SAMPLE = 0x7FFF


def _clamp_sample(sample: float) -> int:
    """Same clamp as wav.ts: ``Math.max(-1, Math.min(1, s)) * 0x7fff | 0``."""
    clamped = max(-1.0, min(1.0, sample))
    return int(clamped * _MAX_SAMPLE)


def encode_wav16(pcm: Sequence[float], sample_rate: int) -> bytes:
    """Encode a float PCM buffer (mono, ``[-1, 1]``) into 16-bit WAV.

    Canonical 44-byte RIFF/WAVE header followed by signed little-endian
    samples — byte for byte what ``encodeWav16`` produces in
    ``src/audio/wav.ts``.
    """
    block_align = _NUM_CHANNELS * _BYTES_PER_SAMPLE
    byte_rate = sample_rate * block_align
    data_size = len(pcm) * _BYTES_PER_SAMPLE

    header = _HEADER_STRUCT.pack(
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,  # subchunk1Size (PCM)
        1,  # audioFormat = 1 (PCM)
        _NUM_CHANNELS,
        sample_rate,
        byte_rate,
        block_align,
        _BITS_PER_SAMPLE,
        b"data",
        data_size,
    )
    samples = struct.pack(f"<{len(pcm)}h", *(_clamp_sample(s) for s in pcm))
    return header + samples


@dataclass(frozen=True, slots=True)
class WavHeader:
    """Fields of a RIFF/WAVE header, as returned by ``parse_wav_header``."""

    chunk_size: int
    num_channels: int
    sample_rate: int
    byte_rate: int
    block_align: int
    bits_per_sample: int
    data_size: int


def parse_wav_header(data: bytes) -> WavHeader:
    """Read and validate the 44 header bytes produced by ``encode_wav16``.

    Raises ``ValueError`` if the shape isn't the canonical mono 16-bit
    RIFF/WAVE PCM one — so a test can demonstrate both the valid path (round
    trip) and the rejection paths, without needing a second parser.
    """
    if len(data) < _HEADER_STRUCT.size:
        msg = f"header too short: {len(data)} bytes, need at least {_HEADER_STRUCT.size}"
        raise ValueError(msg)

    (
        chunk_id,
        chunk_size,
        riff_format,
        subchunk1_id,
        subchunk1_size,
        audio_format,
        num_channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        subchunk2_id,
        subchunk2_size,
    ) = _HEADER_STRUCT.unpack_from(data, 0)

    if chunk_id != b"RIFF" or riff_format != b"WAVE":
        msg = f"not a RIFF/WAVE file: chunk_id={chunk_id!r} format={riff_format!r}"
        raise ValueError(msg)
    if subchunk1_id != b"fmt " or subchunk1_size != 16 or audio_format != 1:
        msg = (
            f"unexpected fmt subchunk: id={subchunk1_id!r} "
            f"size={subchunk1_size} audio_format={audio_format}"
        )
        raise ValueError(msg)
    if subchunk2_id != b"data":
        msg = f"unexpected data subchunk: id={subchunk2_id!r}"
        raise ValueError(msg)

    return WavHeader(
        chunk_size=chunk_size,
        num_channels=num_channels,
        sample_rate=sample_rate,
        byte_rate=byte_rate,
        block_align=block_align,
        bits_per_sample=bits_per_sample,
        data_size=subchunk2_size,
    )
