/**
 * Integration tests for the audio pipeline: microphone (fake) -> real Segmenter ->
 * real TranscribeQueue -> real client.ts -> fetch (fake). The outer boundary (Web
 * Audio, mediaDevices, fetch) is the only double; segmenter.ts, wav.ts, queue.ts,
 * and capture.ts all run their real code, exactly as in production.
 *
 * The orchestration between these modules mirrors src/main.ts's (handleFrames /
 * handleSegmentEvent), which isn't imported here: main.ts has a side effect on
 * import (it calls init() and reads the app's real DOM), so the wiring has to be
 * rebuilt in the test itself — that wiring, together with the real modules
 * underneath, is exactly what this file is about.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startCapture, TARGET_SAMPLE_RATE } from '../../src/audio/capture';
import { DEFAULT_SEGMENTER_CONFIG, Segmenter, resampleLinear } from '../../src/audio/segmenter';
import { encodeWav16 } from '../../src/audio/wav';
import { serverAlive, transcribe } from '../../src/transcribe/client';
import { TranscribeQueue } from '../../src/transcribe/queue';
import type { JobKind, QueueStats, SegmentEvent } from '../../src/types';
import {
  FakeMediaStream,
  installMediaDevices,
  installWebAudio,
  silence,
  tone,
  type FakeAudioContextOptions,
  type InstallMediaDevicesOptions,
  type WebAudioHandle,
} from '../setup/fakes';

/* ------------------------------------------------------------------------ */
/* a hand-controlled fetch: a double with explicit resolve/reject, so tests */
/* drive exactly when each HTTP request settles and with what response —    */
/* essential for the concurrency and ordering tests.                        */
/* ------------------------------------------------------------------------ */

interface FakeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}

interface PendingFetch {
  url: string;
  init: RequestInit;
  resolve: (res: FakeResponse) => void;
  reject: (err: unknown) => void;
}

