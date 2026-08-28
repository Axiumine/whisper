/**
 * Captures audio from the microphone: getUserMedia -> AudioContext at 16 kHz -> AudioWorkletNode.
 * No connection to ctx.destination (that would cause echo in headphones).
 */

// In dev the worklet loads via `new URL('./pcm-capture.worklet.ts', import.meta.url)`:
// Vite serves the file already transpiled, with no injected imports (the
// AudioWorkletGlobalScope isn't a reliable place for static imports). In a build that
// form would emit raw TypeScript, so the chunk compiled by `?worker&url` is used instead.
import builtWorkletUrl from './pcm-capture.worklet.ts?worker&url';

import type { CaptureOptions, Capture } from '../types';

export type { CaptureOptions, Capture };

/** Target sample rate requested from the AudioContext; the browser resamples the source. */
export const TARGET_SAMPLE_RATE = 16000;

const WORKLET_PROCESSOR_NAME = 'pcm-capture';

/** Starts microphone capture and returns a handle with an idempotent `stop()`. */
export async function startCapture(opts: CaptureOptions): Promise<Capture> {
  const constraints: MediaStreamConstraints = {
    audio: {
      deviceId: opts.deviceId ? { exact: opts.deviceId } : undefined,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  };

  const stream = await navigator.mediaDevices.getUserMedia(constraints);

  let ctx: AudioContext | undefined;
  try {
    ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });

    if (ctx.sampleRate !== TARGET_SAMPLE_RATE) {
      console.warn(
        `AudioContext: actual sample rate ${ctx.sampleRate} Hz differs from the target ${TARGET_SAMPLE_RATE} Hz; fallback resampling is the caller's responsibility (resampleLinear).`
      );
    }

    const workletUrl = import.meta.env.DEV
      ? new URL('./pcm-capture.worklet.ts', import.meta.url)
      : builtWorkletUrl;
    await ctx.audioWorklet.addModule(workletUrl);

    const source = ctx.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME);

    // The worklet must not connect to ctx.destination (no echo in headphones). On
    // Chrome, though, an AudioWorkletNode with no connected output can still stop
    // being processed: it's kept alive by routing it through a zero-gain GainNode
    // toward destination — inaudible, but enough to keep the graph active.
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;

    source.connect(worklet);
    worklet.connect(silentSink);
    silentSink.connect(ctx.destination);

    worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      const pcm = ev.data;
      opts.onFrames(pcm);
      if (opts.onLevel) {
        let sumSquares = 0;
        for (let i = 0; i < pcm.length; i++) {
          const s = pcm[i]!;
          sumSquares += s * s;
        }
        const rms = pcm.length > 0 ? Math.sqrt(sumSquares / pcm.length) : 0;
        opts.onLevel(rms);
      }
    };

    await ctx.resume();

    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      worklet.port.onmessage = null;
      source.disconnect();
      worklet.disconnect();
      silentSink.disconnect();
      await ctx!.close();
      stream.getTracks().forEach((t) => t.stop());
    };

    return {
      stop,
      get sampleRate() {
        return ctx!.sampleRate;
      },
    };
  } catch (err) {
    // No orphaned resources: if anything after getUserMedia fails, the context
    // (if created) is closed and the stream's tracks are stopped regardless.
    if (ctx && ctx.state !== 'closed') {
      await ctx.close();
    }
    stream.getTracks().forEach((t) => t.stop());
    throw err;
  }
}
