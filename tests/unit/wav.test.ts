import { describe, expect, it, vi } from 'vitest';
import { encodeWav16 } from '../../src/audio/wav';

/**
 * Reads an ASCII string from a DataView — used to check the header's magic
 * numbers without repeating `String.fromCharCode` everywhere.
 */
function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

describe('encodeWav16', () => {
  it('writes a canonical 44-byte RIFF/WAVE header, field by field', async () => {
    const pcm = new Float32Array([0, 1, -1]);
    const blob = encodeWav16(pcm, 16000);
    const view = new DataView(await blob.arrayBuffer());

    const dataSize = pcm.length * 2;

    expect(readAscii(view, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + dataSize);
    expect(readAscii(view, 8, 4)).toBe('WAVE');

    expect(readAscii(view, 12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16); // Subchunk1Size (PCM)
    expect(view.getUint16(20, true)).toBe(1); // audioFormat = PCM
    expect(view.getUint16(22, true)).toBe(1); // numChannels
    expect(view.getUint32(24, true)).toBe(16000); // sampleRate
    expect(view.getUint32(28, true)).toBe(16000 * 2); // byteRate
    expect(view.getUint16(32, true)).toBe(2); // blockAlign
    expect(view.getUint16(34, true)).toBe(16); // bitsPerSample

    expect(readAscii(view, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(dataSize);
  });

  it('writes multi-byte fields little-endian, not big-endian', async () => {
    // sampleRate = 16000 = 0x00003E80. Read little-endian it comes back
    // 16000; read big-endian (byte-swapped) it comes back a different
    // number — if the encoder wrote in the wrong order this test would
    // catch it immediately.
    const pcm = new Float32Array([0]);
    const blob = encodeWav16(pcm, 16000);
    const view = new DataView(await blob.arrayBuffer());

    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(24, false)).not.toBe(16000);
  });

  it('sets the Blob type and size correctly', () => {
    const pcm = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const blob = encodeWav16(pcm, 16000);

    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 2 * pcm.length);
  });

  it('converts float samples to int16 with the exact expected values', async () => {
    // 0.5 and -0.5 exercise the truncation-toward-zero of `| 0`:
    // 0.5 * 0x7fff = 16383.5 -> 16383 (not rounded up to 16384);
    // -0.5 * 0x7fff = -16383.5 -> -16383 (not -16384, nor -16383 by rounding).
    const pcm = new Float32Array([0, 1, -1, 2, -2, 0.5, -0.5]);
    const blob = encodeWav16(pcm, 16000);
    const view = new DataView(await blob.arrayBuffer());

    const expected = [0, 32767, -32767, 32767, -32767, 16383, -16383];
    expected.forEach((value, i) => {
      expect(view.getInt16(44 + i * 2, true)).toBe(value);
    });
  });

  it('produces a 44-byte blob with dataSize and ChunkSize at zero for an empty buffer', async () => {
    const blob = encodeWav16(new Float32Array(0), 16000);
    expect(blob.size).toBe(44);

    const view = new DataView(await blob.arrayBuffer());
    expect(view.getUint32(4, true)).toBe(36);
    expect(view.getUint32(40, true)).toBe(0);
  });

  it('writes the full 44-byte header as an exact byte-for-byte sequence', async () => {
    // Pins the whole header as a known byte sequence, not just the 4 magic
    // numbers: this also covers the byte right after each ASCII string
    // written by writeAscii (offset 4, 12, 16, 40), which a one-byte
    // overrun (`i <= text.length` instead of `i < text.length`) would
    // corrupt.
    const pcm = new Float32Array([0, 1, -1]);
    const blob = encodeWav16(pcm, 16000);
    const view = new DataView(await blob.arrayBuffer());

    const header: number[] = [];
    for (let i = 0; i < 44; i++) header.push(view.getUint8(i));

    expect(header).toEqual([
      // 'RIFF'
      0x52, 0x49, 0x46, 0x46,
      // ChunkSize = 36 + dataSize(6) = 42, little-endian
      0x2a, 0x00, 0x00, 0x00,
      // 'WAVE'
      0x57, 0x41, 0x56, 0x45,
      // 'fmt '
      0x66, 0x6d, 0x74, 0x20,
      // Subchunk1Size = 16
      0x10, 0x00, 0x00, 0x00,
      // AudioFormat = 1 (PCM)
      0x01, 0x00,
      // NumChannels = 1
      0x01, 0x00,
      // SampleRate = 16000
      0x80, 0x3e, 0x00, 0x00,
      // ByteRate = 16000 * 2 = 32000
      0x00, 0x7d, 0x00, 0x00,
      // BlockAlign = 2
      0x02, 0x00,
      // BitsPerSample = 16
      0x10, 0x00,
      // 'data'
      0x64, 0x61, 0x74, 0x61,
      // Subchunk2Size = dataSize = 6
      0x06, 0x00, 0x00, 0x00,
    ]);
  });

  it('writes a sampleRate other than 16000 into the header without resampling', async () => {
    const pcm = new Float32Array([0, 1]);
    const blob = encodeWav16(pcm, 48000);
    const view = new DataView(await blob.arrayBuffer());

    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(28, true)).toBe(48000 * 2); // byteRate follows the sampleRate passed in
    // the data length stays tied to the number of input samples, not the
    // sample rate: the encoder does not resample.
    expect(view.getUint32(40, true)).toBe(pcm.length * 2);
    expect(blob.size).toBe(44 + pcm.length * 2);
  });

  it('keeps sample order: sample i lands at byte 44 + 2i', async () => {
    const pcm = new Float32Array([-1, -0.5, 0, 0.5, 1]);
    const blob = encodeWav16(pcm, 16000);
    const view = new DataView(await blob.arrayBuffer());

    const expected = [-32767, -16383, 0, 16383, 32767];
    expected.forEach((value, i) => {
      expect(view.getInt16(44 + i * 2, true)).toBe(value);
    });
  });
});

describe('writeAscii', () => {
  it('the header ASCII fields write exactly the text bytes, not one more', async () => {
    // Every ASCII field is followed by a field that would overwrite it: one
    // byte too many (an off-by-one in the loop) would vanish from the final
    // Blob without a trace. So this counts the writes, not the outcome.
    const setUint8 = vi.spyOn(DataView.prototype, 'setUint8');
    encodeWav16(new Float32Array([0]), 16000);
    const offsets = setUint8.mock.calls.map((call) => call[0]);
    setUint8.mockRestore();

    // 'RIFF'@0, 'WAVE'@8, 'fmt '@12, 'data'@36: four bytes each, nothing else.
    expect(offsets).toEqual([0, 1, 2, 3, 8, 9, 10, 11, 12, 13, 14, 15, 36, 37, 38, 39]);
  });
});
