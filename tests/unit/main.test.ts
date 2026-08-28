/**
 * Wiring for main.ts: 453 lines with side effects on import (resolves the DOM ids and
 * calls init()). The mocked boundary is capture/client/devices; segmenter, queue, wav and
 * transcript stay real so the test exercises the actual pipeline, not a double.
 *
 * Every test rebuilds the DOM from the REAL markup in index.html (no hand-copy: an id
 * renamed in index.html must break the test) and re-imports main.ts from scratch via
 * vi.resetModules(), because main.ts has side effects on import (el() + init()).
 */
import { describe, expect, it, vi } from 'vitest';
import indexHtmlRaw from '../../index.html?raw';
import { installClipboard, silence, tone } from '../setup/fakes';
import type { Capture, CaptureOptions } from '../../src/types';

vi.mock('../../src/audio/capture', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/audio/capture')>();
  return { ...actual, startCapture: vi.fn() };
});

vi.mock('../../src/transcribe/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/transcribe/client')>();
  return { ...actual, serverAlive: vi.fn(), transcribe: vi.fn() };
});

vi.mock('../../src/ui/devices', () => ({
  ensureLabelPermission: vi.fn(),
  refreshMicSelect: vi.fn(),
  watchDeviceChanges: vi.fn(),
}));

/**
 * `startDictation` assigns `capture` BEFORE constructing the Segmenter: if the
 * constructor throws, `capture` stays set while `segmenter` stays null. It's the
 * only state in which the `segmenter?.` guards in refreshStatus and stopDictation
 * are actually reachable, and without this hook they'd be unverifiable.
 *
 * No subclassing here: `TestSegmenter` constructs and RETURNS a real Segmenter, and
 * its `prototype` IS the real one. So the `vi.spyOn(Segmenter.prototype, ...)` calls
 * scattered through the file still point at exactly the same object as before.
 */
const segmenterControl = vi.hoisted(() => ({ failNextConstruction: false }));

vi.mock('../../src/audio/segmenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/audio/segmenter')>();
  const RealSegmenter = actual.Segmenter;
  function TestSegmenter(
    ...args: ConstructorParameters<typeof RealSegmenter>
  ): InstanceType<typeof RealSegmenter> {
    if (segmenterControl.failNextConstruction) {
      segmenterControl.failNextConstruction = false;
      throw new Error('segmenter construction failed');
    }
    return new RealSegmenter(...args);
  }
  TestSegmenter.prototype = RealSegmenter.prototype;
  return { ...actual, Segmenter: TestSegmenter as unknown as typeof RealSegmenter };
});

/* --------------------------------------------------------- replicated constants */

// Verbatim copy of main.ts's private constants: the assertions must break if the
// text changes in the source.
const SERVER_START_COMMAND =
  // The port here must NOT be deduplicated with an import from main.ts: this is a
  // constant copied by hand from the private one, and the entire point of the
  // assertion is that it's a copy. Importing it would compare the constant against
  // itself and would still pass even if the banner showed the wrong port. If
  // whisper-server's port ever really changes, this line MUST break: it's the
  // drift detector that CLAUDE.md asks for with "change both or neither."
  // nosemgrep: whisper-port-8081-duplication -- deliberate verbatim copy, see above
  './build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 4 --port 8081';
const SERVER_DOWN_MESSAGE = 'Transcription server not running. Start it with:';
const MIC_DENIED_MESSAGE =
  "Microphone permission denied. Allow access from the browser settings " +
  "(padlock icon in the address bar) and reload the page. " +
  "Note: the microphone requires a secure origin (HTTPS or localhost).";

// DEFAULT_SEGMENTER_CONFIG thresholds at 16 kHz: minUtteranceMs 400, silenceHangoverMs 700,
// interimIntervalMs 1500. The tests drive the REAL segmenter with these sample counts to
// get exactly one interim or final event per "trigger".
const MIN_UTTERANCE_SAMPLES = 6400;
const HANGOVER_SAMPLES = 11200;
const INTERIM_INTERVAL_SAMPLES = 24000;
const FINAL_LOUD_SAMPLES = MIN_UTTERANCE_SAMPLES + 600; // margin above the useful threshold
const FINAL_SILENCE_SAMPLES = HANGOVER_SAMPLES + 100; // past the hangover
const INTERIM_ONSET_SAMPLES = 100;
// Segmenter.beginUtterance zeroes samplesSinceInterim AFTER queuing the onset chunk
// (see segmenter.ts): the count toward interimIntervalSamples restarts from zero at
// the IDLE->SPEAKING transition, so it's the "fill" chunk alone that must clear the
// threshold, not its sum with the onset samples.
const INTERIM_FILL_SAMPLES = INTERIM_INTERVAL_SAMPLES + 50; // margin above the interim threshold

const LOUD_AMPLITUDE = 0.5;
function loud(samples: number): Float32Array {
  return tone(samples, LOUD_AMPLITUDE);
}

/* ------------------------------------------------------------------------- DOM helpers */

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

/** Re-reads the elements from the current DOM: call after every mount(). */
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

