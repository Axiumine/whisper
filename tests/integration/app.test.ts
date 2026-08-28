/**
 * Full-app integration test: src/main.ts against the REAL DOM from index.html,
 * with every module under main.ts REAL (capture, segmenter, wav, client, queue,
 * transcript, devices) — no vi.mock of any src/ module. The only boundary replaced is
 * the one with the browser: fetch, Web Audio (AudioContext/AudioWorkletNode), mediaDevices,
 * clipboard/execCommand.
 *
 * The markup is read from the real file (?raw), not a hand-copied one: an id renamed
 * in index.html must break this test. main.ts has a side effect on import (it calls
 * init() and immediately reads the ids from the DOM), so every test rebuilds the DOM BEFORE
 * the import and re-imports the module from scratch via vi.resetModules().
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import indexHtmlRaw from '../../index.html?raw';
import {
  FakeMediaStream,
  installClipboard,
  installMediaDevices,
  installWebAudio,
  silence,
  tone,
  type ClipboardHandle,
  type FakeAudioContextOptions,
  type FakeDeviceInfo,
  type InstallMediaDevicesOptions,
  type MediaDevicesHandle,
  type WebAudioHandle,
} from '../setup/fakes';

/* ========================================================================== */
/* hand-controlled fetch: a double with explicit resolve/reject for           */
/* each call, so every test drives exactly when each HTTP request             */
/* settles and with what response (same pattern as pipeline.test.ts)          */
/* ========================================================================== */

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
      throw new Error('should never be called on a non-ok response');
    },
  };
}

function rootCalls(calls: PendingFetch[]): PendingFetch[] {
  return calls.filter((c) => c.url === '/api/');
}

function inferenceCalls(calls: PendingFetch[]): PendingFetch[] {
  return calls.filter((c) => c.url === '/api/inference');
}

/** Extracts the multipart file from the FormData body passed to fetch and reads its raw bytes. */
async function readWavBytes(init: RequestInit): Promise<Uint8Array> {
  const form = init.body as FormData;
  const file = form.get('file');
  expect(file).toBeInstanceOf(Blob);
  const buf = await (file as Blob).arrayBuffer();
  return new Uint8Array(buf);
}

/** dataSize (bytes) from the canonical 44-byte WAV header / 2 = sample count. */
function wavSampleCount(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(40, true) / 2;
}

/* ========================================================================== */
/* DOM: real markup, elements, flushing microtasks/timers                     */
/* ========================================================================== */

function bodyMarkup(): string {
  const match = indexHtmlRaw.match(/<body>([\s\S]*)<\/body>/);
  if (!match) throw new Error('test setup: <body> not found in index.html');
  return match[1];
}

function bodyMarkupMissing(id: string): string {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = bodyMarkup();
  const target = wrapper.querySelector(`#${id}`);
  if (!target) throw new Error(`test setup: #${id} not found in index.html`);
  target.remove();
  return wrapper.innerHTML;
}

interface Elements {
  mic: HTMLSelectElement;
  toggle: HTMLButtonElement;
  status: HTMLSpanElement;
  vuBar: HTMLDivElement;
  out: HTMLTextAreaElement;
  copy: HTMLButtonElement;
  clear: HTMLButtonElement;
  latency: HTMLSpanElement;
  banner: HTMLDivElement;
}

function els(): Elements {
  return {
    mic: document.getElementById('mic') as HTMLSelectElement,
    toggle: document.getElementById('toggle') as HTMLButtonElement,
    status: document.getElementById('status') as HTMLSpanElement,
    vuBar: document.getElementById('vu-bar') as HTMLDivElement,
    out: document.getElementById('out') as HTMLTextAreaElement,
    copy: document.getElementById('copy') as HTMLButtonElement,
    clear: document.getElementById('clear') as HTMLButtonElement,
    latency: document.getElementById('latency') as HTMLSpanElement,
    banner: document.getElementById('banner') as HTMLDivElement,
  };
}