function installControllableFetch(): { fetchMock: ReturnType<typeof vi.fn>; calls: PendingFetch[] } {
  const calls: PendingFetch[] = [];
  const fetchMock = vi.fn((url: string, init: RequestInit) => {
    return new Promise<FakeResponse>((resolve, reject) => {
      calls.push({ url, init, resolve, reject });
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls };
}

function okJson(body: unknown): FakeResponse {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function errText(status: number, body: string): FakeResponse {
  return {
    ok: false,
    status,
    text: async () => body,
    json: async () => {
      throw new Error('should never be called for a non-ok response');
    },
  };
}

/** Extracts the multipart file from the FormData body passed to fetch and reads its raw bytes. */
async function readWavBytes(init: RequestInit): Promise<Uint8Array> {
  const form = init.body as FormData;
  const file = form.get('file');
  expect(file).toBeInstanceOf(Blob);
  const buf = await (file as Blob).arrayBuffer();
  return new Uint8Array(buf);
}

/** Reads a canonical 44-byte WAV header and extracts the relevant fields. */
function parseWavHeader(bytes: Uint8Array): {
  riff: string;
  riffSize: number;
  wave: string;
  fmt: string;
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataTag: string;
  dataSize: number;
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, len: number): string =>
    String.fromCharCode(...bytes.slice(offset, offset + len));
  return {
    riff: ascii(0, 4),
    riffSize: view.getUint32(4, true),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    audioFormat: view.getUint16(20, true),
    numChannels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bitsPerSample: view.getUint16(34, true),
    dataTag: ascii(36, 4),
    dataSize: view.getUint32(40, true),
  };
}

/* ------------------------------------------------------------------------ */
/* harness: rebuilds main.ts's wiring using the real modules                */
/* ------------------------------------------------------------------------ */

interface Harness {
  web: WebAudioHandle;
  queue: TranscribeQueue;
  segmenter: Segmenter;
  finals: string[];
  interims: string[];
  errors: Array<{ err: unknown; kind: JobKind }>;
  latencies: Array<{ ms: number; kind: JobKind }>;
  stats: QueueStats[];
  stop: () => Promise<void>;
  /** Injects a PCM chunk as if it came from the real worklet. */
  feed: (pcm: Float32Array) => void;
}

async function setupPipeline(
  opts: {
    webAudio?: FakeAudioContextOptions;
    media?: InstallMediaDevicesOptions;
    deviceId?: string;
    onStats?: (stats: QueueStats) => void;
  } = {},
): Promise<Harness> {
  installMediaDevices(opts.media ?? {});
  const web = installWebAudio(opts.webAudio ?? {});

  const finals: string[] = [];
  const interims: string[] = [];
  const errors: Array<{ err: unknown; kind: JobKind }> = [];
  const latencies: Array<{ ms: number; kind: JobKind }> = [];
  const stats: QueueStats[] = [];

  const queue = new TranscribeQueue({
    transcribe,
    onFinal: (text) => finals.push(text),
    onInterim: (text) => interims.push(text),
    onError: (err, kind) => errors.push({ err, kind }),
    onLatency: (ms, kind) => latencies.push({ ms, kind }),
    onStats: (s) => {
      stats.push(s);
      opts.onStats?.(s);
    },
  });

  function handleSegmentEvent(ev: SegmentEvent): void {
    const wav = encodeWav16(ev.pcm, DEFAULT_SEGMENTER_CONFIG.sampleRate);
    queue.enqueue(ev.kind, wav);
  }

  const segmenter = new Segmenter(DEFAULT_SEGMENTER_CONFIG, handleSegmentEvent);

  // Wiring identical to main.ts::handleFrames: if the context isn't actually at
  // 16 kHz, the caller is on the hook for the fallback resampling (README §9).
  function handleFrames(pcm: Float32Array): void {
    const rate = capture.sampleRate;
    const frame = rate === TARGET_SAMPLE_RATE ? pcm : resampleLinear(pcm, rate, TARGET_SAMPLE_RATE);
    segmenter.push(frame);
  }

  const capture = await startCapture({
    deviceId: opts.deviceId,
    onFrames: handleFrames,
  });

  return {
    web,
    queue,
    segmenter,
    finals,
    interims,
    errors,
    latencies,
    stats,
    stop: () => capture.stop(),
    feed: (pcm) => web.worklet()!.port.emit(pcm),
  };
}

beforeEach(() => {
  // Test 6 deliberately exercises the "sample rate other than 16 kHz" branch, which
  // logs a warning; it must not clutter the output of tests that aren't about it.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------------ */
/* constants derived from the default config                                */
/* (16000/0.01/700/400/10000/300/1500), written as LITERALS rather than     */
/* recomputed from DEFAULT_SEGMENTER_CONFIG: if someone changes one of      */
/* these numbers in segmenter.ts, these tests must notice, not silently     */
/* follow along.                                                            */
/* ------------------------------------------------------------------------ */
const HANGOVER_SAMPLES = 11200; // 700 ms @ 16 kHz
const MIN_UTTERANCE_SAMPLES = 6400; // 400 ms @ 16 kHz
const MAX_UTTERANCE_SAMPLES = 160000; // 10000 ms @ 16 kHz
const PRE_ROLL_SAMPLES = 4800; // 300 ms @ 16 kHz
const INTERIM_SAMPLES = 24000; // 1500 ms @ 16 kHz
const MAX_SPLIT_BACKTRACK_SAMPLES = 24000; // min(1500ms@16kHz, floor(160000/4))

describe('audio pipeline: silence', () => {
  it('generates no HTTP request during silence', async () => {
    const { fetchMock } = installControllableFetch();
    const h = await setupPipeline();

    // 3 seconds of below-threshold silence, fed in chunks (as the real worklet would)
    for (let i = 0; i < 12; i++) h.feed(silence(4000));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.finals).toEqual([]);
    expect(h.interims).toEqual([]);
    expect(h.queue.pending).toBe(0);
    expect(h.queue.inFlight).toBe(0);

    await h.stop();
  });

  it('noise just below threshold (0.009999) stays silence: nothing fires', async () => {
    const { fetchMock } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(5000, 0.009999));

    expect(fetchMock).not.toHaveBeenCalled();
    await h.stop();
  });

  it('an empty PCM chunk from the worklet is ignored (no event, no crash)', async () => {
    const { fetchMock } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(new Float32Array(0));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.segmenter.speaking).toBe(false);
    await h.stop();
  });
});

describe('audio pipeline: complete utterance and WAV', () => {
  it('produces exactly one final, with a 16 kHz WAV and the right sample count (pre-roll included)', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    // pre-onset silence > preRollMs: the ring fills up completely (it only keeps
    // the last PRE_ROLL_SAMPLES, the rest is lost by design)
    h.feed(silence(8000));
    // speech: above minUtteranceMs
    h.feed(tone(8000, 0.5));
    // silence past the hangover: closes the utterance, the tail ends up in the WAV
    h.feed(silence(12000));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.finals).toEqual([]); // the fetch hasn't resolved yet

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/inference');
    expect((init.body as FormData).get('language')).toBe('it');

    const bytes = await readWavBytes(init);
    const expectedSamples = PRE_ROLL_SAMPLES + 8000 + 12000; // 24800
    const header = parseWavHeader(bytes);

    expect(bytes.length).toBe(44 + expectedSamples * 2);
    expect(header).toEqual({
      riff: 'RIFF',
      riffSize: 36 + expectedSamples * 2,
      wave: 'WAVE',
      fmt: 'fmt ',
      audioFormat: 1,
      numChannels: 1,
      sampleRate: 16000,
      byteRate: 32000,
      blockAlign: 2,
      bitsPerSample: 16,
      dataTag: 'data',
      dataSize: expectedSamples * 2,
    });

    calls[0].resolve(okJson({ text: 'prova' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['prova']));
    expect(h.interims).toEqual([]);
    expect(h.latencies).toEqual([{ ms: expect.any(Number), kind: 'final' }]);

    await h.stop();
  });

  it('minUtteranceMs is a hard boundary: one sample under drops it, one at the threshold passes', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    // one sample below the usable minimum: silently dropped
    h.feed(tone(MIN_UTTERANCE_SAMPLES - 1, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.finals).toEqual([]);

    // exactly at the minimum: passes
    h.feed(tone(MIN_UTTERANCE_SAMPLES, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    calls[0]!.resolve(okJson({ text: 'appena sopra il minimo' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['appena sopra il minimo']));

    await h.stop();
  });

  it('the hangover fires at exactly HANGOVER_SAMPLES, not one sample earlier', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(8000, 0.5)); // enough speech
    h.feed(silence(HANGOVER_SAMPLES - 1)); // one sample below threshold
    expect(fetchMock).not.toHaveBeenCalled();

    h.feed(silence(1)); // reaches the threshold exactly
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(8000 + HANGOVER_SAMPLES);

    calls[0].resolve(okJson({ text: 'ok' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['ok']));
    await h.stop();
  });
});

describe('audio pipeline: concurrency 1 toward the server', () => {
  it('never more than one request in flight, even with several utterances ready', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const seenStats: QueueStats[] = [];
    const h = await setupPipeline({ onStats: (s) => seenStats.push(s) });

    // first complete utterance
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.queue.inFlight).toBe(1);
    expect(h.queue.pending).toBe(0);

    // second complete utterance while the first is still in flight
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(1); // no second request went out
    expect(h.queue.inFlight).toBe(1);
    expect(h.queue.pending).toBe(1); // the second final waits in the queue
    expect(seenStats.some((s) => s.pending === 1 && s.inFlight === 1)).toBe(true);

    calls[0].resolve(okJson({ text: 'uno' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(h.queue.inFlight).toBe(1);
    expect(h.queue.pending).toBe(0);

    calls[1].resolve(okJson({ text: 'due' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['uno', 'due']));
    expect(h.queue.inFlight).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // never a third request

    await h.stop();
  });
});

describe('audio pipeline: interim', () => {
  it('emits the first interim at exactly INTERIM_SAMPLES, not one sample earlier (>=, not >)', async () => {
    const { fetchMock } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(1000, 0.5)); // onset: resets the interim counter
    h.feed(tone(INTERIM_SAMPLES - 1, 0.5)); // one sample below the interval
    expect(fetchMock).not.toHaveBeenCalled();

    h.feed(tone(1, 0.5)); // reaches the interval exactly
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(1000 + INTERIM_SAMPLES);

    await h.stop();
  });

  it('an interim not superseded by anything more recent gets delivered', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(1000, 0.5));
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // a single interim, no job after it

    expect(fetchMock).toHaveBeenCalledTimes(1);
    calls[0].resolve(okJson({ text: 'parziale' }));
    await vi.waitFor(() => expect(h.interims).toEqual(['parziale']));
    expect(h.finals).toEqual([]);

    // closes the utterance normally, so no state is left dangling
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    calls[1].resolve(okJson({ text: 'finale' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['finale']));

    await h.stop();
  });

  it('a queued interim gets replaced by a newer one (never more than one waiting)', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(1000, 0.5)); // onset
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // interim #1: starts right away (queue free)
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // interim #2: queues up (interim #1 in flight)
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // interim #3: replaces #2 in the queue

    expect(fetchMock).toHaveBeenCalledTimes(1); // only #1 went out
    expect(h.queue.pending).toBe(1); // only #3 is waiting, #2 was discarded

    calls[0].resolve(okJson({ text: 'interim 1 (superato)' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // #1's result arrives but is already superseded by #3 in the queue: discarded
    expect(h.interims).toEqual([]);

    const bytes = await readWavBytes(fetchMock.mock.calls[1][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(1000 + INTERIM_SAMPLES * 3); // it's #3

    calls[1].resolve(okJson({ text: 'interim 3' }));
    await vi.waitFor(() => expect(h.interims).toEqual(['interim 3']));

    h.feed(silence(HANGOVER_SAMPLES));
    calls[2].resolve(okJson({ text: 'finale' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['finale']));

    await h.stop();
  });

  it('the final takes priority over queued interims and is always delivered, even if an interim gets discarded', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(1000, 0.5)); // onset
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // interim #1: starts right away
    h.feed(tone(INTERIM_SAMPLES, 0.5)); // interim #2: queues up
    h.feed(silence(HANGOVER_SAMPLES)); // final: queues up AFTER interim #2

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.queue.pending).toBe(2); // interim #2 + final, both waiting

    calls[0].resolve(okJson({ text: 'interim 1 (superato)' }));
    // the final jumps the queue ahead of interim #2, which is still waiting
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(h.queue.pending).toBe(1); // only interim #2 is left
    expect(h.queue.inFlight).toBe(1);

    const finalBytes = await readWavBytes(fetchMock.mock.calls[1][1] as RequestInit);
    expect(parseWavHeader(finalBytes).dataSize / 2).toBe(1000 + INTERIM_SAMPLES * 2 + HANGOVER_SAMPLES);

    calls[1].resolve(okJson({ text: 'ciao a tutti' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['ciao a tutti']));
    expect(h.interims).toEqual([]); // no interim has been delivered so far

    // interim #2 now goes out again, but it's already superseded by the final: result discarded
    expect(fetchMock).toHaveBeenCalledTimes(3);
    calls[2].resolve(okJson({ text: 'interim 2 (anche lui superato)' }));
    await vi.waitFor(() => {
      expect(h.queue.pending).toBe(0);
      expect(h.queue.inFlight).toBe(0);
    });
    expect(h.interims).toEqual([]);
    expect(h.finals).toEqual(['ciao a tutti']); // the final was never lost

    await h.stop();
  });
});

describe('audio pipeline: capture never dies on error', () => {
  it('a network error then an HTTP 500 each drop that one utterance but do not stop the capture', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    // utterance 1: the fetch itself rejects (server unreachable)
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    calls[0].reject(new TypeError('network error'));
    await vi.waitFor(() => expect(h.errors).toHaveLength(1));
    expect(h.errors[0]!.kind).toBe('final');
    expect(h.finals).toEqual([]);

    // utterance 2: the fetch responds, but with HTTP 500
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    calls[1].resolve(errText(500, 'inference failed'));
    await vi.waitFor(() => expect(h.errors).toHaveLength(2));
    expect(h.errors[1]!.kind).toBe('final');
    const err = h.errors[1]!.err as { name: string; status: number; body: string };
    expect(err.name).toBe('TranscribeHttpError');
    expect(err.status).toBe(500);
    expect(err.body).toBe('inference failed');
    expect(h.finals).toEqual([]);

    // utterance 3: the server comes back up, the transcription succeeds
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    calls[2].resolve(okJson({ text: 'ora funziona' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['ora funziona']));

    expect(h.errors).toHaveLength(2); // no extra errors from the successful utterance
    expect(h.queue.inFlight).toBe(0);
    expect(h.queue.pending).toBe(0);

    // the capture handle is still alive: stop() works normally
    await expect(h.stop()).resolves.toBeUndefined();
    expect(h.web.contexts[0]!.state).toBe('closed');
  });
});

describe('audio pipeline: fallback resampling when the context is not at 16 kHz', () => {
  it('an AudioContext at 48 kHz still produces a WAV with a 16000 header and resampled length', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline({ webAudio: { actualSampleRate: 48000 } });

    expect(h.web.contexts[0]!.sampleRate).toBe(48000);

    // "48 kHz" samples: 24000 of speech + 36000 of silence, never passed to the
    // segmenter without first being resampled to 16 kHz by the caller
    h.feed(tone(24000, 0.5));
    h.feed(silence(36000));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1); // warning about the sample rate mismatch

    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    const header = parseWavHeader(bytes);

    // resampleLinear(n, 48000, 16000) = round(n/3): 24000->8000, 36000->12000
    const expectedSamples = 8000 + 12000;
    expect(header.sampleRate).toBe(16000); // NEVER 48000: the WAV always declares 16 kHz
    expect(header.byteRate).toBe(32000);
    expect(header.dataSize / 2).toBe(expectedSamples);

    calls[0].resolve(okJson({ text: 'ricampionato' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['ricampionato']));

    await h.stop();
  });

  it('an AudioContext already at 16 kHz does not resample and does not warn', async () => {
    installControllableFetch();
    const h = await setupPipeline({ webAudio: { actualSampleRate: 16000 } });

    expect(h.web.contexts[0]!.sampleRate).toBe(16000);
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));

    expect(console.warn).not.toHaveBeenCalled();
    await h.stop();
  });
});

describe('audio pipeline: non-speech markers filtered end-to-end', () => {
  it('strips [BLANK_AUDIO] markers at the edges but preserves the real text', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    calls[0].resolve(okJson({ text: '[BLANK_AUDIO] ciao a tutti [BLANK_AUDIO]' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['ciao a tutti']));

    await h.stop();
  });
});

describe('audio pipeline: segmenter flush() and reset() (Stop / Clear)', () => {
  it('flush() on Stop closes the in-progress utterance right away, without waiting for the hangover', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(8000, 0.5)); // enough speech, no trailing silence
    expect(fetchMock).not.toHaveBeenCalled();

    h.segmenter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(8000);

    calls[0].resolve(okJson({ text: 'fermato' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['fermato']));

    // flush() with no speech in progress is a silent no-op
    h.segmenter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await h.stop();
  });

  it('flush() drops utterances that are too short without emitting anything', async () => {
    const { fetchMock } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(1000, 0.5)); // below MIN_UTTERANCE_SAMPLES
    h.segmenter.flush();

    expect(fetchMock).not.toHaveBeenCalled();
    await h.stop();
  });

  it('reset() discards the in-progress utterance and the pre-roll: the next one starts clean', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(silence(8000)); // fills the pre-roll ring
    h.feed(tone(8000, 0.5)); // utterance in progress, never closed

    h.segmenter.reset();
    expect(fetchMock).not.toHaveBeenCalled();

    // new utterance after the reset: empty pre-roll (the ring was cleared), not
    // the 8000 samples of silence from before
    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(8000 + HANGOVER_SAMPLES); // no pre-roll

    calls[0].resolve(okJson({ text: 'pulito' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['pulito']));
    await h.stop();
  });
});