/** Drains microtasks (and, under fake timers, any due timers) without advancing the clock. */
async function flush(): Promise<void> {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockCapture extends Capture {
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function makeCapture(sampleRate = 16000): MockCapture {
  return { sampleRate, stop: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) };
}

/**
 * Spies on an element's `textContent` setter (defined on Node.prototype in jsdom)
 * without touching the global prototype: used to prove that a "no-op" branch (an
 * early return) doesn't redraw the DOM, not just that the final value matches.
 */
function spyTextContent(el: HTMLElement): { calls: number } {
  const descriptor = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  if (!descriptor?.get || !descriptor.set) {
    throw new Error('test setup: textContent not configurable on Node.prototype');
  }
  const { get, set } = descriptor;
  const state = { calls: 0 };
  Object.defineProperty(el, 'textContent', {
    configurable: true,
    get(this: HTMLElement) {
      return get.call(this);
    },
    set(this: HTMLElement, value: string | null) {
      state.calls++;
      set.call(this, value);
    },
  });
  return state;
}

/**
 * Spies on the `style.width` setter, capturing the exact string the source writes.
 * Necessary because jsdom's CSSOM RE-SERIALIZES the value on read: assigning
 * '9.0%' and then reading `.style.width` back gives '9%' (the redundant trailing
 * zero disappears), which would hide a regression in handleLevel's one-decimal
 * rounding. This intercepts what main.ts actually assigns instead.
 */
function spyStyleWidth(el: HTMLElement): { values: string[] } {
  const proto = Object.getPrototypeOf(el.style) as CSSStyleDeclaration;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'width');
  if (!descriptor?.get || !descriptor.set) {
    throw new Error('test setup: width not configurable on CSSStyleDeclaration');
  }
  const { get, set } = descriptor;
  const state: { values: string[] } = { values: [] };
  Object.defineProperty(el.style, 'width', {
    configurable: true,
    get(this: CSSStyleDeclaration) {
      return get.call(this);
    },
    set(this: CSSStyleDeclaration, value: string) {
      state.values.push(value);
      set.call(this, value);
    },
  });
  return state;
}

/**
 * Makes assigning `.value` on the textarea also fire a synchronous 'input' event, as
 * if the browser itself generated it during a programmatic write (happens on some
 * engines with IME/extensions active). Needed to actually exercise the
 * `if (applyingProgrammatic) return;` branch of handleTextareaInput: without this, an
 * `outText.value = ...` in the tests stays a plain assignment that jsdom never
 * translates into an event, and that guard branch would never be reached.
 */
function makeValueSetDispatchInput(el: HTMLTextAreaElement): void {
  const proto = Object.getPrototypeOf(el) as HTMLTextAreaElement;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (!descriptor?.get || !descriptor.set) {
    throw new Error('test setup: value not configurable on HTMLTextAreaElement.prototype');
  }
  const { get, set } = descriptor;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return get.call(this);
    },
    set(this: HTMLTextAreaElement, value: string) {
      set.call(this, value);
      this.dispatchEvent(new Event('input', { bubbles: true }));
    },
  });
}

/**
 * Spies on a textarea's `.value` setter (defined on the prototype), counting how many
 * times it's written. Used to prove that a "no-op" guard (an early return) REALLY
 * blocks a rewrite from applyTranscriptValue, not just that the final value happens
 * to coincide with what was already there.
 */
function spyValueSetCount(el: HTMLTextAreaElement): { calls: number } {
  const proto = Object.getPrototypeOf(el) as HTMLTextAreaElement;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (!descriptor?.get || !descriptor.set) {
    throw new Error('test setup: value not configurable on HTMLTextAreaElement.prototype');
  }
  const { get, set } = descriptor;
  const state = { calls: 0 };
  Object.defineProperty(el, 'value', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return get.call(this);
    },
    set(this: HTMLTextAreaElement, value: string) {
      state.calls++;
      set.call(this, value);
    },
  });
  return state;
}

/* ------------------------------------------------------------------------- mount */

interface MountOptions {
  serverAlive?: boolean;
  ensureLabelPermissionError?: unknown;
  mics?: 'available' | 'none';
  refreshMicSelectError?: unknown;
}

interface Mounted {
  capture: typeof import('../../src/audio/capture');
  client: typeof import('../../src/transcribe/client');
  devices: typeof import('../../src/ui/devices');
  segmenter: typeof import('../../src/audio/segmenter');
}

/** Configures refreshMicSelect the way the real ui/devices module would, for the given scenario. */
function implementRefreshMicSelect(
  devices: Mounted['devices'],
  opts: { error?: unknown; mics?: 'available' | 'none' },
): void {
  vi.mocked(devices.refreshMicSelect).mockImplementation(async (select: HTMLSelectElement) => {
    if (opts.error !== undefined) throw opts.error;
    select.innerHTML = '';
    if (opts.mics === 'none') {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'No microphone found';
      empty.disabled = true;
      empty.selected = true;
      select.appendChild(empty);
      select.disabled = true;
      return;
    }
    const option = document.createElement('option');
    option.value = 'mic-1';
    option.textContent = 'Mic One';
    select.appendChild(option);
    select.value = 'mic-1';
    select.disabled = false;
  });
}

async function mount(opts: MountOptions = {}): Promise<Mounted> {
  document.body.innerHTML = bodyMarkup();
  vi.resetModules();
  // `vi.mock(...)` with a factory is hoisted once per file: resetModules() clears
  // the cache of the REAL modules but doesn't recreate the mocks' vi.fn()s, which
  // stay the same objects (with their call history) for the whole file's lifetime.
  // Without this clear, every assertion on call count/"Nth" arguments would also
  // count the calls from EVERY earlier mount() in the same file.
  vi.clearAllMocks();

  const capture = await import('../../src/audio/capture');
  const client = await import('../../src/transcribe/client');
  const devices = await import('../../src/ui/devices');
  const segmenter = await import('../../src/audio/segmenter');

  vi.mocked(client.serverAlive).mockResolvedValue(opts.serverAlive ?? true);
  vi.mocked(client.transcribe).mockResolvedValue({ text: '' });
  vi.mocked(capture.startCapture).mockResolvedValue(makeCapture());

  if (opts.ensureLabelPermissionError !== undefined) {
    vi.mocked(devices.ensureLabelPermission).mockRejectedValueOnce(opts.ensureLabelPermissionError);
  } else {
    vi.mocked(devices.ensureLabelPermission).mockResolvedValue(undefined);
  }
  implementRefreshMicSelect(devices, { error: opts.refreshMicSelectError, mics: opts.mics });
  vi.mocked(devices.watchDeviceChanges).mockReturnValue(() => {});

  await import('../../src/main');
  await flush();

  return { capture, client, devices, segmenter };
}

