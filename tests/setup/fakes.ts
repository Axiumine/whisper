/**
 * Test doubles for the Web APIs jsdom doesn't implement: Web Audio
 * (AudioContext / AudioWorkletNode), MediaDevices, clipboard, execCommand.
 *
 * Verified present in this environment (jsdom 30 + vitest 4 + node 24):
 * `fetch`, `FormData`, `Blob.arrayBuffer`, `DOMException`,
 * `AbortSignal.timeout` and `AbortSignal.any` already exist and must NOT be
 * replaced — a double of those would end up testing the double instead of
 * the code.
 *
 * Every `install*` returns its own handle and tears itself down:
 * `environment.ts` calls `vi.unstubAllGlobals()` after each test.
 */
import { vi } from 'vitest';

/* ------------------------------------------------------------ MediaStream */

export class FakeMediaStreamTrack {
  readonly kind = 'audio';
  readonly stop = vi.fn<() => void>();
}

export class FakeMediaStream {
  readonly tracks: FakeMediaStreamTrack[];

  constructor(trackCount = 1) {
    this.tracks = Array.from({ length: trackCount }, () => new FakeMediaStreamTrack());
  }

  getTracks(): FakeMediaStreamTrack[] {
    return this.tracks;
  }
}

/* -------------------------------------------------------------- Web Audio */

/** Minimal audio node: only connect/disconnect matter, and only as spies. */
export class FakeAudioNode {
  readonly connect = vi.fn<(dest: unknown) => unknown>();
  readonly disconnect = vi.fn<() => void>();
}

export class FakeGainNode extends FakeAudioNode {
  readonly gain = { value: 1 };
}

/** `port` of an AudioWorkletNode: the test emits PCM chunks via `emit()`. */
export class FakePort {
  onmessage: ((ev: MessageEvent<Float32Array>) => void) | null = null;
  readonly postMessage = vi.fn<(data: unknown) => void>();

  /** Simulates a PCM chunk arriving from the worklet. */
  emit(data: Float32Array): void {
    this.onmessage?.({ data } as MessageEvent<Float32Array>);
  }
}

export class FakeAudioWorkletNode extends FakeAudioNode {
  readonly port = new FakePort();

  constructor(
    readonly context: FakeAudioContext,
    readonly processorName: string,
  ) {
    super();
  }
}

export interface FakeAudioContextOptions {
  /** Sample rate the context actually reports, to simulate a browser that ignores the target. */
  actualSampleRate?: number;
  /** Error thrown by `audioWorklet.addModule`, for the cleanup path. */
  addModuleError?: unknown;
  /** Error thrown by `resume`, for the cleanup path after wiring. */
  resumeError?: unknown;
}

export class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static options: FakeAudioContextOptions = {};

  readonly requestedOptions: AudioContextOptions | undefined;
  readonly sampleRate: number;
  state: 'running' | 'closed' | 'suspended' = 'suspended';
  readonly destination = new FakeAudioNode();

  readonly addModule = vi.fn<(url: unknown) => Promise<void>>(async (_url) => {
    if (FakeAudioContext.options.addModuleError !== undefined) {
      throw FakeAudioContext.options.addModuleError;
    }
  });
  readonly audioWorklet = { addModule: this.addModule };

  readonly sources: FakeAudioNode[] = [];
  readonly gains: FakeGainNode[] = [];

  readonly resume = vi.fn<() => Promise<void>>(async () => {
    if (FakeAudioContext.options.resumeError !== undefined) {
      throw FakeAudioContext.options.resumeError;
    }
    this.state = 'running';
  });

  readonly close = vi.fn<() => Promise<void>>(async () => {
    this.state = 'closed';
  });

  constructor(options?: AudioContextOptions) {
    this.requestedOptions = options;
    this.sampleRate = FakeAudioContext.options.actualSampleRate ?? options?.sampleRate ?? 48000;
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource(_stream: unknown): FakeAudioNode {
    const node = new FakeAudioNode();
    this.sources.push(node);
    return node;
  }

  createGain(): FakeGainNode {
    const node = new FakeGainNode();
    this.gains.push(node);
    return node;
  }
}

export interface WebAudioHandle {
  contexts: FakeAudioContext[];
  /** The last AudioWorkletNode constructed, or `undefined` if wiring never got there. */
  worklet(): FakeAudioWorkletNode | undefined;
  workletNodes: FakeAudioWorkletNode[];
}

