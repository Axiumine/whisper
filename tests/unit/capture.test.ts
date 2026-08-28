/**
 * Unit tests for `audio/capture.ts`: exact constraints passed to getUserMedia,
 * building the AudioContext at 16 kHz (with a warning when the browser
 * ignores it), wiring the Web Audio graph, forwarding PCM frames, `stop()`
 * idempotency, and resource cleanup on every error path. Reference:
 * README §8, `audio/capture.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { startCapture, TARGET_SAMPLE_RATE } from '../../src/audio/capture';
import { FakeAudioContext, FakeMediaStream, installMediaDevices, installWebAudio } from '../setup/fakes';

describe('TARGET_SAMPLE_RATE', () => {
  it('is exactly 16000 (Whisper native)', () => {
    expect(TARGET_SAMPLE_RATE).toBe(16000);
  });
});

describe('getUserMedia constraints', () => {
  it('sets deviceId {exact} when provided, undefined when missing or empty', async () => {
    installWebAudio();
    const media = installMediaDevices()!;

    await startCapture({ onFrames: vi.fn(), deviceId: 'device-123' });
    await startCapture({ onFrames: vi.fn() });
    await startCapture({ onFrames: vi.fn(), deviceId: '' });

    const calls = media.getUserMedia.mock.calls;
    expect(calls).toHaveLength(3);

    expect(calls[0]![0]).toStrictEqual({
      audio: {
        deviceId: { exact: 'device-123' },
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(calls[1]![0]).toStrictEqual({
      audio: {
        deviceId: undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(calls[2]![0]).toStrictEqual({
      audio: {
        deviceId: undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  });
});

describe('AudioContext construction', () => {
  it('calls new AudioContext({ sampleRate: 16000 })', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();

    await startCapture({ onFrames: vi.fn() });

    expect(webAudio.contexts).toHaveLength(1);
    expect(webAudio.contexts[0]!.requestedOptions).toStrictEqual({ sampleRate: 16000 });
  });

  it('warns when the actual sample rate differs from the target, and reports the real one', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installWebAudio({ actualSampleRate: 44100 });
    installMediaDevices();

    const handle = await startCapture({ onFrames: vi.fn() });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(handle.sampleRate).toBe(44100);
  });

  it('does not warn when the actual sample rate matches the target', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installWebAudio({ actualSampleRate: 16000 });
    installMediaDevices();

    const handle = await startCapture({ onFrames: vi.fn() });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(handle.sampleRate).toBe(16000);
  });
});

describe('worklet URL', () => {
  it('in development (DEV=true) uses new URL(pcm-capture.worklet.ts, import.meta.url)', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();

    await startCapture({ onFrames: vi.fn() });

    const ctx = webAudio.contexts[0]!;
    expect(ctx.addModule).toHaveBeenCalledTimes(1);
    const urlArg = ctx.addModule.mock.calls[0]![0];
    expect(urlArg).toBeInstanceOf(URL);
    expect((urlArg as URL).href.endsWith('pcm-capture.worklet.ts')).toBe(true);
  });

  it('in production (DEV=false) uses the built chunk URL (?worker&url)', async () => {
    vi.stubEnv('DEV', false);
    const webAudio = installWebAudio();
    installMediaDevices();

    await startCapture({ onFrames: vi.fn() });

    const ctx = webAudio.contexts[0]!;
    expect(ctx.addModule).toHaveBeenCalledTimes(1);
    expect(ctx.addModule.mock.calls[0]![0]).toBe('/assets/pcm-capture.worklet-BUILT.js');
  });
});

describe('Web Audio graph', () => {
  it('wires source -> worklet -> gain(0) -> destination, never worklet -> destination', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();

    await startCapture({ onFrames: vi.fn() });

    const ctx = webAudio.contexts[0]!;
    const source = ctx.sources[0]!;
    const worklet = webAudio.worklet()!;
    const gain = ctx.gains[0]!;

    expect(worklet.processorName).toBe('pcm-capture');

    expect(source.connect).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(worklet);

    expect(worklet.connect).toHaveBeenCalledTimes(1);
    expect(worklet.connect).toHaveBeenCalledWith(gain);

    expect(gain.connect).toHaveBeenCalledTimes(1);
    expect(gain.connect).toHaveBeenCalledWith(ctx.destination);

    expect(gain.gain.value).toBe(0);
  });

  it('waits for ctx.resume() before returning the handle', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();

    await startCapture({ onFrames: vi.fn() });

    const ctx = webAudio.contexts[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe('running');
  });
});

describe('port.onmessage -> onFrames/onLevel', () => {
  it('forwards the exact chunk to onFrames and the exact RMS to onLevel', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();
    const onFrames = vi.fn();
    const onLevel = vi.fn();

    await startCapture({ onFrames, onLevel });

    const worklet = webAudio.worklet()!;
    // sumSquares = 0^2+0^2+3^2+4^2 = 25; rms = sqrt(25/4) = sqrt(6.25) = exactly 2.5.
    const pcm = new Float32Array([0, 0, 3, 4]);
    worklet.port.emit(pcm);

    expect(onFrames).toHaveBeenCalledTimes(1);
    expect(onFrames.mock.calls[0]![0]).toBe(pcm);

    expect(onLevel).toHaveBeenCalledTimes(1);
    expect(onLevel).toHaveBeenCalledWith(2.5);
  });

  it('an empty chunk produces rms 0', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();
    const onLevel = vi.fn();

    await startCapture({ onFrames: vi.fn(), onLevel });

    const worklet = webAudio.worklet()!;
    worklet.port.emit(new Float32Array(0));

    expect(onLevel).toHaveBeenCalledTimes(1);
    expect(onLevel).toHaveBeenCalledWith(0);
  });

  it('without onLevel it does not throw and onFrames is still called', async () => {
    const webAudio = installWebAudio();
    installMediaDevices();
    const onFrames = vi.fn();

    await startCapture({ onFrames });

    const worklet = webAudio.worklet()!;
    expect(() => worklet.port.emit(new Float32Array([1, 2, 3]))).not.toThrow();
    expect(onFrames).toHaveBeenCalledTimes(1);
  });
});

describe('stop()', () => {
  it('is idempotent: disconnects the nodes, closes the context, and stops the tracks only once', async () => {
    const webAudio = installWebAudio();
    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });

    const handle = await startCapture({ onFrames: vi.fn() });

    const ctx = webAudio.contexts[0]!;
    const source = ctx.sources[0]!;
    const worklet = webAudio.worklet()!;
    const gain = ctx.gains[0]!;

    await handle.stop();

    expect(worklet.port.onmessage).toBeNull();
    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(worklet.disconnect).toHaveBeenCalledTimes(1);
    expect(gain.disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }

    await handle.stop();

    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(worklet.disconnect).toHaveBeenCalledTimes(1);
    expect(gain.disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });
});

describe('error paths after getUserMedia', () => {
  it('if addModule fails, it closes the context, stops the tracks, and rethrows the original error', async () => {
    const addModuleError = new Error('addmodule-fail');
    const webAudio = installWebAudio({ addModuleError });
    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });

    await expect(startCapture({ onFrames: vi.fn() })).rejects.toBe(addModuleError);

    const ctx = webAudio.contexts[0]!;
    expect(ctx.close).toHaveBeenCalledTimes(1);
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('if resume fails, it closes the context after awaiting it, stops the tracks, and rethrows the original error', async () => {
    const resumeError = new Error('resume-fail');
    const webAudio = installWebAudio({ resumeError });
    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });

    await expect(startCapture({ onFrames: vi.fn() })).rejects.toBe(resumeError);

    const ctx = webAudio.contexts[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
    // resume() is genuinely awaited: close() only starts after resume has rejected.
    expect(ctx.resume.mock.invocationCallOrder[0]!).toBeLessThan(ctx.close.mock.invocationCallOrder[0]!);
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('if the AudioContext constructor throws, it still stops the tracks and never calls close()', async () => {
    const constructorError = new Error('ctx-construct-fail');
    installWebAudio();
    class ThrowingAudioContext extends FakeAudioContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        throw constructorError;
      }
    }
    vi.stubGlobal('AudioContext', ThrowingAudioContext);

    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });

    await expect(startCapture({ onFrames: vi.fn() })).rejects.toBe(constructorError);

    // An instance was actually constructed (to reach the throw), but the
    // `ctx` variable inside startCapture never received it: close() on the
    // real object is never invoked.
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.close).not.toHaveBeenCalled();
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });

  it('if ctx exists but is already "closed" by the time cleanup runs, it does not call close() again', async () => {
    const addModuleError = new Error('addmodule-fail');
    installWebAudio({ addModuleError });
    // Real context (not null/undefined) but already in the 'closed' state
    // before the catch's cleanup runs: this distinguishes the "ctx exists
    // and isn't closed" branch (already covered above, where close() gets
    // called) from the "ctx exists and is already closed" branch (close()
    // must not be called again).
    class AlreadyClosedAudioContext extends FakeAudioContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        this.state = 'closed';
      }
    }
    vi.stubGlobal('AudioContext', AlreadyClosedAudioContext);

    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });

    await expect(startCapture({ onFrames: vi.fn() })).rejects.toBe(addModuleError);

    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.state).toBe('closed');
    expect(ctx.close).not.toHaveBeenCalled();
    for (const track of stream.tracks) {
      expect(track.stop).toHaveBeenCalledTimes(1);
    }
  });
});