function lastStartCaptureOptions(mounted: Mounted): CaptureOptions {
  const calls = vi.mocked(mounted.capture.startCapture).mock.calls;
  const call = calls.at(-1);
  if (!call) throw new Error("test setup: startCapture was not called");
  return call[0];
}

function deviceChangeCallback(mounted: Mounted): () => void {
  const call = vi.mocked(mounted.devices.watchDeviceChanges).mock.calls[0];
  if (!call) throw new Error("test setup: watchDeviceChanges was not called");
  return call[0];
}

/* =================================================================================== */

describe('el() — DOM bootstrap', () => {
  it('throws with the exact message when a required id is missing from the DOM', async () => {
    document.body.innerHTML = bodyMarkupMissing('toggle');
    vi.resetModules();
    await expect(import('../../src/main')).rejects.toThrow('Element #toggle missing from the DOM.');
  });
});

describe('application state', () => {
  it('idle: no capture, no banner', async () => {
    await mount({ serverAlive: true });
    const { status } = els();
    expect(status.textContent).toBe('idle');
    expect(status.classList.contains('speaking')).toBe(false);
  });

  it("error: no capture but an active banner (server down)", async () => {
    vi.useFakeTimers();
    await mount({ serverAlive: false });
    const { status, banner } = els();
    expect(status.textContent).toBe('error');
    expect(banner.classList.contains('visible')).toBe(true);
  });

  it('listening: capture active, no speech, empty queue', async () => {
    await mount();
    const { toggle, status } = els();
    toggle.click();
    await flush();
    expect(status.textContent).toBe('listening');
  });

  it('speaking: a frame above threshold moves the state to "speaking"', async () => {
    const mounted = await mount();
    const { toggle, status } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);
    onFrames(loud(200));
    expect(status.textContent).toBe('speaking');
    expect(status.classList.contains('speaking')).toBe(true);
  });

  it('transcribing…: capture active, one job in flight, not speaking', async () => {
    const mounted = await mount();
    const { toggle, status } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    const pending = deferred<{ text: string }>();
    vi.mocked(mounted.client.transcribe).mockReturnValueOnce(pending.promise);

    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));

    expect(status.textContent).toBe('transcribing…');
    expect(status.classList.contains('speaking')).toBe(false);

    pending.resolve({ text: '' });
    await flush();
  });

  it("transcribing… even with capture stopped: the last utterance stays in flight after Stop", async () => {
    const mounted = await mount();
    const { toggle, status } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    onFrames(loud(FINAL_LOUD_SAMPLES)); // speech without hangover: stays "in flight" through Stop's flush

    const pending = deferred<{ text: string }>();
    vi.mocked(mounted.client.transcribe).mockReturnValueOnce(pending.promise);

    toggle.click(); // Stop -> segmenter.flush() emits the leftover final
    await flush();

    expect(status.textContent).toBe('transcribing…');
    expect(toggle.textContent).toBe('Start');

    pending.resolve({ text: 'coda' });
    await flush();
  });

  it("setStatus doesn't rewrite textContent if the state hasn't changed", async () => {
    const mounted = await mount();
    const { toggle, status } = els();
    toggle.click();
    await flush(); // state -> 'listening'
    const { onFrames } = lastStartCaptureOptions(mounted);

    const spy = spyTextContent(status);
    onFrames(silence(10));
    onFrames(silence(10));
    expect(spy.calls).toBe(0); // same state 'listening': no rewrite

    onFrames(loud(200)); // a real transition
    expect(spy.calls).toBe(1);
    expect(status.textContent).toBe('speaking');
  });
});

describe('banner', () => {
  it('mic and server are independent causes: two separate <p>s, the server banner has <code>, the mic one does not', async () => {
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: false });
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, banner } = els();

    toggle.click();
    await flush();

    const blocks = banner.querySelectorAll('p');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.textContent).toBe(MIC_DENIED_MESSAGE);
    expect(blocks[0]!.querySelector('code')).toBeNull();
    expect(blocks[1]!.textContent).toBe(SERVER_DOWN_MESSAGE + SERVER_START_COMMAND);
    expect(blocks[1]!.querySelector('code')!.textContent).toBe(SERVER_START_COMMAND);
  });

  it("hideBanner on an already-null cause is a no-op: renderBanner is not called again", async () => {
    await mount(); // mic ok, server ok: no banner was ever shown
    const { toggle, banner } = els();
    const spy = spyTextContent(banner);

    toggle.click(); // startDictation calls hideBanner('mic') regardless
    await flush();

    expect(spy.calls).toBe(0);
    expect(banner.classList.contains('visible')).toBe(false);
  });
});