/** Installs AudioContext and AudioWorkletNode as globals for the current test. */
export function installWebAudio(options: FakeAudioContextOptions = {}): WebAudioHandle {
  FakeAudioContext.instances = [];
  FakeAudioContext.options = options;
  const workletNodes: FakeAudioWorkletNode[] = [];

  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal(
    'AudioWorkletNode',
    class extends FakeAudioWorkletNode {
      constructor(context: FakeAudioContext, processorName: string) {
        super(context, processorName);
        workletNodes.push(this);
      }
    },
  );

  return {
    contexts: FakeAudioContext.instances,
    workletNodes,
    worklet: () => workletNodes[workletNodes.length - 1],
  };
}

/* ----------------------------------------------------------- MediaDevices */

export interface FakeDeviceInfo {
  deviceId: string;
  kind: MediaDeviceKind;
  label: string;
  groupId?: string;
}

export interface MediaDevicesHandle {
  getUserMedia: ReturnType<typeof vi.fn>;
  enumerateDevices: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  /** Fires the listener registered on 'devicechange'. */
  emitDeviceChange(): void;
  listeners: Array<{ type: string; cb: () => void }>;
}

export interface InstallMediaDevicesOptions {
  devices?: FakeDeviceInfo[];
  /** Stream returned by getUserMedia; if it's an Error, the call rejects. */
  stream?: FakeMediaStream;
  getUserMediaError?: unknown;
  enumerateDevicesError?: unknown;
}

/**
 * Installs `navigator.mediaDevices`. Passing `null` as the whole options
 * argument (`installMediaDevices(null)`) simulates an insecure origin:
 * `mediaDevices` absent, which is the branch `requireMediaDevices` exists to
 * catch.
 */
export function installMediaDevices(
  options: InstallMediaDevicesOptions | null = {},
): MediaDevicesHandle | null {
  if (options === null) {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    return null;
  }

  const listeners: Array<{ type: string; cb: () => void }> = [];

  const getUserMedia = vi.fn(async (_constraints?: MediaStreamConstraints) => {
    if (options.getUserMediaError !== undefined) throw options.getUserMediaError;
    return options.stream ?? new FakeMediaStream();
  });

  const enumerateDevices = vi.fn(async () => {
    if (options.enumerateDevicesError !== undefined) throw options.enumerateDevicesError;
    return (options.devices ?? []) as unknown as MediaDeviceInfo[];
  });

  const addEventListener = vi.fn((type: string, cb: () => void) => {
    listeners.push({ type, cb });
  });

  const removeEventListener = vi.fn((type: string, cb: () => void) => {
    const i = listeners.findIndex((l) => l.type === type && l.cb === cb);
    if (i >= 0) listeners.splice(i, 1);
  });

  const mediaDevices = { getUserMedia, enumerateDevices, addEventListener, removeEventListener };

  Object.defineProperty(navigator, 'mediaDevices', {
    value: mediaDevices,
    configurable: true,
    writable: true,
  });

  return {
    getUserMedia,
    enumerateDevices,
    addEventListener,
    removeEventListener,
    listeners,
    emitDeviceChange: () => {
      for (const l of listeners) if (l.type === 'devicechange') l.cb();
    },
  };
}

/* -------------------------------------------------------------- clipboard */

export interface ClipboardHandle {
  writeText: ReturnType<typeof vi.fn>;
  execCommand: ReturnType<typeof vi.fn>;
}

/**
 * Installs `navigator.clipboard.writeText` and `document.execCommand`.
 * `writeTextError` forces the legacy fallback; `execCommandError` makes that
 * fail too.
 */
export function installClipboard(
  opts: { writeTextError?: unknown; execCommandError?: unknown } = {},
): ClipboardHandle {
  const writeText = vi.fn(async (_text: string) => {
    if (opts.writeTextError !== undefined) throw opts.writeTextError;
  });

  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
    writable: true,
  });

  const execCommand = vi.fn((_cmd: string) => {
    if (opts.execCommandError !== undefined) throw opts.execCommandError;
    return true;
  });
  Object.defineProperty(document, 'execCommand', {
    value: execCommand,
    configurable: true,
    writable: true,
  });

  return { writeText, execCommand };
}

/* -------------------------------------------------------------- PCM utils */

/** Block of constant-amplitude samples: `amplitude` above threshold = "speech". */
export function tone(samples: number, amplitude: number): Float32Array {
  return new Float32Array(samples).fill(amplitude);
}

/** Block of silence (all zeros). */
export function silence(samples: number): Float32Array {
  return new Float32Array(samples);
}