/** Flushes microtasks (and, under fake timers, any due timers) without advancing the clock. */
async function flush(): Promise<void> {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/* ========================================================================== */
/* harness: mounts the real app (index.html + main.ts) with the fake browser  */
/* ========================================================================== */

const DEFAULT_MIC: FakeDeviceInfo = { deviceId: 'mic-1', kind: 'audioinput', label: 'Microphone One' };

interface MountOptions {
  media?: InstallMediaDevicesOptions | null;
  webAudio?: FakeAudioContextOptions;
  clipboard?: { writeTextError?: unknown; execCommandError?: unknown };
  bodyOverride?: string;
  /** Default true: resolves the boot server-alive probe as "alive" right away. */
  autoBootServerAlive?: boolean;
}

interface Harness {
  media: MediaDevicesHandle | null;
  web: WebAudioHandle;
  clipboard: ClipboardHandle;
  fetchMock: ReturnType<typeof vi.fn>;
  calls: PendingFetch[];
  els: Elements;
  /** Injects a PCM chunk as if it came from the real worklet (the last AudioWorkletNode created). */
  feed: (pcm: Float32Array) => void;
}

async function mount(opts: MountOptions = {}): Promise<Harness> {
  document.body.innerHTML = opts.bodyOverride ?? bodyMarkup();
  vi.resetModules();

  const media = installMediaDevices(
    opts.media === undefined ? { devices: [DEFAULT_MIC] } : opts.media,
  );
  const web = installWebAudio(opts.webAudio ?? {});
  const clipboard = installClipboard(opts.clipboard ?? {});
  const { fetchMock, calls } = installControllableFetch();

  await import('../../src/main');
  await flush();

  if (opts.autoBootServerAlive !== false) {
    const probe = rootCalls(calls)[0];
    probe?.resolve(okJson({}));
    await flush();
  }

  return { media, web, clipboard, fetchMock, calls, els: els(), feed: (pcm) => web.worklet()!.port.emit(pcm) };
}

/** Last stream returned by getUserMedia (with default options, a fresh instance per call). */
async function lastGetUserMediaStream(h: Harness): Promise<FakeMediaStream> {
  const results = h.media!.getUserMedia.mock.results;
  const last = results.at(-1);
  if (!last) throw new Error('test setup: getUserMedia was never called');
  return (await last.value) as FakeMediaStream;
}

async function clickToggle(h: Harness): Promise<void> {
  h.els.toggle.click();
  await flush();
}

/* ========================================================================== */
/* constants — literals from DEFAULT_SEGMENTER_CONFIG (16000/0.01/700/        */
/* 400/10000/300/1500) and from main.ts's private constants: if the source    */
/* changes any of these numbers or these strings, the tests must notice.      */
/* ========================================================================== */

const HANGOVER_SAMPLES = 11200; // 700 ms @ 16 kHz
const MIN_UTTERANCE_SAMPLES = 6400; // 400 ms @ 16 kHz
const MAX_UTTERANCE_SAMPLES = 160000; // 10000 ms @ 16 kHz
const PRE_ROLL_SAMPLES = 4800; // 300 ms @ 16 kHz
const INTERIM_SAMPLES = 24000; // 1500 ms @ 16 kHz

const SERVER_RETRY_MS = 5000;
const COPY_FEEDBACK_MS = 1500;

const SERVER_START_COMMAND =
  // The port here must NOT be deduplicated with an import from main.ts: this is a
  // hand-written copy of the private constant, and the whole point of the assertion is
  // that it's a copy. Importing it, the test would compare the constant against
  // itself and would still pass even if the banner showed the wrong port. If
  // whisper-server's port ever actually changes, this line MUST break: it's the drift
  // detector that CLAUDE.md asks for with "change both or neither".
  // nosemgrep: whisper-port-8081-duplication -- intentional literal copy, see above
  './build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 4 --port 8081';
const SERVER_DOWN_MESSAGE = 'Transcription server not running. Start it with:';
const MIC_DENIED_MESSAGE =
  "Microphone permission denied. Allow access from the browser settings " +
  "(padlock icon in the address bar) and reload the page. " +
  "Note: the microphone requires a secure origin (HTTPS or localhost).";

function loud(samples: number): Float32Array {
  return tone(samples, 0.5);
}

beforeEach(() => {
  // Tests around a different sample rate and around capture errors log on purpose:
  // that must not clutter the output of tests that aren't about them.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

/* ========================================================================== */

describe('DOM bootstrap', () => {
  it('throws with the exact message when a required id is missing from the DOM', async () => {
    document.body.innerHTML = bodyMarkupMissing('toggle');
    vi.resetModules();
    installMediaDevices({ devices: [DEFAULT_MIC] });
    installWebAudio();
    installControllableFetch();

    await expect(import('../../src/main')).rejects.toThrow('Element #toggle missing from the DOM.');
  });
});

/* -------------------------------------------------------------------------- */
/* 1. server down at boot -> banner with exact command -> recovers on poll    */
/* -------------------------------------------------------------------------- */

describe('server banner', () => {
  it('server alive at boot: no banner, idle status, a single probe', async () => {
    const h = await mount();
    expect(h.els.banner.classList.contains('visible')).toBe(false);
    expect(h.els.status.textContent).toBe('idle');
    expect(rootCalls(h.calls)).toHaveLength(1);
  });

  it('server down at boot: banner with the exact command, error status; recovers exactly at the 5s poll', async () => {
    vi.useFakeTimers();
    const h = await mount({ autoBootServerAlive: false });

    expect(rootCalls(h.calls)).toHaveLength(1);
    expect(rootCalls(h.calls)[0]!.url).toBe('/api/');
    rootCalls(h.calls)[0]!.reject(new TypeError('failed to fetch'));
    await flush();

    expect(h.els.banner.classList.contains('visible')).toBe(true);
    expect(h.els.status.textContent).toBe('error');
    const p = h.els.banner.querySelector('p');
    expect(p?.firstChild?.textContent).toBe(SERVER_DOWN_MESSAGE);
    expect(p?.querySelector('code')?.textContent).toBe(SERVER_START_COMMAND);

    // below the interval: no new probe
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS - 1);
    expect(rootCalls(h.calls)).toHaveLength(1);

    // exactly at the interval: the second probe fires, still down
    await vi.advanceTimersByTimeAsync(1);
    expect(rootCalls(h.calls)).toHaveLength(2);
    rootCalls(h.calls)[1]!.reject(new TypeError('failed to fetch'));
    await flush();
    expect(h.els.banner.classList.contains('visible')).toBe(true);

    // the server comes back up: the banner disappears, the status returns to idle
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(3);
    rootCalls(h.calls)[2]!.resolve(okJson({}));
    await flush();

    expect(h.els.banner.classList.contains('visible')).toBe(false);
    expect(h.els.status.textContent).toBe('idle');

    // polling has stopped: no further request even after another 5s
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(3);
  });

  it('server down at boot AND the network drops during a transcription: the second startServerPolling is a no-op (poll already active, a single interval)', async () => {
    vi.useFakeTimers();
    const h = await mount({ autoBootServerAlive: false });
    rootCalls(h.calls)[0]!.reject(new TypeError('failed to fetch')); // boot: starts polling
    await flush();
    expect(h.els.banner.classList.contains('visible')).toBe(true);

    await clickToggle(h);
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1);
    // network error on the transcription: handleQueueError calls startServerPolling again while
    // the boot poll is already active. If the guard (serverPollTimer !== null) didn't hold, this
    // would start a SECOND setInterval and the next tick would produce two probes instead of one.
    inferenceCalls(h.calls)[0]!.reject(new TypeError('failed to fetch'));
    await flush();

    const probesBefore = rootCalls(h.calls).length;
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(probesBefore + 1); // a single new probe, not two

    rootCalls(h.calls).at(-1)!.resolve(okJson({}));
    await flush();
    expect(h.els.banner.classList.contains('visible')).toBe(false);

    // polling has actually stopped (only one interval ever existed): no further request
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(probesBefore + 1);
  });

  it('two polling ticks racing while the server responds slowly: the second stopServerPolling (already stopped by the first) is a safe no-op', async () => {
    vi.useFakeTimers();
    const h = await mount({ autoBootServerAlive: false });
    rootCalls(h.calls)[0]!.reject(new TypeError('failed to fetch'));
    await flush();

    // two interval ticks fire back to back before the first probe resolves: two
    // checkServerRecovered() calls end up in flight together.
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(3);

    // both resolve "alive": the first one actually stops polling, the second finds
    // serverPollTimer already null and must neither start nor stop someone else's interval.
    rootCalls(h.calls)[1]!.resolve(okJson({}));
    rootCalls(h.calls)[2]!.resolve(okJson({}));
    await flush();

    expect(h.els.banner.classList.contains('visible')).toBe(false);
    expect(h.els.status.textContent).toBe('idle');

    await vi.advanceTimersByTimeAsync(SERVER_RETRY_MS);
    expect(rootCalls(h.calls)).toHaveLength(3); // no further request: polling is stopped
  });
});

/* -------------------------------------------------------------------------- */
/* 2b. Start: edge cases and guards (empty deviceId, double click)            */
/* -------------------------------------------------------------------------- */

describe('Start button: edge cases and guards', () => {
  it("a device with an empty deviceId ('' is a legitimate <select> value): Start passes deviceId undefined, not an empty string", async () => {
    const oddMic: FakeDeviceInfo = { deviceId: '', kind: 'audioinput', label: 'Mic with no id' };
    const h = await mount({ media: { devices: [oddMic] } });
    expect(h.els.mic.value).toBe(''); // the only device available has deviceId ''

    await clickToggle(h);

    expect(h.els.toggle.textContent).toBe('Stop');
    const constraints = h.media!.getUserMedia.mock.calls.at(-1)![0] as MediaStreamConstraints;
    expect((constraints.audio as MediaTrackConstraints).deviceId).toBeUndefined();
  });

  it("a second click while the first Start is still in progress (before getUserMedia resolves) is a no-op: busy guard", async () => {
    const h = await mount();
    const callsBefore = h.media!.getUserMedia.mock.calls.length; // boot already made one (ensureLabelPermission)

    h.els.toggle.click(); // starts the first toggleDictation(): suspends on getUserMedia
    expect(h.els.toggle.disabled).toBe(true);

    // jsdom's .click() (per the HTML spec) doesn't fire the event on a disabled element: it
    // wouldn't exercise the `if (busy) return;` guard, only the button's own disabling.
    // dispatchEvent bypasses that filter and actually invokes the listener a second time.
    h.els.toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await flush();

    expect(h.media!.getUserMedia.mock.calls.length).toBe(callsBefore + 1); // a single new call
    expect(h.els.toggle.textContent).toBe('Stop');
    expect(h.els.toggle.disabled).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. microphone enumeration: present / absent                                */
/* -------------------------------------------------------------------------- */

describe('microphone enumeration', () => {
  it('boot with microphones present: the select populates from the real devices and the toggle enables', async () => {
    const mics: FakeDeviceInfo[] = [
      { deviceId: 'mic-1', kind: 'audioinput', label: 'USB Mic' },
      { deviceId: 'mic-2', kind: 'audioinput', label: 'Webcam Mic' },
    ];
    const h = await mount({ media: { devices: mics } });

    const options = Array.from(h.els.mic.options);
    expect(options.map((o) => o.value)).toEqual(['mic-1', 'mic-2']);
    expect(options.map((o) => o.textContent)).toEqual(['USB Mic', 'Webcam Mic']);
    expect(h.els.mic.disabled).toBe(false);
    expect(h.els.toggle.disabled).toBe(false);
  });

  it('boot with no microphones: select disabled with the placeholder, toggle disabled', async () => {
    const h = await mount({ media: { devices: [] } });

    expect(h.els.mic.disabled).toBe(true);
    expect(h.els.mic.options).toHaveLength(1);
    expect(h.els.mic.options[0]!.textContent).toBe('No microphone found');
    expect(h.els.mic.options[0]!.disabled).toBe(true);
    expect(h.els.toggle.disabled).toBe(true);
  });

  it('a device with no label uses the "Microphone N" fallback; devicechange repopulates the select', async () => {
    const h = await mount({
      media: { devices: [{ deviceId: 'mic-x', kind: 'audioinput', label: '' }] },
    });
    expect(h.els.mic.options[0]!.textContent).toBe('Microphone 1');

    // a second mic shows up live
    h.media!.enumerateDevices.mockResolvedValueOnce([
      { deviceId: 'mic-x', kind: 'audioinput', label: '' } as unknown as MediaDeviceInfo,
      { deviceId: 'mic-y', kind: 'audioinput', label: 'New mic' } as unknown as MediaDeviceInfo,
    ]);
    h.media!.emitDeviceChange();
    await flush();

    expect(Array.from(h.els.mic.options).map((o) => o.value)).toEqual(['mic-x', 'mic-y']);
    expect(h.els.mic.value).toBe('mic-x'); // selection preserved because it still exists
  });

  it("the select stays disabled during capture even if devicechange still finds microphones", async () => {
    const h = await mount();
    await clickToggle(h);
    expect(h.els.mic.disabled).toBe(true);

    h.media!.emitDeviceChange();
    await flush();
    expect(h.els.mic.disabled).toBe(true); // capture !== null wins regardless
  });

  it("refreshMicSelect throwing at boot: micsAvailable false, logged, select and toggle disabled", async () => {
    const err = new Error('enumerateDevices failed');
    const h = await mount({ media: { devices: [], enumerateDevicesError: err } });

    expect(vi.mocked(console.error)).toHaveBeenCalledWith('Could not enumerate microphones:', err);
    expect(h.els.mic.disabled).toBe(true);
    expect(h.els.toggle.disabled).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Start -> speak -> silence: text, latency badge, status sequence         */
/* -------------------------------------------------------------------------- */

describe('full dictation path', () => {
  it('Start -> speak -> silence: the text appears, the badge updates, status listening->speaking->transcribing->listening', async () => {
    const h = await mount();
    expect(h.els.toggle.disabled).toBe(false);

    await clickToggle(h);
    expect(h.els.toggle.textContent).toBe('Stop');
    expect(h.els.status.textContent).toBe('listening');

    h.feed(silence(2000));
    expect(h.els.status.textContent).toBe('listening'); // setStatus early-return: no change

    h.feed(loud(8000));
    expect(h.els.status.textContent).toBe('speaking');
    expect(h.els.status.classList.contains('speaking')).toBe(true);

    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1);
    const [url, init] = h.fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe('/api/inference');
    expect((init.body as FormData).get('language')).toBe('it');
    expect(h.els.status.textContent).toBe('transcribing…');
    expect(h.els.status.classList.contains('speaking')).toBe(false);

    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'ciao mondo' }));
    await flush();

    expect(h.els.out.value).toBe('ciao mondo');
    expect(h.els.status.textContent).toBe('listening');
    expect(h.els.latency.textContent).toMatch(/^final \d+ ms$/);

    await clickToggle(h);
    expect(h.els.toggle.textContent).toBe('Start');
  });

  it('interim: appears in the textarea while speaking, gets replaced (not concatenated) by the final', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(1000)); // onset, resets the interim counter (samplesSinceInterim starts over at 0)
    h.feed(loud(INTERIM_SAMPLES)); // the counter, reset to 0 at onset, reaches the interval
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'parziale' }));
    await flush();
    expect(h.els.out.value).toBe('parziale');
    expect(h.els.latency.textContent).toMatch(/^interim \d+ ms$/);

    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(2);
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'finale' }));
    await flush();

    expect(h.els.out.value).toBe('finale'); // the final replaces the interim, it doesn't append to it
  });

  it('an interim overtaken while in flight gets dropped: only the most recent updates the textarea', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(1000)); // onset, resets samplesSinceInterim
    h.feed(loud(INTERIM_SAMPLES)); // first interim fires
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    h.feed(loud(INTERIM_SAMPLES)); // second interim: the first job stays in flight (concurrency 1)
    expect(inferenceCalls(h.calls)).toHaveLength(1); // still no second request fired

    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'interim vecchio' }));
    await flush();
    expect(inferenceCalls(h.calls)).toHaveLength(2); // the second job has fired now
    expect(h.els.out.value).toBe(''); // dropped: seq overtaken by latestSeq

    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'interim nuovo' }));
    await flush();
    expect(h.els.out.value).toBe('interim nuovo');
  });

  it('WAV sent: 16 kHz mono, pre-roll included, exact sample count', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(silence(8000)); // pre-onset: the pre-roll ring keeps only the last PRE_ROLL_SAMPLES
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));

    const bytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    const expectedSamples = PRE_ROLL_SAMPLES + 8000 + HANGOVER_SAMPLES;
    expect(wavSampleCount(bytes)).toBe(expectedSamples);
    expect(bytes.length).toBe(44 + expectedSamples * 2);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(24, true)).toBe(16000); // sampleRate in the header
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint16(34, true)).toBe(16); // 16 bit
  });

  it('an utterance too short (below minUtteranceMs) gets dropped: no HTTP request', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(MIN_UTTERANCE_SAMPLES - 1));
    h.feed(silence(HANGOVER_SAMPLES));

    expect(inferenceCalls(h.calls)).toHaveLength(0);
    expect(h.els.status.textContent).toBe('listening');
  });

  it('continuous speech past maxUtteranceMs: forced flush mid-sentence, stays in SPEAKING', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000)); // onset
    h.feed(loud(MAX_UTTERANCE_SAMPLES - 8000)); // hits the ceiling exactly: no natural pause

    expect(inferenceCalls(h.calls)).toHaveLength(1);
    expect(h.els.status.textContent).toBe('speaking'); // the forced flush doesn't leave SPEAKING

    const bytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    expect(wavSampleCount(bytes)).toBe(MAX_UTTERANCE_SAMPLES); // no recent pause: a clean cut

    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'lunga' }));
    await flush();
    expect(h.els.out.value).toBe('lunga');

    h.feed(silence(HANGOVER_SAMPLES)); // closes out the rest of the capture
    await flush();
  });

  it('forced flush with a recent natural pause: the cut lands there, contiguous segments', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000)); // onset, utteranceLength = 8000, samplesSinceInterim = 0
    h.feed(loud(140000)); // utteranceLength = 148000; samplesSinceInterim = 140000 >= interval: an interim fires

    expect(inferenceCalls(h.calls)).toHaveLength(1);
    const interimBytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    expect(wavSampleCount(interimBytes)).toBe(148000); // the interim carries the whole buffer accumulated so far

    // frees the queue (concurrency 1): only after this can the final queued below fire
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'interim' }));
    await flush();

    h.feed(silence(2000)); // short pause (below hangover): utteranceLength = 150000, lastPauseOffset = 150000
    h.feed(loud(10000)); // utteranceLength = 160000: ceiling reached, cuts at the pause

    expect(inferenceCalls(h.calls)).toHaveLength(2);
    const bytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    expect(wavSampleCount(bytes)).toBe(150000); // exact cut at the pause, not at the end of the buffer

    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'prima parte' }));
    await flush();
    expect(h.els.out.value).toBe('prima parte');

    // the remainder after the cut (10000 samples, all speech: the segment carries no
    // leading silence) is already above minUtteranceMs on its own: the hangover tail that
    // closes it doesn't drop it, it produces a third final of 10000 + HANGOVER_SAMPLES samples.
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(3);
    const restBytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    expect(wavSampleCount(restBytes)).toBe(10000 + HANGOVER_SAMPLES);

    inferenceCalls(h.calls)[2]!.resolve(okJson({ text: 'seconda parte' }));
    await flush();
    expect(h.els.out.value).toBe('prima parte seconda parte');
  });

  it('microphone sample rate different from 16 kHz: fallback resampling, warnings logged', async () => {
    const h = await mount({ webAudio: { actualSampleRate: 8000 } });
    await clickToggle(h);

    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      'AudioContext: actual sample rate 8000 Hz differs from the target 16000 Hz; fallback resampling is the caller\'s responsibility (resampleLinear).',
    );
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      'Actual microphone sample rate: 8000 Hz (expected 16000 Hz). Applying fallback resampling.',
    );

    h.feed(loud(4000)); // at 8 kHz: resampled to 8000 samples at 16 kHz
    h.feed(silence(5600)); // at 8 kHz: resampled to 11200 samples (= HANGOVER_SAMPLES) at 16 kHz

    expect(inferenceCalls(h.calls)).toHaveLength(1);
    const bytes = await readWavBytes(h.fetchMock.mock.calls.at(-1)![1] as RequestInit);
    expect(wavSampleCount(bytes)).toBe(8000 + HANGOVER_SAMPLES);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. VU meter                                                                */