describe('startCapture fails', () => {
  it('NotAllowedError: permission-denied message, no <code>, capture not started', async () => {
    const mounted = await mount();
    const err = new DOMException('nope', 'NotAllowedError');
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce(err);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, banner } = els();

    toggle.click();
    await flush();

    expect(banner.querySelector('p')!.textContent).toBe(MIC_DENIED_MESSAGE);
    expect(banner.querySelector('code')).toBeNull();
    expect(toggle.textContent).toBe('Start');
    expect(consoleErrorSpy).toHaveBeenCalledWith('Microphone capture error:', err);
  });

  it("NotFoundError: is NOT treated as permission denied, uses describeError's generic message", async () => {
    // instance true / name false: only with a DOMException whose name differs from
    // 'NotAllowedError' does the `name === 'NotAllowedError'` operand diverge from
    // `instanceof DOMException`, telling && apart from ||. Real-world case: getUserMedia
    // rejects with NotFoundError when no microphone is attached to the system.
    //
    // jsdom's DOMException is not `instanceof Error` in this environment: describeError
    // therefore falls onto the `String(err)` branch, which for a DOMException includes
    // the "NotFoundError: " prefix (unlike `.message`, which would be just the text).
    const mounted = await mount();
    const err = new DOMException('device not found', 'NotFoundError');
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce(err);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, banner } = els();

    toggle.click();
    await flush();

    expect(banner.querySelector('p')!.textContent).toBe(
      'Could not access the microphone: NotFoundError: device not found. ' +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
    expect(banner.querySelector('code')).toBeNull();
  });

  it("describeError with an Error instance: uses err.message", async () => {
    const mounted = await mount();
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce(new Error('audio card missing'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, banner } = els();

    toggle.click();
    await flush();

    expect(banner.querySelector('p')!.textContent).toBe(
      'Could not access the microphone: audio card missing. ' +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
  });

  it('describeError with a non-Error value (a string): uses String(err)', async () => {
    const mounted = await mount();
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce('string boom');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, banner } = els();

    toggle.click();
    await flush();

    expect(banner.querySelector('p')!.textContent).toBe(
      'Could not access the microphone: string boom. ' +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
  });
});

describe('sample-rate warning', () => {
  it("logs a warning when the AudioContext's actual sample rate isn't 16000", async () => {
    const mounted = await mount();
    vi.mocked(mounted.capture.startCapture).mockResolvedValueOnce(makeCapture(48000));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { toggle } = els();

    toggle.click();
    await flush();

    expect(warnSpy).toHaveBeenCalledWith(
      'Actual microphone sample rate: 48000 Hz (expected 16000 Hz). Applying fallback resampling.',
    );
  });

  it("sample rate exactly 16000 (makeCapture's default): no warning", async () => {
    await mount(); // makeCapture()'s default: sampleRate 16000, matches TARGET_SAMPLE_RATE
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { toggle } = els();

    toggle.click();
    await flush();

    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('server polling', () => {
  it("server down at boot: banner visible, polls every 5000 ms, recovery stops it", async () => {
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: false });
    const { banner } = els();

    expect(banner.classList.contains('visible')).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4999);
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(1); // below the threshold: no probe yet

    await vi.advanceTimersByTimeAsync(1); // completes the exact 5000 ms
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(2);
    expect(banner.classList.contains('visible')).toBe(true); // still down

    vi.mocked(mounted.client.serverAlive).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(3);
    expect(banner.classList.contains('visible')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(3); // no further probe
  });

  it("startServerPolling is a no-op if polling is already active (no second interval)", async () => {
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: false });
    expect(vi.getTimerCount()).toBe(1);

    const { toggle, banner } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockRejectedValueOnce(new Error('network unreachable'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bannerSpy = spyTextContent(banner);

    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Transcription (final) failed, utterance dropped:',
      expect.any(Error),
    );
    expect(vi.getTimerCount()).toBe(1); // no second setInterval
    expect(bannerSpy.calls).toBe(0); // renderBanner not called a second time
  });

  it("two poll ticks in flight together: the second stopServerPolling (already stopped by the first) is a safe no-op", async () => {
    // If serverAlive() takes longer than SERVER_RETRY_MS to respond, the interval (not
    // yet stopped) can fire a second time before the first attempt resolves: two
    // checkServerRecovered calls end up in flight together. When both come back
    // "alive," the second stopServerPolling finds serverPollTimer already cleared by
    // the first.
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: false }); // consumes the 1st call (boot, false)
    const { banner } = els();
    expect(vi.getTimerCount()).toBe(1);

    const first = deferred<boolean>();
    const second = deferred<boolean>();
    vi.mocked(mounted.client.serverAlive).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');

    await vi.advanceTimersByTimeAsync(5000); // 1st tick: suspends on `first`, the interval stays active
    await vi.advanceTimersByTimeAsync(5000); // 2nd tick: suspends on `second`
    expect(vi.mocked(mounted.client.serverAlive)).toHaveBeenCalledTimes(3); // boot + 2 ticks

    first.resolve(true); // the 1st tick resolves first: actually stops the polling
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(banner.classList.contains('visible')).toBe(false);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1); // the `=== null` guard let only this one through

    second.resolve(true); // the 2nd tick arrives later: stopServerPolling(already null) is a no-op
    await flush();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1); // still 1: the guard blocked the 2nd call
    expect(banner.classList.contains('visible')).toBe(false); // no effect, no exception
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the queue's onError", () => {
  it("TranscribeHttpError doesn't start server polling; capture stays alive", async () => {
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: true });
    const { toggle } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockRejectedValueOnce(
      new mounted.client.TranscribeHttpError(500, 'internal error'),
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Transcription (final) failed, utterance dropped:',
      expect.any(mounted.client.TranscribeHttpError),
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(els().banner.classList.contains('visible')).toBe(false);
    expect(els().toggle.textContent).toBe('Stop'); // invariant: capture is never stopped by an error
  });

  it('a non-HTTP error starts server polling; capture stays alive', async () => {
    vi.useFakeTimers();
    const mounted = await mount({ serverAlive: true });
    const { toggle } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockRejectedValueOnce(new Error('fetch failed'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Transcription (final) failed, utterance dropped:',
      expect.any(Error),
    );
    expect(vi.getTimerCount()).toBe(1);
    expect(els().banner.classList.contains('visible')).toBe(true);
    expect(els().toggle.textContent).toBe('Stop');
  });
});

