/**
 * Concurrency-1 queue toward whisper-server: the server serializes requests with
 * an internal mutex, so there's no point having more than one job in flight here.
 */

import type { JobKind, QueueStats, TranscribeResult } from '../types';

export interface TranscribeQueueOptions {
  transcribe: (wav: Blob, signal?: AbortSignal) => Promise<TranscribeResult>;
  onFinal: (text: string) => void;
  onInterim: (text: string) => void;
  onError: (err: unknown, kind: JobKind) => void;
  onStats?: (stats: QueueStats) => void;
  onLatency?: (ms: number, kind: JobKind) => void;
}

interface Job {
  kind: JobKind;
  wav: Blob;
  controller: AbortController;
  /** monotonic sequence number, to discard interim results made stale while in flight */
  seq: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/**
 * Invokes a user callback with its exceptions isolated: an error in the UI must
 * neither stop the queue's drain nor be mistaken for a transcription error.
 */
function safeCall(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error('Transcription queue callback threw:', err);
  }
}

/** Concurrency-1 FIFO queue that prioritizes finals, with replaceable interims. */
export class TranscribeQueue {
  private readonly opts: TranscribeQueueOptions;
  private readonly finals: Job[] = [];
  private interim: Job | null = null;
  private inFlightJob: Job | null = null;
  private running = false;
  private nextSeq = 0;
  /** seq of the last job (interim or final) queued or in flight: used to drop stale
   *  interim results. null until something has been queued. */
  private latestSeq: number | null = null;

  constructor(opts: TranscribeQueueOptions) {
    this.opts = opts;
  }

  get pending(): number {
    return this.finals.length + (this.interim ? 1 : 0);
  }

  get inFlight(): number {
    return this.inFlightJob ? 1 : 0;
  }

  enqueue(kind: JobKind, wav: Blob): void {
    // Stryker disable next-line UpdateOperator: `seq` is only used for equality
    // comparison against `latestSeq`, never for ordering. Any injective sequence
    // works: decrementing would produce seq values just as unique, same behavior.
    const job: Job = { kind, wav, controller: new AbortController(), seq: this.nextSeq++ };
    this.latestSeq = job.seq;

    if (kind === 'final') {
      this.finals.push(job);
    } else {
      // at most one interim queued: the old one is aborted and replaced
      this.interim?.controller.abort();
      this.interim = job;
    }

    this.notifyStats();
    void this.pump();
  }

  clear(): void {
    this.inFlightJob?.controller.abort();
    for (const job of this.finals) job.controller.abort();
    this.interim?.controller.abort();
    this.finals.length = 0;
    this.interim = null;
    this.notifyStats();
  }

  private notifyStats(): void {
    safeCall(() => this.opts.onStats?.({ pending: this.pending, inFlight: this.inFlight }));
  }

  private dequeue(): Job | null {
    // finals take priority and stay FIFO among themselves
    const next = this.finals.shift();
    if (next !== undefined) return next;
    // No guard on the interim: taking it when there is none returns null, which the
    // caller already treats as "queue empty".
    const job = this.interim;
    this.interim = null;
    return job;
  }

  private async pump(): Promise<void> {
    if (this.running) return; // pump already active: this reentry is a no-op
    this.running = true;

    // `running` must be released even if a user callback throws: otherwise the
    // queue would stay stuck forever and capture would stop producing any text.
    try {
      let job: Job | null;
      while ((job = this.dequeue())) {
        this.inFlightJob = job;
        this.notifyStats();

        const start = performance.now();
        try {
          const result = await this.opts.transcribe(job.wav, job.controller.signal);
          const ms = performance.now() - start;
          const current = job;
          safeCall(() => this.opts.onLatency?.(ms, current.kind));

          if (job.kind === 'final') {
            safeCall(() => this.opts.onFinal(result.text));
          } else if (job.seq === this.latestSeq) {
            // this interim job was already in flight: if a more recent interim or a
            // final arrived meanwhile, the request can't be aborted (the mutex is
            // held regardless) but its now-stale result must be discarded.
            safeCall(() => this.opts.onInterim(result.text));
          }
        } catch (err) {
          if (!isAbortError(err)) {
            const current = job;
            safeCall(() => this.opts.onError(err, current.kind));
          }
        } finally {
          this.inFlightJob = null;
          this.notifyStats();
        }
      }
    } finally {
      this.running = false;
    }
  }
}