/* -------------------------------------------------------------------------- */

describe('VU meter', () => {
  it('follows the RMS level of the current block and returns to 0% after Stop', async () => {
    const h = await mount();
    await clickToggle(h);
    // The resting '0%' lives only in index.html's CSS (jsdom never applies it): until
    // the first level comes in, style.width (inline) has never been written by JS.
    expect(h.els.vuBar.style.width).toBe('');

    h.feed(tone(400, 0.02)); // rms=0.02 -> sqrt(0.02)*3 = 0.4243 -> 42.4%
    expect(h.els.vuBar.style.width).toBe('42.4%');

    h.feed(tone(400, 0.08)); // rms=0.08 -> sqrt(0.08)*3 = 0.8485 -> 84.9%
    expect(h.els.vuBar.style.width).toBe('84.9%');

    h.feed(tone(400, 0.5)); // well past 1: clamped to 100%
    // The source writes '100.0%' ((level*100).toFixed(1)); jsdom's CSSOM canonicalizes
    // the integer value and serializes it as '100%' without the '.0' (verified: not our bug).
    expect(h.els.vuBar.style.width).toBe('100%');

    await clickToggle(h); // Stop
    expect(h.els.vuBar.style.width).toBe('0%');
  });
});

/* -------------------------------------------------------------------------- */
/* 5. manual edit: survives, the next utterance gets appended                 */
/* -------------------------------------------------------------------------- */