describe('toggle button', () => {
  it('Start: calls startCapture with the selected deviceId and the callbacks, then switches to "Stop"', async () => {
    const mounted = await mount();
    const { toggle, mic } = els();

    toggle.click();
    await flush();

    expect(vi.mocked(mounted.capture.startCapture)).toHaveBeenNthCalledWith(1, {
      deviceId: 'mic-1',
      onFrames: expect.any(Function),
      onLevel: expect.any(Function),
    });
    expect(toggle.textContent).toBe('Stop');
    expect(mic.disabled).toBe(true);
  });

  it("no microphone selected in <select>: deviceId is undefined", async () => {
    const mounted = await mount();
    const { toggle, mic } = els();
    mic.value = 'does-not-exist'; // a value with no matching <option> empties .value

    toggle.click();
    await flush();

    expect(lastStartCaptureOptions(mounted).deviceId).toBeUndefined();
  });

  it('second click stops: the UI is already "stopped" before stop() resolves, then stop() is awaited', async () => {
    const mounted = await mount();
    const myCapture = makeCapture();
    const stopDeferred = deferred<void>();
    myCapture.stop.mockReturnValueOnce(stopDeferred.promise);
    vi.mocked(mounted.capture.startCapture).mockResolvedValueOnce(myCapture);
    const { toggle, vuBar } = els();

    toggle.click();
    await flush();
    expect(toggle.textContent).toBe('Stop');

    toggle.click(); // stopDictation: updates the UI BEFORE awaiting stop()
    await Promise.resolve();
    await Promise.resolve();

    expect(vuBar.style.width).toBe('0%');
    expect(toggle.textContent).toBe('Start');
    expect(myCapture.stop).toHaveBeenCalledTimes(1);

    stopDeferred.resolve();
    await flush();
  });

  it("a second click during an in-progress start is a no-op (the busy guard)", async () => {
    const mounted = await mount();
    const startDeferred = deferred<Capture>();
    vi.mocked(mounted.capture.startCapture).mockReturnValueOnce(startDeferred.promise);
    const { toggle } = els();

    toggle.click(); // suspended on startCapture
    expect(toggle.disabled).toBe(true);

    // The button is disabled here: jsdom's `.click()` (per the HTML spec) doesn't
    // fire the event at all on a disabled element, so it wouldn't exercise
    // toggleDictation's `if (busy) return;` guard, only the button's disabled state.
    // dispatchEvent bypasses that filter and actually invokes the listener a second time.
    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(vi.mocked(mounted.capture.startCapture)).toHaveBeenCalledTimes(1); // busy guard: no second call

    startDeferred.resolve(makeCapture());
    await flush();

    expect(toggle.textContent).toBe('Stop');
    expect(toggle.disabled).toBe(false);
  });
});

describe('handleFrames', () => {
  it("without a segmenter (after Stop) it's a no-op: doesn't throw and doesn't call Segmenter.push", async () => {
    const mounted = await mount();
    const { toggle } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    toggle.click(); // Stop: segmenter goes back to null
    await flush();

    const pushSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'push');
    expect(() => onFrames(loud(100))).not.toThrow();
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it("rate === 16000: the frame reaches the segmenter with the same identity (no resampling)", async () => {
    const mounted = await mount(); // makeCapture()'s default: sampleRate 16000
    const pushSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'push');
    const { toggle } = els();

    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    const frame = loud(320);
    onFrames(frame);

    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy.mock.calls[0]![0]).toBe(frame);
  });

  it('rate !== 16000: the frame is resampled to 16000 before the push (length changed)', async () => {
    const mounted = await mount();
    vi.mocked(mounted.capture.startCapture).mockResolvedValueOnce(makeCapture(8000));
    const pushSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'push');
    const { toggle } = els();

    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    const frame = loud(1600); // 1600 samples @ 8000 Hz -> 3200 @ 16000 Hz
    onFrames(frame);

    expect(pushSpy).toHaveBeenCalledTimes(1);
    const received = pushSpy.mock.calls[0]![0];
    expect(received).not.toBe(frame);
    expect(received.length).toBe(3200);
  });
});

describe('handleLevel — VU meter', () => {
  it('writes the width as a percentage with one decimal place, clamped to 100%', async () => {
    const mounted = await mount();
    const { toggle, vuBar } = els();
    toggle.click();
    await flush();
    const onLevel = lastStartCaptureOptions(mounted).onLevel!;
    // Reading vuBar.style.width back isn't enough: jsdom's CSSOM re-serializes the
    // value and drops the redundant ".0" ('9.0%' read back comes out as '9%'), which
    // would hide a regression in the one-decimal rounding. spyStyleWidth captures the
    // exact string the source assigns instead.
    const spy = spyStyleWidth(vuBar);

    onLevel(0.0009); // sqrt*3 = 0.09 -> 9.0%
    expect(spy.values.at(-1)).toBe('9.0%');

    onLevel(0.01); // sqrt*3 = 0.3 -> 30.0%
    expect(spy.values.at(-1)).toBe('30.0%');

    onLevel(1); // sqrt*3 = 3, clamped to 1 -> 100.0%
    expect(spy.values.at(-1)).toBe('100.0%');

    expect(spy.values).toEqual(['9.0%', '30.0%', '100.0%']);
  });
});

describe('latency badge', () => {
  it('final: "final <ms> ms" with rounded ms', async () => {
    const mounted = await mount();
    const { toggle, latency } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1234.6);
    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'ciao' });

    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(latency.textContent).toBe('final 235 ms');
  });

  it('interim: "interim <ms> ms" with rounded ms', async () => {
    const mounted = await mount();
    const { toggle, latency } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.spyOn(performance, 'now').mockReturnValueOnce(2000).mockReturnValueOnce(2099.4);
    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'parziale' });

    onFrames(loud(INTERIM_ONSET_SAMPLES));
    onFrames(loud(INTERIM_FILL_SAMPLES));
    await flush();

    expect(latency.textContent).toBe('interim 99 ms');
  });
});

