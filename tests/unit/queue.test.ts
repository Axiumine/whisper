import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TranscribeQueue, type TranscribeQueueOptions } from '../../src/transcribe/queue';
import type { JobKind, QueueStats, TranscribeResult } from '../../src/types';

/**
 * The queue is concurrency-1 and promise-driven: to observe the exact order
 * of calls we need to control by hand when each `transcribe` resolves — a
 * mock that resolves immediately isn't enough. A deferred per call does
 * that.
 */
interface Deferred<T> {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  promise: Promise<T>;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
}

interface RecordedCall {
  wav: Blob;
  signal: AbortSignal | undefined;
  d: Deferred<TranscribeResult>;
}

/**
 * Every call to `transcribe` creates its own deferred and records it: the
 * test decides when to resolve/reject it, without having to preconfigure
 * mocks in the exact order of dequeue (which is precisely what these tests
 * verify).
 */
type TranscribeFn = (wav: Blob, signal?: AbortSignal) => Promise<TranscribeResult>;

function makeTranscribeMock(): { fn: TranscribeFn & ReturnType<typeof vi.fn>; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fn = vi.fn<TranscribeFn>((wav, signal) => {
    const d = makeDeferred<TranscribeResult>();
    calls.push({ wav, signal, d });
    return d.promise;
  });
  return { fn, calls };
}