describe('audio pipeline: forced flush past maxUtteranceMs', () => {
  it('cuts on the most recent natural pause when it is close enough', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(150000, 0.5)); // long onset, stays well below MAX_UTTERANCE_SAMPLES
    h.feed(silence(2000)); // natural pause between two words (not a hangover: < 11200)
    h.feed(tone(6000, 0.5)); // speech resumes
    expect(fetchMock).not.toHaveBeenCalled(); // 158000 samples, still under the max

    h.feed(tone(3000, 0.5)); // 161000 >= MAX_UTTERANCE_SAMPLES: forced flush
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    // cut at the pause: end of the first speech chunk + pause = 150000 + 2000
    expect(parseWavHeader(bytes).dataSize / 2).toBe(152000);
    expect(152000).toBeLessThanOrEqual(161000 - MAX_SPLIT_BACKTRACK_SAMPLES + MAX_SPLIT_BACKTRACK_SAMPLES);

    calls[0].resolve(okJson({ text: 'prima parte' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['prima parte']));

    // the remainder (161000 - 152000 = 9000 samples) stays in SPEAKING, contiguous:
    // it closes normally with the hangover, without losing or duplicating samples
    h.feed(silence(HANGOVER_SAMPLES));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const restBytes = await readWavBytes(fetchMock.mock.calls[1][1] as RequestInit);
    expect(parseWavHeader(restBytes).dataSize / 2).toBe(9000 + HANGOVER_SAMPLES);

    calls[1].resolve(okJson({ text: 'seconda parte' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['prima parte', 'seconda parte']));

    await h.stop();
  });

  it('with no recent pauses in the usable window, the cut lands clean at the end of the buffer', async () => {
    const { fetchMock, calls } = installControllableFetch();
    const h = await setupPipeline();

    // uninterrupted speech, never below threshold: lastPauseOffset stays at 0 (< MIN_UTTERANCE_SAMPLES)
    h.feed(tone(MAX_UTTERANCE_SAMPLES, 0.5));
    h.feed(tone(1, 0.5)); // pushes past the max, forces the flush
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const bytes = await readWavBytes(fetchMock.mock.calls[0][1] as RequestInit);
    expect(parseWavHeader(bytes).dataSize / 2).toBe(MAX_UTTERANCE_SAMPLES + 1); // no slicing

    calls[0].resolve(okJson({ text: 'tutto insieme' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['tutto insieme']));

    // a flush with no pause leaves no remainder (splitAt === the buffer's length): it
    // still stays in SPEAKING, so it takes fresh usable speech before the next
    // utterance can be closed with the hangover.
    h.feed(tone(MIN_UTTERANCE_SAMPLES, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const secondBytes = await readWavBytes(fetchMock.mock.calls[1][1] as RequestInit);
    expect(parseWavHeader(secondBytes).dataSize / 2).toBe(MIN_UTTERANCE_SAMPLES + HANGOVER_SAMPLES);
    calls[1].resolve(okJson({ text: 'coda' }));
    await vi.waitFor(() => expect(h.finals).toEqual(['tutto insieme', 'coda']));

    await h.stop();
  });
});

describe('audio pipeline: device and capture', () => {
  it('passes the chosen deviceId to getUserMedia as an exact constraint', async () => {
    installControllableFetch();
    installMediaDevices({});
    const web = installWebAudio();

    await startCapture({ deviceId: 'mic-xyz', onFrames: () => {} });

    const gum = navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>;
    const constraints = gum.mock.calls[0][0] as MediaStreamConstraints;
    expect((constraints.audio as MediaTrackConstraints).deviceId).toEqual({ exact: 'mic-xyz' });
    expect(web.contexts).toHaveLength(1);
  });

  it('with no deviceId, does not constrain the input (undefined, not an empty string)', async () => {
    installMediaDevices({});
    installWebAudio();
    await startCapture({ onFrames: () => {} });

    const gum = navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>;
    const constraints = gum.mock.calls[0][0] as MediaStreamConstraints;
    expect((constraints.audio as MediaTrackConstraints).deviceId).toBeUndefined();
  });

  it('onLevel receives an RMS consistent with the PCM sent, zero on an empty block', async () => {
    installControllableFetch();
    installMediaDevices({});
    const web = installWebAudio();
    const levels: number[] = [];
    await startCapture({ onFrames: () => {}, onLevel: (rms) => levels.push(rms) });

    web.worklet()!.port.emit(tone(1000, 0.5));
    web.worklet()!.port.emit(new Float32Array(0));

    expect(levels[0]).toBeCloseTo(0.5, 5);
    expect(levels[1]).toBe(0);
  });

  it('with no onLevel, does not throw and does not try to call anything', async () => {
    installMediaDevices({});
    const web = installWebAudio();
    await startCapture({ onFrames: () => {} });

    expect(() => web.worklet()!.port.emit(tone(100, 0.5))).not.toThrow();
  });

  it('stop() is idempotent: disconnects the nodes, closes the context, and stops every track', async () => {
    installMediaDevices({ stream: new FakeMediaStream(2) });
    const web = installWebAudio();
    const cap = await startCapture({ onFrames: () => {} });

    await cap.stop();
    const ctx = web.contexts[0]!;
    expect(ctx.state).toBe('closed');
    expect(ctx.close).toHaveBeenCalledTimes(1);

    await cap.stop(); // second call: no-op, no double cleanup
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it('loads the worklet in dev mode with a URL based on the source module', async () => {
    installMediaDevices({});
    const web = installWebAudio();
    await startCapture({ onFrames: () => {} });

    const addModuleArg = web.contexts[0]!.addModule.mock.calls[0]![0];
    expect(addModuleArg).toBeInstanceOf(URL);
    expect((addModuleArg as URL).toString()).toContain('pcm-capture.worklet.ts');
  });

  it('in production (DEV=false), loads the URL of the already-built chunk', async () => {
    vi.stubEnv('DEV', false);
    installMediaDevices({});
    const web = installWebAudio();
    await startCapture({ onFrames: () => {} });

    const addModuleArg = web.contexts[0]!.addModule.mock.calls[0]![0];
    expect(addModuleArg).toBe('/assets/pcm-capture.worklet-BUILT.js');
  });

  it('if addModule fails, closes the context and stops the tracks before rethrowing', async () => {
    const stream = new FakeMediaStream(2);
    installMediaDevices({ stream });
    const web = installWebAudio({ addModuleError: new Error('module failed to load') });

    await expect(startCapture({ onFrames: () => {} })).rejects.toThrow('module failed to load');

    expect(web.contexts[0]!.close).toHaveBeenCalledTimes(1);
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('if ctx.resume() fails, still closes the already-wired context and stops the tracks', async () => {
    const stream = new FakeMediaStream(1);
    installMediaDevices({ stream });
    const web = installWebAudio({ resumeError: new Error('audio device busy') });

    await expect(startCapture({ onFrames: () => {} })).rejects.toThrow('audio device busy');

    expect(web.contexts[0]!.close).toHaveBeenCalledTimes(1);
    expect(stream.getTracks()[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('if getUserMedia fails, no AudioContext gets created (nothing to clean up)', async () => {
    const web = installWebAudio();
    installMediaDevices({ getUserMediaError: new DOMException('denied', 'NotAllowedError') });

    await expect(startCapture({ onFrames: () => {} })).rejects.toThrow();
    expect(web.contexts).toHaveLength(0);
  });

  it('if the AudioContext constructor itself throws, still stops the tracks (no context to close)', async () => {
    const stream = new FakeMediaStream(1);
    installMediaDevices({ stream });
    // a local double, not from fakes.ts: this needs an AudioContext that fails at
    // construction, a case installWebAudio() doesn't model (its options make
    // addModule/resume fail, always after the context already exists).
    class ThrowingAudioContext {
      constructor() {
        throw new Error('AudioContext unavailable');
      }
    }
    vi.stubGlobal('AudioContext', ThrowingAudioContext);

    await expect(startCapture({ onFrames: () => {} })).rejects.toThrow(
      'AudioContext unavailable',
    );
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledTimes(1);
  });
});

describe('audio pipeline: queue robustness against throwing callbacks', () => {
  it('an onFinal that throws does not block the queue: the next utterance still gets processed', async () => {
    const { fetchMock, calls } = installControllableFetch();
    installMediaDevices({});
    const web = installWebAudio();

    let finalCount = 0;
    const queue = new TranscribeQueue({
      transcribe,
      onFinal: () => {
        finalCount++;
        if (finalCount === 1) throw new Error('bug in the UI');
      },
      onInterim: () => {},
      onError: () => {},
    });
    const segmenter = new Segmenter(DEFAULT_SEGMENTER_CONFIG, (ev) => {
      queue.enqueue(ev.kind, encodeWav16(ev.pcm, DEFAULT_SEGMENTER_CONFIG.sampleRate));
    });
    await startCapture({ onFrames: (pcm) => segmenter.push(pcm) });

    web.worklet()!.port.emit(tone(8000, 0.5));
    web.worklet()!.port.emit(silence(HANGOVER_SAMPLES));
    calls[0]!.resolve(okJson({ text: 'primo (la UI lancerà)' }));
    await vi.waitFor(() => expect(finalCount).toBe(1));
    expect(console.error).toHaveBeenCalled(); // safeCall logs it, doesn't rethrow

    web.worklet()!.port.emit(tone(8000, 0.5));
    web.worklet()!.port.emit(silence(HANGOVER_SAMPLES));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    calls[1]!.resolve(okJson({ text: 'secondo' }));
    await vi.waitFor(() => expect(finalCount).toBe(2));
  });

  it('clear() aborts the in-flight job: the abort error is swallowed, not reported', async () => {
    const { calls } = installControllableFetch();
    const h = await setupPipeline();

    h.feed(tone(8000, 0.5));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(h.queue.inFlight).toBe(1);

    h.queue.clear();
    expect(h.queue.pending).toBe(0); // queue and interim cleared right away

    // the real fetch, once aborted, rejects with an AbortError: we simulate that
    calls[0]!.reject(new DOMException('The operation was aborted.', 'AbortError'));
    await vi.waitFor(() => expect(h.queue.inFlight).toBe(0));

    expect(h.errors).toEqual([]); // isAbortError: no onError for an aborted job
    expect(h.finals).toEqual([]);

    await h.stop();
  });
});

describe('transcribe/client.ts: direct cases (outside the queue)', () => {
  it('transcribe() works even without an external AbortSignal', async () => {
    const { calls } = installControllableFetch();
    const wav = encodeWav16(tone(10, 0.1), 16000);

    const p = transcribe(wav);
    calls[0]!.resolve(okJson({ text: '  ciao  ' }));
    await expect(p).resolves.toEqual({ text: 'ciao' });
  });

  it('an unreadable body on a non-ok response still produces a TranscribeHttpError with an empty body', async () => {
    const { calls } = installControllableFetch();
    const wav = encodeWav16(tone(10, 0.1), 16000);

    const p = transcribe(wav);
    calls[0]!.resolve({
      ok: false,
      status: 503,
      text: async () => {
        throw new Error('stream already consumed');
      },
      json: async () => {
        throw new Error('never called');
      },
    });

    const err = await p.catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'TranscribeHttpError', status: 503, body: '' });
  });

  it('malformed JSON in an ok response produces empty text, not an error', async () => {
    const { calls } = installControllableFetch();
    const wav = encodeWav16(tone(10, 0.1), 16000);

    const p = transcribe(wav);
    calls[0]!.resolve({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('unexpected token');
      },
      text: async () => 'non-json',
    });

    await expect(p).resolves.toEqual({ text: '' });
  });

  it.each([
    ['a null payload', null],
    ['a payload without a text field', { other: 'x' }],
    ['a text field that is not a string', { text: 42 }],
  ])('%s produces empty text', async (_label, payload) => {
    const { calls } = installControllableFetch();
    const wav = encodeWav16(tone(10, 0.1), 16000);

    const p = transcribe(wav);
    calls[0]!.resolve(okJson(payload));
    await expect(p).resolves.toEqual({ text: '' });
  });

  it('serverAlive() returns true for any HTTP response, even without an external signal', async () => {
    const { calls } = installControllableFetch();
    const p = serverAlive();
    calls[0]!.resolve(errText(500, 'giù'));
    await expect(p).resolves.toBe(true);
    expect(calls[0]!.url).toBe('/api/');
  });

  it('serverAlive() returns false if the fetch rejects (server unreachable)', async () => {
    const { calls } = installControllableFetch();
    const p = serverAlive(new AbortController().signal);
    calls[0]!.reject(new TypeError('failed to fetch'));
    await expect(p).resolves.toBe(false);
  });
});