describe('transcript textarea', () => {
  it("a programmatic update (an incoming final) doesn't count as a user edit", async () => {
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);
    const resetSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'reset');

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'primo' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('primo');
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it("a synchronous 'input' event fired during a programmatic write is ignored by the applyingProgrammatic guard", async () => {
    // With a plain assignment (`out.value = x`) jsdom never generates an 'input' event:
    // the `if (applyingProgrammatic) return;` branch of handleTextareaInput would never
    // actually fire. makeValueSetDispatchInput simulates an engine that fires it anyway,
    // in the same synchronous instant in which applyTranscriptValue is writing `outText.value`.
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);
    const resetSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'reset');

    makeValueSetDispatchInput(out);

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'ciao' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('ciao'); // the final is applied regardless
    expect(resetSpy).not.toHaveBeenCalled(); // the guard blocked handleTextareaInput's body

    // discardInterims wasn't mistakenly left true: a subsequent interim still shows up.
    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'parziale' });
    onFrames(loud(INTERIM_ONSET_SAMPLES));
    onFrames(loud(INTERIM_FILL_SAMPLES));
    await flush();
    expect(out.value).toBe('ciao parziale');
  });

  it('a real "input" event: resets the segmenter, discards the next interim but not the final', async () => {
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);
    const resetSpy = vi.spyOn(mounted.segmenter.Segmenter.prototype, 'reset');

    // an interim is already in flight at the moment of the edit
    const pendingInterim = deferred<{ text: string }>();
    vi.mocked(mounted.client.transcribe).mockReturnValueOnce(pendingInterim.promise);
    onFrames(loud(INTERIM_ONSET_SAMPLES));
    onFrames(loud(INTERIM_FILL_SAMPLES));
    await flush();

    out.value = 'testo scritto a mano';
    // Installed AFTER the manual assignment above: it only counts `.value` rewrites
    // triggered by the DISPATCH, i.e. by any (improper) applyTranscriptValue call
    // re-invoked from transcript.adoptUserEdit(). If applyTranscriptValue's
    // `adoptingUserEdit` guard (L194) or the `adoptingUserEdit = true` assignment
    // before the call (L227) were broken, that rewrite would really happen: 0 calls
    // is the proof that the guard blocked applyTranscriptValue, not just that the
    // final value happens to coincide by coincidence.
    const valueSetSpy = spyValueSetCount(out);
    out.dispatchEvent(new Event('input', { bubbles: true }));

    expect(valueSetSpy.calls).toBe(0);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(out.value).toBe('testo scritto a mano');

    pendingInterim.resolve({ text: 'interim vecchio ignorato' });
    await flush();
    expect(out.value).toBe('testo scritto a mano'); // interim in flight discarded

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'finale nuovo' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();
    expect(out.value).toBe('testo scritto a mano finale nuovo'); // the final is not discarded
  });

  it('applyTranscriptValue: caret at the end -> caret and scroll follow the end of the text', async () => {
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'Ciao' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();
    expect(out.value).toBe('Ciao');
    expect(out.selectionStart).toBe(4);
    expect(out.selectionEnd).toBe(4);

    out.scrollTop = 777; // sentinel: must be overwritten by scrollHeight

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'mondo' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('Ciao mondo');
    expect(out.selectionStart).toBe(10);
    expect(out.selectionEnd).toBe(10);
    expect(out.scrollTop).toBe(out.scrollHeight); // rewritten: follows scrollHeight (0 in jsdom)
  });

  it("applyTranscriptValue: caret in the middle -> the user's selection and scroll stay untouched", async () => {
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'Ciao' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();
    expect(out.value).toBe('Ciao');

    out.selectionStart = 1;
    out.selectionEnd = 1;
    out.scrollTop = 500;

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'mondo' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('Ciao mondo');
    expect(out.selectionStart).toBe(1);
    expect(out.selectionEnd).toBe(1);
    expect(out.scrollTop).toBe(500); // untouched
  });
});