describe('manual edit of the textarea', () => {
  it("an edit while an interim is in flight drops it; the next utterance appends to the hand-typed text", async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(1000)); // onset, resets samplesSinceInterim
    h.feed(loud(INTERIM_SAMPLES)); // interim fired, still in flight
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    h.els.out.value = 'testo scritto a mano';
    h.els.out.dispatchEvent(new Event('input', { bubbles: true }));
    expect(h.els.out.value).toBe('testo scritto a mano');
    // segmenter.reset() leaves SPEAKING internally, but the on-screen status only recomputes
    // on the next frame-driven event (handleFrames/onStats): it stays "speaking"
    // (stale) until more audio arrives, exactly as it does after this edit.
    expect(h.els.status.textContent).toBe('speaking');

    // the abandoned interim resolves AFTER the edit: it must not overwrite the edit
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'interim vecchio' }));
    await flush();
    expect(h.els.out.value).toBe('testo scritto a mano');

    // new utterance after the edit: the final appends, it doesn't overwrite
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(2);
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'nuova frase' }));
    await flush();

    expect(h.els.out.value).toBe('testo scritto a mano nuova frase');
  });

  it('applyTranscriptValue: with the caret at the end, caret and scroll follow the new text', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'Ciao' }));
    await flush();
    expect(h.els.out.value).toBe('Ciao');
    expect(h.els.out.selectionStart).toBe(4);
    expect(h.els.out.selectionEnd).toBe(4);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'mondo' }));
    await flush();

    expect(h.els.out.value).toBe('Ciao mondo');
    expect(h.els.out.selectionStart).toBe(10);
    expect(h.els.out.selectionEnd).toBe(10);
  });

  it("applyTranscriptValue: with the caret mid-string, the user's selection and scroll stay intact", async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'Ciao' }));
    await flush();

    h.els.out.selectionStart = 1;
    h.els.out.selectionEnd = 1;

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'mondo' }));
    await flush();

    expect(h.els.out.value).toBe('Ciao mondo');
    expect(h.els.out.selectionStart).toBe(1);
    expect(h.els.out.selectionEnd).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Clear: empties immediately and stays empty even with a job in flight    */