/** Drains the microtask queue: one `await` inside `pump()` consumes only one tick in V8. */
async function flush(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

/**
 * Local subclass to capture every `AbortController` created by `queue.ts`,
 * in creation order — needed to inspect the signal of jobs that were
 * enqueued but never passed to `transcribe` (replaced or cleared by
 * `clear()`), and are therefore never observable through the mock's
 * arguments.
 */
function installAbortControllerSpy(): { created: AbortController[] } {
  const created: AbortController[] = [];
  class SpyAbortController extends AbortController {
    constructor() {
      super();
      created.push(this);
    }
  }
  vi.stubGlobal('AbortController', SpyAbortController);
  return { created };
}

function makeSpies() {
  return {
    onFinal: vi.fn<(text: string) => void>(),
    onInterim: vi.fn<(text: string) => void>(),
    onError: vi.fn<(err: unknown, kind: JobKind) => void>(),
    onStats: vi.fn<(stats: QueueStats) => void>(),
    onLatency: vi.fn<(ms: number, kind: JobKind) => void>(),
  };
}

describe('TranscribeQueue', () => {
  let transcribeMock: ReturnType<typeof makeTranscribeMock>;
  let spies: ReturnType<typeof makeSpies>;

  beforeEach(() => {
    transcribeMock = makeTranscribeMock();
    spies = makeSpies();
  });

  function makeQueue(overrides: Partial<TranscribeQueueOptions> = {}): TranscribeQueue {
    return new TranscribeQueue({
      transcribe: transcribeMock.fn,
      onFinal: spies.onFinal,
      onInterim: spies.onInterim,
      onError: spies.onError,
      onStats: spies.onStats,
      onLatency: spies.onLatency,
      ...overrides,
    });
  }

  describe('concurrency 1 and FIFO order for finals', () => {
    it('does not call transcribe a second time until the previous job has resolved', async () => {
      const queue = makeQueue();
      const wavA = new Blob(['a']);
      const wavB = new Blob(['b']);
      const wavC = new Blob(['c']);

      queue.enqueue('final', wavA);
      expect(transcribeMock.calls).toHaveLength(1);
      expect(transcribeMock.calls[0].wav).toBe(wavA);

      queue.enqueue('final', wavB);
      expect(transcribeMock.calls).toHaveLength(1); // B queued, not yet called

      queue.enqueue('final', wavC);
      expect(transcribeMock.calls).toHaveLength(1); // C queued, not yet called

      transcribeMock.calls[0].d.resolve({ text: 'A' });
      await flush();
      expect(transcribeMock.calls).toHaveLength(2);
      expect(transcribeMock.calls[1].wav).toBe(wavB);
      expect(spies.onFinal.mock.calls).toEqual([['A']]);

      transcribeMock.calls[1].d.resolve({ text: 'B' });
      await flush();
      expect(transcribeMock.calls).toHaveLength(3);
      expect(transcribeMock.calls[2].wav).toBe(wavC);
      expect(spies.onFinal.mock.calls).toEqual([['A'], ['B']]);

      transcribeMock.calls[2].d.resolve({ text: 'C' });
      await flush();
      expect(transcribeMock.calls).toHaveLength(3); // nothing else left to call
      expect(spies.onFinal.mock.calls).toEqual([['A'], ['B'], ['C']]);
    });

    it('finals queued while another job is in flight start before the queued interim', async () => {
      const queue = makeQueue();
      const wavI0 = new Blob(['i0']);
      const wavF0 = new Blob(['f0']);

      // I0 starts immediately (nothing else in flight).
      queue.enqueue('interim', wavI0);
      expect(transcribeMock.calls).toHaveLength(1);

      // F0 and a second interim are queued while I0 is in flight: on the
      // next dequeue the final must precede the interim, even though the
      // latter has occupied the "interim" slot for longer.
      queue.enqueue('final', wavF0);
      const wavI1 = new Blob(['i1']);
      queue.enqueue('interim', wavI1);

      transcribeMock.calls[0].d.resolve({ text: 'stale-i0' });
      await flush();

      expect(transcribeMock.calls).toHaveLength(2);
      expect(transcribeMock.calls[1].wav).toBe(wavF0); // final before the interim
    });
  });

  describe('replaceable interim: at most one queued', () => {
    it('a second queued interim aborts the first one\'s signal and replaces it', async () => {
      const { created } = installAbortControllerSpy();
      const queue = makeQueue();
      const wavBusy = new Blob(['busy']);
      const wavI0 = new Blob(['i0']);
      const wavI1 = new Blob(['i1']);

      queue.enqueue('final', wavBusy); // occupies the in-flight slot, created[0]
      queue.enqueue('interim', wavI0); // queued as interim, created[1]
      queue.enqueue('interim', wavI1); // replaces I0, created[2]

      expect(created[1].signal.aborted).toBe(true);
      expect(created[2].signal.aborted).toBe(false);
      expect(queue.pending).toBe(1); // only I1 queued (the final is in flight)
      expect(queue.inFlight).toBe(1);

      transcribeMock.calls[0].d.resolve({ text: 'busy-done' });
      await flush();

      // I0 must never reach transcribe: only the final, then I1.
      expect(transcribeMock.calls.map((c) => c.wav)).toEqual([wavBusy, wavI1]);
    });
  });

  describe('stale interim results', () => {
    it('discards the result of a superseded interim but delivers the latest one', async () => {
      const queue = makeQueue();
      const wavStale = new Blob(['stale']);
      const wavFresh = new Blob(['fresh']);

      queue.enqueue('interim', wavStale); // starts immediately, seq 0, latestSeq=0
      queue.enqueue('interim', wavFresh); // queued, seq 1, latestSeq=1

      // The first interim was already in flight (the server mutex is busy
      // regardless): it resolves, but its seq (0) is no longer latestSeq
      // (1) -> discarded.
      transcribeMock.calls[0].d.resolve({ text: 'stale-text' });
      await flush();
      expect(spies.onInterim).not.toHaveBeenCalled();

      // The second interim is the latest one: seq (1) === latestSeq (1) -> delivered.
      expect(transcribeMock.calls).toHaveLength(2);
      transcribeMock.calls[1].d.resolve({ text: 'fresh-text' });
      await flush();
      expect(spies.onInterim).toHaveBeenCalledExactlyOnceWith('fresh-text');
    });
  });

  describe('final priority and non-discarding', () => {
    it('onFinal always fires, even if a more recent job was queued afterwards', async () => {
      const queue = makeQueue();
      const wavF0 = new Blob(['f0']);
      const wavI1 = new Blob(['i1']);

      queue.enqueue('final', wavF0); // seq 0, in flight, latestSeq=0
      queue.enqueue('interim', wavI1); // seq 1, latestSeq becomes 1 > F0's seq

      // Unlike interims, finals don't check latestSeq: onFinal must fire for
      // F0 regardless, even though it's now "superseded".
      transcribeMock.calls[0].d.resolve({ text: 'f0-text' });
      await flush();
      expect(spies.onFinal).toHaveBeenCalledExactlyOnceWith('f0-text');
    });
  });

  describe('classifying abort errors', () => {
    it('a DOMException AbortError is ignored: onError does not fire', async () => {
      const queue = makeQueue();
      queue.enqueue('final', new Blob(['a']));

      transcribeMock.calls[0].d.reject(new DOMException('aborted', 'AbortError'));
      await flush();

      expect(spies.onError).not.toHaveBeenCalled();
    });

    it('a non-abort Error reaches onError with the exact error and the exact kind', async () => {
      const queue = makeQueue();
      queue.enqueue('interim', new Blob(['a']));

      const boom = new Error('network down');
      transcribeMock.calls[0].d.reject(boom);
      await flush();

      expect(spies.onError).toHaveBeenCalledExactlyOnceWith(boom, 'interim');
    });

    it('a DOMException with a name other than AbortError is not treated as an abort', async () => {
      const queue = makeQueue();
      queue.enqueue('final', new Blob(['a']));

      const notAbort = new DOMException('network down', 'NetworkError');
      transcribeMock.calls[0].d.reject(notAbort);
      await flush();

      expect(spies.onError).toHaveBeenCalledExactlyOnceWith(notAbort, 'final');
    });

    it('a plain Error named AbortError is not treated as an abort (an instanceof DOMException check is required)', async () => {
      const queue = makeQueue();
      queue.enqueue('final', new Blob(['a']));

      const fakeAbort = new Error('not a real abort');
      fakeAbort.name = 'AbortError';
      transcribeMock.calls[0].d.reject(fakeAbort);
      await flush();

      expect(spies.onError).toHaveBeenCalledExactlyOnceWith(fakeAbort, 'final');
    });
  });

  describe('the queue does not jam after a rejection', () => {
    it('keeps draining: subsequent jobs start and complete normally', async () => {
      const queue = makeQueue();
      const wavA = new Blob(['a']);
      const wavB = new Blob(['b']);
      const wavC = new Blob(['c']);

      queue.enqueue('final', wavA);
      queue.enqueue('final', wavB);
      queue.enqueue('final', wavC);

      transcribeMock.calls[0].d.reject(new Error('A failed'));
      await flush();
      expect(spies.onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), 'final');
      expect(transcribeMock.calls).toHaveLength(2); // B started anyway

      transcribeMock.calls[1].d.resolve({ text: 'B' });
      await flush();
      expect(transcribeMock.calls).toHaveLength(3); // C started anyway

      transcribeMock.calls[2].d.resolve({ text: 'C' });
      await flush();

      expect(spies.onFinal.mock.calls).toEqual([['B'], ['C']]); // A discarded, no wedge
      expect(spies.onError).toHaveBeenCalledTimes(1);
    });
  });

  describe('callback isolation (safeCall)', () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('a throwing onFinal is isolated: console.error fires and the drain continues', async () => {
      const throwing = new Error('onFinal boom');
      const queue = makeQueue({ onFinal: () => { throw throwing; } });
      queue.enqueue('final', new Blob(['a']));
      queue.enqueue('final', new Blob(['b']));

      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();

      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        'Transcription queue callback threw:',
        throwing,
      );
      expect(spies.onError).not.toHaveBeenCalled(); // the exception must not leak into onError
      expect(transcribeMock.calls).toHaveLength(2); // B started anyway
    });

    it('a throwing onInterim is isolated: console.error fires and the next job starts anyway', async () => {
      const throwing = new Error('onInterim boom');
      const queue = makeQueue({ onInterim: () => { throw throwing; } });
      queue.enqueue('interim', new Blob(['a']));

      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        'Transcription queue callback threw:',
        throwing,
      );

      queue.enqueue('interim', new Blob(['b']));
      expect(transcribeMock.calls).toHaveLength(2);
      transcribeMock.calls[1].d.resolve({ text: 'b' });
      await flush();
      expect(consoleErrorSpy).toHaveBeenCalledTimes(2); // isolated again, not accumulated some other way
    });

    it('a throwing onError is isolated: console.error receives the callback\'s error, not the original one', async () => {
      const callbackBoom = new Error('onError boom');
      const queue = makeQueue({ onError: () => { throw callbackBoom; } });
      queue.enqueue('final', new Blob(['a']));
      queue.enqueue('final', new Blob(['b']));

      const original = new Error('transcription failed');
      transcribeMock.calls[0].d.reject(original);
      await flush();

      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        'Transcription queue callback threw:',
        callbackBoom,
      );
      expect(transcribeMock.calls).toHaveLength(2); // the drain continues after the rejection

      transcribeMock.calls[1].d.resolve({ text: 'b' });
      await flush();
      expect(spies.onFinal).toHaveBeenCalledExactlyOnceWith('b');
    });

    it('a throwing onStats is isolated on every transition, without blocking the job', async () => {
      const throwing = new Error('onStats boom');
      const queue = makeQueue({ onStats: () => { throw throwing; } });
      queue.enqueue('final', new Blob(['a']));

      // notifyStats fires twice for the synchronous enqueue+dequeue (pushed onto the queue, then picked up in flight).
      expect(consoleErrorSpy).toHaveBeenCalledTimes(2);

      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();

      // + 1 more time in the finally block when the job wraps up.
      expect(consoleErrorSpy).toHaveBeenCalledTimes(3);
      expect(consoleErrorSpy).toHaveBeenNthCalledWith(
        3,
        'Transcription queue callback threw:',
        throwing,
      );
      expect(spies.onFinal).toHaveBeenCalledExactlyOnceWith('a'); // isolated: the job completes regardless
    });

    it('a throwing onLatency is isolated: onFinal still fires right after', async () => {
      const throwing = new Error('onLatency boom');
      const queue = makeQueue({ onLatency: () => { throw throwing; } });
      queue.enqueue('final', new Blob(['a']));

      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();

      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        'Transcription queue callback threw:',
        throwing,
      );
      expect(spies.onFinal).toHaveBeenCalledExactlyOnceWith('a');
    });
  });

  describe('onStats: exact state at every transition', () => {
    it('emits the exact {pending, inFlight}, matching the getters, at every step', async () => {
      const queue = makeQueue();
      const wavA = new Blob(['a']);
      const wavB = new Blob(['b']);

      queue.enqueue('final', wavA);
      // notifyStats #1: pushed into finals (pending 1, inFlight 0)
      // notifyStats #2: immediate dequeue -> in flight (pending 0, inFlight 1)
      expect(spies.onStats.mock.calls).toEqual([
        [{ pending: 1, inFlight: 0 }],
        [{ pending: 0, inFlight: 1 }],
      ]);
      expect(queue.pending).toBe(0);
      expect(queue.inFlight).toBe(1);

      queue.enqueue('final', wavB);
      // notifyStats #3: pushed into finals while A is in flight (pending 1, inFlight 1)
      expect(spies.onStats.mock.calls[2]).toEqual([{ pending: 1, inFlight: 1 }]);

      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();
      // notifyStats #4: A's finally block (pending 1, inFlight 0)
      // notifyStats #5: B's dequeue (pending 0, inFlight 1)
      expect(spies.onStats.mock.calls[3]).toEqual([{ pending: 1, inFlight: 0 }]);
      expect(spies.onStats.mock.calls[4]).toEqual([{ pending: 0, inFlight: 1 }]);

      transcribeMock.calls[1].d.resolve({ text: 'b' });
      await flush();
      // notifyStats #6: B's finally block, queue empty (pending 0, inFlight 0). No dequeue -> no #7.
      expect(spies.onStats.mock.calls[5]).toEqual([{ pending: 0, inFlight: 0 }]);
      expect(spies.onStats).toHaveBeenCalledTimes(6);
      expect(queue.pending).toBe(0);
      expect(queue.inFlight).toBe(0);

      // inFlight is never anything other than 0 or 1.
      for (const [stats] of spies.onStats.mock.calls) {
        expect([0, 1]).toContain((stats as QueueStats).inFlight);
      }
    });
  });

  describe('onLatency', () => {
    it('receives the exact elapsed ms (unrounded) and the correct kind', async () => {
      const nowSpy = vi.spyOn(performance, 'now');
      nowSpy.mockReturnValueOnce(1000.5); // start
      nowSpy.mockReturnValueOnce(1234.75); // end

      const queue = makeQueue();
      queue.enqueue('interim', new Blob(['a']));
      transcribeMock.calls[0].d.resolve({ text: 'a' });
      await flush();

      expect(spies.onLatency).toHaveBeenCalledExactlyOnceWith(234.25, 'interim');
    });

    it('is not called when the job fails (only the first now() was consumed)', async () => {
      const nowSpy = vi.spyOn(performance, 'now');
      nowSpy.mockReturnValueOnce(500);

      const queue = makeQueue();
      queue.enqueue('final', new Blob(['a']));
      transcribeMock.calls[0].d.reject(new Error('boom'));
      await flush();

      expect(spies.onLatency).not.toHaveBeenCalled();
      expect(nowSpy).toHaveBeenCalledTimes(1);
    });

    it('missing onStats and onLatency do not make the queue fail (they are optional callbacks)', async () => {
      // Without `?.` on `this.opts.onStats`/`this.opts.onLatency`, calling an
      // absent callback would throw a TypeError that `safeCall` would catch
      // and report via `console.error` — exactly what this spy rules out.
      // A real `?.` instead calls nothing: no error, no log.
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const queue = new TranscribeQueue({
        transcribe: transcribeMock.fn,
        onFinal: spies.onFinal,
        onInterim: spies.onInterim,
        onError: spies.onError,
        // onStats and onLatency deliberately omitted.
      });
      queue.enqueue('final', new Blob(['a']));
      transcribeMock.calls[0].d.resolve({ text: 'ok' });
      await flush();

      expect(spies.onFinal).toHaveBeenCalledExactlyOnceWith('ok');
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });
  });

  describe('clear()', () => {
    it('aborts the in-flight job, every queued final, and the queued interim, and empties the queue', async () => {
      const { created } = installAbortControllerSpy();
      const queue = makeQueue();

      queue.enqueue('final', new Blob(['busy'])); // in flight, created[0]
      queue.enqueue('final', new Blob(['f1'])); // queued, created[1]
      queue.enqueue('interim', new Blob(['i1'])); // queued, created[2]

      queue.clear();

      expect(created[0].signal.aborted).toBe(true);
      expect(created[1].signal.aborted).toBe(true);
      expect(created[2].signal.aborted).toBe(true);
      expect(queue.pending).toBe(0); // finals and interim cleared immediately

      const lastStats = spies.onStats.mock.calls.at(-1)?.[0];
      expect(lastStats).toEqual({ pending: 0, inFlight: 1 }); // the in-flight job hasn't returned yet

      // The in-flight job observes the abort and rejects (as a real fetch
      // would): it must be ignored, and none of the cleared jobs must ever
      // reach transcribe again.
      transcribeMock.calls[0].d.reject(new DOMException('aborted', 'AbortError'));
      await flush();

      expect(spies.onError).not.toHaveBeenCalled();
      expect(spies.onFinal).not.toHaveBeenCalled();
      expect(spies.onInterim).not.toHaveBeenCalled();
      expect(transcribeMock.calls).toHaveLength(1); // f1 and i1 never sent
      expect(queue.inFlight).toBe(0);
      expect(queue.pending).toBe(0);
      expect(spies.onStats.mock.calls.at(-1)?.[0]).toEqual({ pending: 0, inFlight: 0 });
    });

    it('on an empty queue (nothing ever enqueued) it does not throw: inFlightJob is null', () => {
      // Without `?.` on `this.inFlightJob?.controller.abort()`, with
      // inFlightJob null this call would read `.controller` off null and throw.
      const queue = makeQueue();

      expect(() => queue.clear()).not.toThrow();

      expect(queue.pending).toBe(0);
      expect(queue.inFlight).toBe(0);
      expect(spies.onStats).toHaveBeenCalledExactlyOnceWith({ pending: 0, inFlight: 0 });
    });
  });

  describe('reentrant pump', () => {
    it('an enqueue called from inside a callback does not start a second, concurrent pump', async () => {
      const wavFirst = new Blob(['first']);
      const wavSecond = new Blob(['second']);
      const texts: string[] = [];

      const queue = makeQueue({
        onFinal: (text) => {
          texts.push(text);
          if (text === 'first') {
            queue.enqueue('final', wavSecond);
            // The pump is still "running" at this point (we're inside its
            // own iteration): the enqueue must only queue the job, not call
            // transcribe a second time here.
            expect(transcribeMock.calls).toHaveLength(1);
          }
        },
      });

      queue.enqueue('final', wavFirst);
      expect(transcribeMock.calls).toHaveLength(1);

      transcribeMock.calls[0].d.resolve({ text: 'first' });
      await flush();

      // The same pump, continuing its own loop, must have picked up the job
      // queued during the callback.
      expect(transcribeMock.calls).toHaveLength(2);
      expect(transcribeMock.calls[1].wav).toBe(wavSecond);
      expect(texts).toEqual(['first']);

      transcribeMock.calls[1].d.resolve({ text: 'second' });
      await flush();

      expect(texts).toEqual(['first', 'second']);
      expect(transcribeMock.calls).toHaveLength(2); // no duplicate call introduced by the reentry
    });
  });
});