describe('Clear button', () => {
  it("empties the textarea immediately; an interim already in flight at the time of the click doesn't repopulate it", async () => {
    const mounted = await mount();
    const { toggle, clear, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    const pendingInterim = deferred<{ text: string }>();
    vi.mocked(mounted.client.transcribe).mockReturnValueOnce(pendingInterim.promise);
    onFrames(loud(INTERIM_ONSET_SAMPLES));
    onFrames(loud(INTERIM_FILL_SAMPLES));
    await flush();

    clear.click();
    expect(out.value).toBe('');

    pendingInterim.resolve({ text: 'interim vecchio' });
    await flush();
    expect(out.value).toBe(''); // discarded: discardInterims set by Clear
  });
});

describe('Copy button', () => {
  it('success: "Copied!" immediately, then back to "Copy" after exactly 1500 ms', async () => {
    vi.useFakeTimers();
    await mount();
    installClipboard();
    const { copy } = els();

    copy.click();
    await flush();
    expect(copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1499);
    expect(copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1);
    expect(copy.textContent).toBe('Copy');
  });

  it("writeText fails: falls back to execCommand('copy'), still \"Copied!\", no orphaned node", async () => {
    vi.useFakeTimers();
    await mount();
    const clip = installClipboard({ writeTextError: new Error('denied') });
    const { copy } = els();
    const childrenBefore = document.body.childElementCount;

    copy.click();
    await flush();

    expect(clip.execCommand).toHaveBeenCalledWith('copy');
    expect(copy.textContent).toBe('Copied!');
    expect(document.body.childElementCount).toBe(childrenBefore); // temporary textarea removed
  });

  it('writeText and execCommand both fail: "Copy failed" and console.error', async () => {
    vi.useFakeTimers();
    await mount();
    const execErr = new Error('execCommand denied');
    installClipboard({ writeTextError: new Error('denied'), execCommandError: execErr });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { copy } = els();

    copy.click();
    await flush();

    expect(copy.textContent).toBe('Copy failed');
    expect(consoleErrorSpy).toHaveBeenCalledWith('Clipboard copy failed:', execErr);
  });

  it("a second click while feedback is pending cancels the old timer and starts a new one", async () => {
    vi.useFakeTimers();
    await mount();
    installClipboard();
    const { copy } = els();

    copy.click();
    await flush();
    expect(copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1000); // 500 ms left on the first timer

    copy.click();
    await flush();
    expect(vi.getTimerCount()).toBe(1); // replaced, not stacked

    await vi.advanceTimersByTimeAsync(500); // the old timer would have fired here, if not cancelled
    expect(copy.textContent).toBe('Copied!');

    await vi.advanceTimersByTimeAsync(1000); // completes the new timer's 1500 ms
    expect(copy.textContent).toBe('Copy');
  });
});

describe('device initialization', () => {
  it("ensureLabelPermission rejected: treated as a capture error, refreshMicrophones runs anyway", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('permission denied');
    const mounted = await mount({ ensureLabelPermissionError: err });
    const { banner } = els();

    expect(banner.querySelector('p')!.textContent).toBe(
      'Could not access the microphone: permission denied. ' +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
    expect(vi.mocked(mounted.devices.refreshMicSelect)).toHaveBeenCalledTimes(1);
  });

  it("refreshMicSelect throwing at boot: micsAvailable false, logged, select and toggle disabled", async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('enumerateDevices failed');
    await mount({ refreshMicSelectError: err });
    const { mic, toggle } = els();

    expect(consoleErrorSpy).toHaveBeenCalledWith('Could not enumerate microphones:', err);
    expect(mic.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
  });

  it('the devicechange callback calls refreshMicrophones again', async () => {
    const mounted = await mount();
    const before = vi.mocked(mounted.devices.refreshMicSelect).mock.calls.length;

    deviceChangeCallback(mounted)();
    await flush();

    expect(vi.mocked(mounted.devices.refreshMicSelect).mock.calls.length).toBe(before + 1);
  });

  it("the select stays disabled during capture even if refreshMicrophones finds microphones", async () => {
    const mounted = await mount();
    const { toggle, mic } = els();
    toggle.click();
    await flush();
    expect(mic.disabled).toBe(true);

    deviceChangeCallback(mounted)(); // refreshMicSelect (default) still finds the microphone
    await flush();
    expect(mic.disabled).toBe(true); // capture !== null wins regardless
  });

  it("the toggle is disabled with no microphones, enables when they appear, stays enabled during capture even if they disappear", async () => {
    const mounted = await mount({ mics: 'none' });
    const { toggle } = els();
    expect(toggle.disabled).toBe(true);

    implementRefreshMicSelect(mounted.devices, { mics: 'available' });
    deviceChangeCallback(mounted)();
    await flush();
    expect(toggle.disabled).toBe(false);

    toggle.click(); // starts the capture
    await flush();
    expect(toggle.disabled).toBe(false);

    implementRefreshMicSelect(mounted.devices, { mics: 'none' });
    deviceChangeCallback(mounted)();
    await flush();
    expect(toggle.disabled).toBe(false); // "Stop" always stays clickable during capture
  });
});

/* =================================================================================== */

describe('remaining wiring branches', () => {
  it('boot: until the microphones are known the toggle stays disabled and the state is idle', async () => {
    // No flush(): this observes the synchronous window between init() and the
    // resolution of initDevices/checkServerOnBoot, the only moment where
    // micsAvailable is still false.
    document.body.innerHTML = bodyMarkup();
    vi.resetModules();
    vi.clearAllMocks();

    const devices = await import('../../src/ui/devices');
    const client = await import('../../src/transcribe/client');
    vi.mocked(devices.ensureLabelPermission).mockReturnValue(new Promise<void>(() => {}));
    vi.mocked(devices.refreshMicSelect).mockReturnValue(new Promise<void>(() => {}));
    vi.mocked(devices.watchDeviceChanges).mockReturnValue(() => {});
    vi.mocked(client.serverAlive).mockReturnValue(new Promise<boolean>(() => {}));

    await import('../../src/main');

    const { toggle, status } = els();
    expect(toggle.disabled).toBe(true);
    expect(status.textContent).toBe('idle');
  });

  it("init() aligns currentStatus: a subsequent refreshStatus on an unchanged state doesn't touch the DOM", async () => {
    // index.html starts with "idle" already hand-written: the only observable
    // effect of refreshStatus() at boot is having populated currentStatus, which
    // makes the following idle->idle transition a no-op.
    await mount({ serverAlive: true });
    const { status, clear } = els();
    const statusWrites = spyTextContent(status);

    clear.click();

    expect(statusWrites.calls).toBe(0);
  });

  it('the microphone select is locked during capture, and selectable again at Stop', async () => {
    await mount({ mics: 'available' });
    const { toggle, mic } = els();
    expect(mic.disabled).toBe(false);

    toggle.click();
    await flush();
    expect(mic.disabled).toBe(true); // stream open: changing the device is forbidden

    toggle.click();
    await flush();
    expect(mic.disabled).toBe(false);
  });

  it("a selection that touches the end without starting there: caret and scroll stay put", async () => {
    // wasAtEnd requires BOTH ends to be at the end. A 3..4 selection on "ciao"
    // only has selectionEnd at the end: the new text must not steal the caret.
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'ciao' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();
    expect(out.value).toBe('ciao');

    out.selectionStart = 3;
    out.selectionEnd = 4;

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'ancora' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('ciao ancora');
    expect(out.selectionStart).toBe(3);
    expect(out.selectionEnd).toBe(4);
  });

  it('a manual edit after a programmatic update is still recognized as an edit', async () => {
    // applyTranscriptValue raises applyingProgrammatic and MUST lower it again: if
    // it stayed high, every subsequent user input would be mistaken for one of our
    // own writes.
    const mounted = await mount();
    const { toggle, out } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'ciao' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();
    expect(out.value).toBe('ciao');

    out.value = 'ciao modificato';
    out.dispatchEvent(new Event('input'));

    vi.mocked(mounted.client.transcribe).mockResolvedValueOnce({ text: 'nuovo' });
    onFrames(loud(FINAL_LOUD_SAMPLES));
    onFrames(silence(FINAL_SILENCE_SAMPLES));
    await flush();

    expect(out.value).toBe('ciao modificato nuovo');
  });

  it("manual edit with no active capture: still adopted, there's no segmenter to reset", async () => {
    vi.useFakeTimers();
    await mount();
    const clip = installClipboard();
    const { out, copy } = els();

    out.value = 'scritto a mano';
    out.dispatchEvent(new Event('input'));

    // Proof that adoptUserEdit actually ran: the transcript, not the textarea, feeds Copy.
    copy.click();
    await flush();
    expect(clip.writeText).toHaveBeenCalledWith('scritto a mano');
  });

  it('Clear with no active capture: empties the manually adopted text', async () => {
    await mount();
    const { out, clear } = els();

    out.value = 'scritto a mano';
    out.dispatchEvent(new Event('input'));
    expect(out.value).toBe('scritto a mano');

    clear.click();
    expect(out.value).toBe('');
  });

  it('Clear while speaking: the state immediately returns to "listening"', async () => {
    // queue.clear() notifies the stats (hence refreshStatus) BEFORE segmenter.reset()
    // lowers `speaking`: without the final refreshStatus the state would stay "speaking".
    const mounted = await mount();
    const { toggle, status, clear } = els();
    toggle.click();
    await flush();
    const { onFrames } = lastStartCaptureOptions(mounted);

    onFrames(loud(200));
    expect(status.textContent).toBe('speaking');

    clear.click();
    expect(status.textContent).toBe('listening');
  });

  it('a successful start clears the microphone banner without leaving residue', async () => {
    const mounted = await mount({ mics: 'available' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(mounted.capture.startCapture).mockRejectedValueOnce(
      new DOMException('nope', 'NotAllowedError'),
    );
    const { toggle, banner } = els();

    toggle.click();
    await flush();
    expect(banner.textContent).toBe(MIC_DENIED_MESSAGE);

    toggle.click();
    await flush();
    expect(banner.textContent).toBe('');
    expect(banner.childElementCount).toBe(0);
  });

  it('legacy fallback: the temporary textarea is out of flow, invisible, and selected', async () => {
    vi.useFakeTimers();
    await mount();
    installClipboard({ writeTextError: new Error('denied') });
    const { copy } = els();

    const captured: { temp?: HTMLTextAreaElement; selectCalls: number } = { selectCalls: 0 };
    const realCreateElement = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = realCreateElement(tag);
      if (tag === 'textarea') {
        const textarea = el as HTMLTextAreaElement;
        textarea.select = (): void => {
          captured.selectCalls += 1;
        };
        captured.temp = textarea;
      }
      return el;
    }) as typeof document.createElement);

    copy.click();
    await flush();
    createSpy.mockRestore();

    expect(captured.temp).toBeDefined();
    // Out of flow and invisible: without these two the page scrolls and flickers on click.
    expect(captured.temp?.style.position).toBe('fixed');
    expect(captured.temp?.style.opacity).toBe('0');
    // Without select() execCommand('copy') would copy an empty selection.
    expect(captured.selectCalls).toBe(1);
  });

  it("first copy feedback: there's no timer to cancel yet", async () => {
    vi.useFakeTimers();
    await mount();
    installClipboard();
    const { copy } = els();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    copy.click();
    await flush();

    expect(copy.textContent).toBe('Copied!');
    expect(clearTimeoutSpy).not.toHaveBeenCalled();
  });

  it('Segmenter constructor fails: capture stays alive without a segmenter, Stop stays clean', async () => {
    // startDictation assigns `capture` before constructing the Segmenter: it's the
    // only state in which `segmenter?.speaking` (refreshStatus) and
    // `segmenter?.flush()` (stopDictation) actually see a null segmenter with an
    // open capture.
    const mounted = await mount({ mics: 'available' });
    const started = makeCapture();
    vi.mocked(mounted.capture.startCapture).mockResolvedValueOnce(started);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, status, banner } = els();

    segmenterControl.failNextConstruction = true;
    toggle.click();
    await flush();

    expect(status.textContent).toBe('listening');
    expect(banner.querySelector('p')!.textContent).toContain('segmenter construction failed');

    // Capture alive but without a segmenter: frames that keep arriving from the
    // worklet are silently dropped, they don't kill the capture.
    const { onFrames } = lastStartCaptureOptions(mounted);
    expect(() => onFrames(loud(100))).not.toThrow();
    expect(status.textContent).toBe('listening');

    toggle.click();
    await flush();

    expect(started.stop).toHaveBeenCalledTimes(1);
    expect(toggle.textContent).toBe('Start');
    expect(status.textContent).toBe('error'); // the microphone banner is still on screen
  });
});
