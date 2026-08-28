/**
 * Unit tests for `audio/pcm-capture.worklet.ts`. The module runs in
 * AudioWorkletGlobalScope: `registerProcessor` and `AudioWorkletProcessor`
 * don't exist in jsdom, so they're stubbed as globals BEFORE a dynamic
 * import (with `vi.resetModules()`, otherwise the module would stay the one
 * cached from the first run and wouldn't see the stubs). Once the registered
 * constructor is obtained, each test creates its own instance: internal
 * state (buffer, fill) is per-instance, so there's no need to re-import the
 * module for every test. Reference: README §8, `audio/pcm-capture.worklet.ts`.
 */
import { describe, expect, it, vi } from 'vitest';

class FakePort {
  readonly postMessage = vi.fn<(data: unknown) => void>();
}

/** Minimal base for AudioWorkletProcessor: exposes only `port`, matching the source's local type. */
class FakeAudioWorkletProcessorBase {
  readonly port = new FakePort();
}

interface ProcessorInstance {
  readonly port: FakePort;
  process(inputs: Float32Array[][]): boolean;
}

type ProcessorCtor = new () => ProcessorInstance;

async function loadProcessor(): Promise<{
  registerProcessor: ReturnType<typeof vi.fn<(name: string, ctor: ProcessorCtor) => void>>;
  Ctor: ProcessorCtor;
}> {
  const registerProcessor = vi.fn<(name: string, ctor: ProcessorCtor) => void>();
  vi.stubGlobal('registerProcessor', registerProcessor);
  vi.stubGlobal('AudioWorkletProcessor', FakeAudioWorkletProcessorBase);

  vi.resetModules();
  await import('../../src/audio/pcm-capture.worklet');

  const call = registerProcessor.mock.calls[0];
  if (!call) throw new Error('registerProcessor was not called');
  return { registerProcessor, Ctor: call[1] };
}

/** Float32Array of `len` samples, each valued at its global index (start + i): useful for checking exact order/content. */
function fillIdx(start: number, len: number): Float32Array {
  const arr = new Float32Array(len);
  for (let i = 0; i < len; i++) arr[i] = start + i;
  return arr;
}

describe('processor registration', () => {
  it("registers 'pcm-capture' exactly once, with the class constructor", async () => {
    const { registerProcessor, Ctor } = await loadProcessor();

    expect(registerProcessor).toHaveBeenCalledTimes(1);
    expect(registerProcessor).toHaveBeenCalledWith('pcm-capture', Ctor);
  });
});

describe('process()', () => {
  it('always returns true, including when there is no input channel at all', async () => {
    const { Ctor } = await loadProcessor();
    const p = new Ctor();

    expect(p.process([[new Float32Array(4)]])).toBe(true);
    expect(p.process([])).toBe(true);
  });

  it('without inputs[0][0] (empty array or empty first input) posts nothing but returns true', async () => {
    const { Ctor } = await loadProcessor();
    const p = new Ctor();

    expect(p.process([])).toBe(true);
    expect(p.port.postMessage).not.toHaveBeenCalled();

    expect(p.process([[]])).toBe(true);
    expect(p.port.postMessage).not.toHaveBeenCalled();
  });

  it('accumulates 8 blocks of 128 samples and posts a 1024 chunk only after the eighth', async () => {
    const { Ctor } = await loadProcessor();
    const p = new Ctor();

    for (let b = 0; b < 8; b++) {
      const block = fillIdx(b * 128, 128);
      p.process([[block]]);
      if (b < 7) {
        expect(p.port.postMessage).not.toHaveBeenCalled();
      }
    }

    expect(p.port.postMessage).toHaveBeenCalledTimes(1);
    const posted = p.port.postMessage.mock.calls[0]![0] as Float32Array;
    expect(posted).toBeInstanceOf(Float32Array);
    expect(posted.length).toBe(1024);
    expect(posted).toEqual(fillIdx(0, 1024));
  });

  it('a block that crosses the chunk boundary posts the correct chunk and keeps the remainder for the next one', async () => {
    const { Ctor } = await loadProcessor();
    const p = new Ctor();

    p.process([[fillIdx(0, 1000)]]);
    expect(p.port.postMessage).not.toHaveBeenCalled();

    p.process([[fillIdx(1000, 100)]]);
    expect(p.port.postMessage).toHaveBeenCalledTimes(1);
    const firstPosted = p.port.postMessage.mock.calls[0]![0] as Float32Array;
    expect(firstPosted).toEqual(fillIdx(0, 1024));

    // 1100 - 1024 = 76 samples remain buffered; 948 more are needed for the next chunk.
    p.process([[fillIdx(1100, 948)]]);
    expect(p.port.postMessage).toHaveBeenCalledTimes(2);
    const secondPosted = p.port.postMessage.mock.calls[1]![0] as Float32Array;
    expect(secondPosted).toEqual(fillIdx(1024, 1024));
  });

  it('the posted array is a copy: reusing the internal buffer does not alter it', async () => {
    const { Ctor } = await loadProcessor();
    const p = new Ctor();

    p.process([[fillIdx(0, 1024)]]);
    const posted = p.port.postMessage.mock.calls[0]![0] as Float32Array;
    const snapshot = Array.from(posted);

    // Values out of range for the first chunk: if the buffer were shared
    // (no copy), they'd show up in the already-posted array too.
    p.process([[fillIdx(9000, 500)]]);

    expect(Array.from(posted)).toEqual(snapshot);
  });
});