/* -------------------------------------------------------------------------- */

describe('Clear button', () => {
  it("empties the textarea; an interim already in flight at click time doesn't repopulate it", async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(1000)); // onset, resets samplesSinceInterim
    h.feed(loud(INTERIM_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    h.els.clear.click();
    await flush();
    expect(h.els.out.value).toBe('');

    // the in-flight job, now aborted, rejects with AbortError (fetch's real behavior)
    inferenceCalls(h.calls)[0]!.reject(new DOMException('The operation was aborted.', 'AbortError'));
    await flush();

    expect(h.els.out.value).toBe(''); // stays empty: the queued job didn't repopulate it
    expect(vi.mocked(console.error)).not.toHaveBeenCalledWith(
      expect.stringContaining('failed'),
      expect.anything(),
    );
  });

  it('a final already queued (not yet in flight) gets aborted by Clear and never reaches the textarea', async () => {
    const h = await mount();
    await clickToggle(h);

    // first final: fires immediately, stays in flight
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    // second final: queued behind the first (concurrency 1)
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1); // the second hasn't fired yet

    h.els.clear.click();
    await flush();
    expect(h.els.out.value).toBe('');

    inferenceCalls(h.calls)[0]!.reject(new DOMException('aborted', 'AbortError'));
    await flush();

    expect(inferenceCalls(h.calls)).toHaveLength(1); // the second final was dropped by the queue, never fired
    expect(h.els.out.value).toBe('');
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Copy: clipboard, legacy fallback, timed feedback                        */
/* -------------------------------------------------------------------------- */

describe('Copy button', () => {
  it('writes the exact text to the clipboard and shows "Copied!" for exactly 1500 ms', async () => {
    vi.useFakeTimers();
    const h = await mount();
    await clickToggle(h);
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'trascrizione di prova' }));
    await flush();

    h.els.copy.click();
    await flush();

    expect(h.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('trascrizione di prova');
    expect(h.els.copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS - 1);
    expect(h.els.copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1);
    expect(h.els.copy.textContent).toBe('Copy');
  });

  it("writeText fails: falls back to execCommand('copy'), still \"Copied!\", no orphaned node", async () => {
    const h = await mount({ clipboard: { writeTextError: new Error('denied') } });
    const childrenBefore = document.body.childElementCount;

    h.els.copy.click();
    await flush();

    expect(h.clipboard.execCommand).toHaveBeenCalledExactlyOnceWith('copy');
    expect(h.els.copy.textContent).toBe('Copied!');
    expect(document.body.childElementCount).toBe(childrenBefore);
  });

  it('writeText and execCommand both fail: "Copy failed" and console.error with the exact error', async () => {
    const execErr = new Error('execCommand denied');
    const h = await mount({ clipboard: { writeTextError: new Error('denied'), execCommandError: execErr } });

    h.els.copy.click();
    await flush();

    expect(h.els.copy.textContent).toBe('Copy failed');
    expect(vi.mocked(console.error)).toHaveBeenCalledWith('Clipboard copy failed:', execErr);
  });

  it("a second click while feedback is pending replaces the timer instead of stacking it", async () => {
    vi.useFakeTimers();
    const h = await mount();

    h.els.copy.click();
    await flush();
    expect(h.els.copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1000); // 500 ms left on the first timer

    h.els.copy.click();
    await flush();
    expect(vi.getTimerCount()).toBe(1); // replaced, not stacked

    await vi.advanceTimersByTimeAsync(500); // this is when the old timer would have fired, if not canceled
    expect(h.els.copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1000); // completes the new timer's 1500 ms
    expect(h.els.copy.textContent).toBe('Copy');
  });
});

/* -------------------------------------------------------------------------- */
/* 8. microphone permission denied                                            */
/* -------------------------------------------------------------------------- */

describe('microphone permission denied', () => {
  it("Start denied (NotAllowedError): exact banner, error status, the app stays usable afterward", async () => {
    const h = await mount();

    h.media!.getUserMedia.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));
    h.els.toggle.click();
    await flush();

    expect(h.els.banner.classList.contains('visible')).toBe(true);
    expect(h.els.banner.querySelector('p')?.textContent).toBe(MIC_DENIED_MESSAGE);
    expect(h.els.status.textContent).toBe('error');
    expect(h.els.toggle.textContent).toBe('Start'); // never started: setToggleUI(true) never ran

    // the next Start (getUserMedia works again) must work normally
    await clickToggle(h);
    expect(h.els.toggle.textContent).toBe('Stop');
    expect(h.els.status.textContent).toBe('listening');
    expect(h.els.banner.classList.contains('visible')).toBe(false);
  });

  it('ensureLabelPermission denied at boot: mic banner, error status, but microphones still get enumerated', async () => {
    const h = await mount({
      media: {
        devices: [DEFAULT_MIC],
        getUserMediaError: new DOMException('Permission denied', 'NotAllowedError'),
      },
    });

    expect(h.els.banner.querySelector('p')?.textContent).toBe(MIC_DENIED_MESSAGE);
    expect(h.els.status.textContent).toBe('error');
  });

  it('a generic error (not NotAllowedError, an Error instance) produces the generic message with .message', async () => {
    const h = await mount();
    h.media!.getUserMedia.mockRejectedValueOnce(new Error('audio card missing'));

    h.els.toggle.click();
    await flush();

    expect(h.els.banner.querySelector('p')?.textContent).toBe(
      "Could not access the microphone: audio card missing. " +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
  });

  it('a thrown non-Error value produces the generic message with String(err)', async () => {
    const h = await mount();
    h.media!.getUserMedia.mockRejectedValueOnce('string boom');

    h.els.toggle.click();
    await flush();

    expect(h.els.banner.querySelector('p')?.textContent).toBe(
      "Could not access the microphone: string boom. " +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
  });

  it('the worklet addModule call fails: cleanup (ctx.close + track.stop), generic banner', async () => {
    const addModuleError = new Error('worklet failed to load');
    const h = await mount({ webAudio: { addModuleError } });

    h.els.toggle.click();
    await flush();

    expect(h.els.banner.querySelector('p')?.textContent).toContain('worklet failed to load');
    const ctx = h.web.contexts.at(-1)!;
    expect(ctx.close).toHaveBeenCalledTimes(1);
    const stream = await lastGetUserMediaStream(h);
    expect(stream.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Stop with an utterance in progress: flush, mic actually turned off      */
/* -------------------------------------------------------------------------- */

describe('Stop button', () => {
  it("flushing the in-progress utterance: the last sentence isn't lost, the mic actually turns off", async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000)); // in SPEAKING, but no hangover yet: the utterance is still open

    const stream = await lastGetUserMediaStream(h);
    expect(stream.tracks[0]!.stop).not.toHaveBeenCalled();

    h.els.toggle.click(); // Stop: must flush the open utterance
    await flush();

    expect(inferenceCalls(h.calls)).toHaveLength(1); // the flush produced a final
    expect(h.els.status.textContent).toBe('transcribing…'); // capture is already null, but the final job is in flight
    expect(h.els.vuBar.style.width).toBe('0%');
    expect(h.els.toggle.textContent).toBe('Start');

    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: 'ultima frase' }));
    await flush();

    expect(h.els.out.value).toBe('ultima frase'); // not lost
    expect(h.els.status.textContent).toBe('idle'); // no capture, no job, no banner

    expect(stream.tracks[0]!.stop).toHaveBeenCalledTimes(1); // the mic actually turned off
    const ctx = h.web.contexts.at(-1)!;
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it('Stop with no utterance in progress (silence): no final, mic off, idle status', async () => {
    const h = await mount();
    await clickToggle(h);
    h.feed(silence(2000)); // stays in the segmenter's IDLE, never reaches SPEAKING

    await clickToggle(h);

    expect(inferenceCalls(h.calls)).toHaveLength(0);
    expect(h.els.status.textContent).toBe('idle');
    const stream = await lastGetUserMediaStream(h);
    expect(stream.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 10. a failed transcription doesn't stop the capture                        */
/* -------------------------------------------------------------------------- */

describe('capture resilience to transcription errors', () => {
  it('HTTP error (TranscribeHttpError) on the first utterance: dropped and logged, the second still transcribes', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(1);

    inferenceCalls(h.calls)[0]!.resolve(errText(500, 'internal error'));
    await flush();

    expect(h.els.out.value).toBe(''); // utterance dropped, no text
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      'Transcription (final) failed, utterance dropped:',
      expect.objectContaining({ name: 'TranscribeHttpError', status: 500, body: 'internal error' }),
    );
    expect(h.els.banner.classList.contains('visible')).toBe(false); // HTTP error: no server banner
    expect(h.els.status.textContent).toBe('listening'); // the capture is still alive

    // the second utterance, on the SAME capture, transcribes normally
    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    expect(inferenceCalls(h.calls)).toHaveLength(2);
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'seconda va bene' }));
    await flush();

    expect(h.els.out.value).toBe('seconda va bene');
    expect(h.els.toggle.textContent).toBe('Stop'); // the mic never stopped
  });

  it('a network (non-HTTP) error on the transcription: triggers the server banner, but the capture keeps going', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.reject(new TypeError('failed to fetch'));
    await flush();

    expect(h.els.banner.classList.contains('visible')).toBe(true);
    expect(h.els.banner.querySelector('p')?.textContent).toContain(SERVER_DOWN_MESSAGE);
    expect(h.els.toggle.textContent).toBe('Stop'); // the capture didn't stop

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[1]!.resolve(okJson({ text: 'seconda ok' }));
    await flush();
    expect(h.els.out.value).toBe('seconda ok');
  });

  it('a final that transcribes as just the non-speech marker ([BLANK_AUDIO]) produces empty text: appendFinal no-op', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve(okJson({ text: '[BLANK_AUDIO]' }));
    await flush();

    expect(h.els.out.value).toBe('');
    expect(h.els.status.textContent).toBe('listening');
  });

  it('an ok response with malformed JSON: empty text, no error thrown', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('unexpected token');
      },
      text: async () => 'non-json',
    });
    await flush();

    expect(h.els.out.value).toBe('');
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
  });

  it('a non-ok response with an unreadable body: TranscribeHttpError with an empty body, still logged', async () => {
    const h = await mount();
    await clickToggle(h);

    h.feed(loud(8000));
    h.feed(silence(HANGOVER_SAMPLES));
    inferenceCalls(h.calls)[0]!.resolve({
      ok: false,
      status: 503,
      text: async () => {
        throw new Error('stream already consumed');
      },
      json: async () => {
        throw new Error('never called');
      },
    });
    await flush();

    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      'Transcription (final) failed, utterance dropped:',
      expect.objectContaining({ name: 'TranscribeHttpError', status: 503, body: '' }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* coverage closer: branches reachable only via a second, direct invocation   */
/* of a real export, not through the UI (README §9)                           */
/* -------------------------------------------------------------------------- */

describe('ensureLabelPermission: idempotence', () => {
  it('a second call in the same session is a no-op (permission already unlocked)', async () => {
    const h = await mount();
    const stream = await lastGetUserMediaStream(h); // the boot call has already stopped its own tracks
    expect(stream.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    // Dynamic import AFTER mount(): resolves from the module cache that main.ts just
    // populated via vi.resetModules(), so it's the SAME instance of ui/devices.ts (the same
    // `labelPermissionGranted`) used at boot — not a disconnected copy.
    const { ensureLabelPermission } = await import('../../src/ui/devices');

    const callsBefore = h.media!.getUserMedia.mock.calls.length;
    await ensureLabelPermission();
    expect(h.media!.getUserMedia.mock.calls.length).toBe(callsBefore); // no new call: early return
  });
});
