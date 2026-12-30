import type { SegmenterConfig, SegmentListener } from '../types';

/** Default configuration: 16000/0.01/700/400/10000/300/1500. */
export const DEFAULT_SEGMENTER_CONFIG: SegmenterConfig = {
  sampleRate: 16000,
  silenceRmsThreshold: 0.01,
  silenceHangoverMs: 700,
  minUtteranceMs: 400,
  maxUtteranceMs: 10000,
  preRollMs: 300,
  interimIntervalMs: 1500,
};

/**
 * How far back, relative to `maxUtteranceMs`, the forced cut is allowed to reach
 * to land on a pause between two words instead of in the middle of one.
 */
const MAX_SPLIT_BACKTRACK_MS = 1500;

/** Converts milliseconds to a number of samples at the given sample rate (rounded). */
function msToSamples(ms: number, sampleRate: number): number {
  return Math.round((ms * sampleRate) / 1000);
}

/**
 * RMS of a block of PCM samples in [-1, 1].
 * The caller (`push`) already discards empty blocks, so `pcm.length > 0` is
 * guaranteed here: no guard for the empty case, it would be an unreachable branch.
 */
function computeRms(pcm: Float32Array): number {
  let sumSquares = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i];
    sumSquares += s * s;
  }
  return Math.sqrt(sumSquares / pcm.length);
}

/**
 * Resamples by linear interpolation between adjacent samples.
 * Returns `pcm` unchanged if `from === to`; handles empty input.
 * Used as a fallback when the browser ignores `sampleRate: 16000` (see README §9).
 */
export function resampleLinear(pcm: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return pcm;
  const n = pcm.length;
  if (n === 0) return new Float32Array(0);

  // Divide by the input/output ratio, not `(n * to) / from`: a `*` slipped into
  // that form asks for a TB-sized array, and a failed allocation kills a worker
  // thread outright instead of failing a test.
  const ratio = from / to;
  const outLength = Math.max(1, Math.round(n / ratio));
  const out = new Float32Array(outLength);
  const step = outLength > 1 ? (n - 1) / (outLength - 1) : 0;

  // Stryker disable next-line EqualityOperator: `i <= outLength` would be equivalent.
  // Writing out of bounds on a Float32Array is silently dropped by the spec, so the
  // extra iteration isn't observable. (The disable necessarily also covers `>=`,
  // which the tests do kill: Stryker's granularity is per line+mutator.)
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * step;
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(i0 + 1, n - 1);
    const frac = srcPos - i0;
    out[i] = pcm[i0] + (pcm[i1] - pcm[i0]) * frac;
  }
  return out;
}

/**
 * RMS-based VAD: turns a continuous stream of PCM frames into complete
 * utterances (`final`) with periodic updates (`interim`) while the user talks.
 *
 * Time is measured in samples (not `Date.now()`): it's the only clock audio
 * can rely on, and it makes the segmenter deterministic and testable.
 */
export class Segmenter {
  private readonly preRollSamples: number;
  private readonly hangoverSamples: number;
  private readonly minUtteranceSamples: number;
  private readonly maxUtteranceSamples: number;
  private readonly interimIntervalSamples: number;
  private readonly maxSplitBacktrackSamples: number;

  /** Pre-roll ring buffer, always fed while in IDLE. */
  private readonly preRoll: Float32Array;
  private preRollWritePos = 0;
  private preRollFull = false;

  /** Chunks of the current utterance: concatenated only at emission time. */
  // Stryker disable next-line ArrayDeclaration: the initial value isn't observable.
  // `beginUtterance` reassigns the array before any read, and nothing reads it
  // outside an utterance.
  private utteranceChunks: Float32Array[] = [];
  private utteranceLength = 0;

  private speakingFlag = false;
  /** Consecutive samples under threshold, counted ONLY while in SPEAKING. */
  private silenceRunSamples = 0;
  /** Samples accumulated since the last interim emitted. */
  private samplesSinceInterim = 0;
  /**
   * Pre-roll samples copied onto the head of the current utterance. They're silence
   * by construction (the ring only fills below threshold), and must be excluded
   * from the "useful" duration compared against minUtteranceMs, just like the
   * hangover tail.
   */
  private leadingPreRollSamples = 0;
  /**
   * Offset (in samples from the start of the utterance) of the last natural pause
   * observed: the end of the last below-threshold chunk. This is where to cut if
   * the `maxUtteranceMs` forced flush fires, so as not to split a word.
   */
  private lastPauseOffset = 0;

  constructor(
    private readonly config: SegmenterConfig,
    private readonly onEvent: SegmentListener,
  ) {
    this.preRollSamples = msToSamples(config.preRollMs, config.sampleRate);
    this.hangoverSamples = msToSamples(config.silenceHangoverMs, config.sampleRate);
    this.minUtteranceSamples = msToSamples(config.minUtteranceMs, config.sampleRate);
    this.maxUtteranceSamples = msToSamples(config.maxUtteranceMs, config.sampleRate);
    this.interimIntervalSamples = msToSamples(config.interimIntervalMs, config.sampleRate);
    this.maxSplitBacktrackSamples = Math.min(
      msToSamples(MAX_SPLIT_BACKTRACK_MS, config.sampleRate),
      Math.floor(this.maxUtteranceSamples / 4),
    );
    this.preRoll = new Float32Array(this.preRollSamples);
  }

  get speaking(): boolean {
    return this.speakingFlag;
  }

  /** Receives a PCM frame already at `config.sampleRate`. */
  push(pcm: Float32Array): void {
    if (pcm.length === 0) return;
    const rms = computeRms(pcm);

    if (!this.speakingFlag) {
      if (rms >= this.config.silenceRmsThreshold) {
        this.beginUtterance(pcm);
      } else {
        this.writePreRoll(pcm);
      }
      return;
    }

    // while SPEAKING: always append, silence included (the hangover ends up in the WAV).
    this.appendChunk(pcm);
    this.writePreRoll(pcm); // keeps the ring buffer warm for the next onset
    if (rms >= this.config.silenceRmsThreshold) {
      this.silenceRunSamples = 0;
    } else {
      this.silenceRunSamples += pcm.length;
      // natural pause between two words: a candidate cut point for the forced flush
      this.lastPauseOffset = this.utteranceLength;
    }

    if (this.silenceRunSamples >= this.hangoverSamples) {
      this.finalizeUtterance();
      return;
    }
    if (this.utteranceLength >= this.maxUtteranceSamples) {
      this.forcedFlushContinue();
    }
    this.maybeEmitInterim();
  }

  /** Force-closes the utterance in progress (Stop pressed). */
  flush(): void {
    if (!this.speakingFlag) return;
    if (this.usefulSamples() >= this.minUtteranceSamples) {
      this.onEvent({ kind: 'final', pcm: this.concatUtterance() });
    }
    this.resetUtteranceState();
  }

  /** Discards everything (utterance, pre-roll, counters) without emitting anything. */
  reset(): void {
    this.resetUtteranceState();
    this.preRollWritePos = 0;
    this.preRollFull = false;
  }

  // ---------------------------------------------------------------- internals

  private beginUtterance(onsetChunk: Float32Array): void {
    const pre = this.readPreRoll();
    // An empty pre-roll is just a 0-sample chunk: no branch needed to distinguish it.
    this.utteranceChunks = [pre];
    this.utteranceLength = pre.length;
    this.leadingPreRollSamples = pre.length;
    this.appendChunk(onsetChunk);
    this.speakingFlag = true;
    this.silenceRunSamples = 0;
    this.samplesSinceInterim = 0;
    this.lastPauseOffset = 0;
  }

  /**
   * Duration of the actual speech within the utterance: both the leading pre-roll
   * and the trailing hangover silence are excluded, since both are below-threshold
   * audio. Without this symmetric exclusion, a 100 ms click preceded by a pause
   * would clear `minUtteranceMs` on pre-roll samples alone (README §9, point 6).
   */
  private usefulSamples(): number {
    return Math.max(
      0,
      this.utteranceLength - this.leadingPreRollSamples - this.silenceRunSamples,
    );
  }

  private appendChunk(chunk: Float32Array): void {
    this.utteranceChunks.push(chunk);
    this.utteranceLength += chunk.length;
    this.samplesSinceInterim += chunk.length;
  }

  private finalizeUtterance(): void {
    if (this.usefulSamples() >= this.minUtteranceSamples) {
      this.onEvent({ kind: 'final', pcm: this.concatUtterance() });
    }
    this.resetUtteranceState();
  }

  /**
   * Buffer past `maxUtteranceMs` during continuous speech: a `final` is emitted
   * and it starts over right away, staying in SPEAKING (README §9, point 5).
   *
   * The cut lands on the last natural pause observed (last below-threshold chunk),
   * if it's recent enough: that way the split doesn't cut a word in half and the
   * two segments stay CONTIGUOUS — no sample lost and none duplicated (acceptance
   * criterion 4). If there was no pause anywhere in the recent window, it cuts
   * cleanly at the end of the buffer.
   */
  private forcedFlushContinue(): void {
    const pcm = this.concatUtterance();

    const splitAt =
      this.lastPauseOffset >= this.minUtteranceSamples &&
      this.utteranceLength - this.lastPauseOffset <= this.maxSplitBacktrackSamples
        ? this.lastPauseOffset
        : this.utteranceLength;

    this.onEvent({ kind: 'final', pcm: pcm.slice(0, splitAt) });

    // `slice`, not `subarray`: the tail must not keep the whole buffer alive.
    const rest = pcm.slice(splitAt);
    this.utteranceChunks = [rest];
    this.utteranceLength = rest.length;
    // The pre-roll has already been consumed by the segment just emitted: what's
    // left in the tail is real speech, not pre-onset silence.
    this.leadingPreRollSamples = 0;
    // The ongoing hangover is independent of the artificial cut: it's preserved,
    // but it can't exceed the remaining buffer.
    this.silenceRunSamples = Math.min(this.silenceRunSamples, this.utteranceLength);
    this.samplesSinceInterim = 0;
    this.lastPauseOffset = 0;
  }

  private maybeEmitInterim(): void {
    if (this.samplesSinceInterim >= this.interimIntervalSamples) {
      this.onEvent({ kind: 'interim', pcm: this.concatUtterance() });
      this.samplesSinceInterim = 0;
    }
  }

  private resetUtteranceState(): void {
    // Stryker disable next-line ArrayDeclaration: not observable, same as at declaration.
    this.utteranceChunks = [];
    this.utteranceLength = 0;
    this.silenceRunSamples = 0;
    this.samplesSinceInterim = 0;
    this.leadingPreRollSamples = 0;
    this.lastPauseOffset = 0;
    this.speakingFlag = false;
  }

  /** Concatenates the accumulated chunks into a single Float32Array (fresh copy). */
  private concatUtterance(): Float32Array {
    const out = new Float32Array(this.utteranceLength);
    let offset = 0;
    for (const chunk of this.utteranceChunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  // ------------------------------------------------------- pre-roll ring

  private writePreRoll(chunk: Float32Array): void {
    const capacity = this.preRollSamples;
    // Of a chunk longer than the ring, only the last `capacity` samples survive:
    // trimming it here makes both the "chunk bigger than the ring" case and the
    // "zero-capacity ring" case unnecessary — they become the general case with
    // n = capacity or n = 0.
    const src = chunk.subarray(Math.max(0, chunk.length - capacity));
    const n = src.length;

    const spaceToEnd = capacity - this.preRollWritePos;
    const head = Math.min(n, spaceToEnd);
    this.preRoll.set(src.subarray(0, head), this.preRollWritePos);
    this.preRoll.set(src.subarray(head), 0); // tail after wraparound (empty if it didn't wrap)

    if (head < n) {
      this.preRollWritePos = n - head;
      this.preRollFull = true;
    } else {
      // `preRollWritePos` can reach `capacity`: that's the same position as 0, and
      // readPreRoll reads it correctly whether `full` is true or false.
      this.preRollWritePos += n;
    }
  }

  /** Reads the accumulated pre-roll in chronological order (fresh copy). */
  private readPreRoll(): Float32Array {
    const capacity = this.preRollSamples;

    if (!this.preRollFull) {
      return this.preRoll.slice(0, this.preRollWritePos);
    }

    const out = new Float32Array(capacity);
    const tailLen = capacity - this.preRollWritePos;
    out.set(this.preRoll.subarray(this.preRollWritePos), 0);
    out.set(this.preRoll.subarray(0, this.preRollWritePos), tailLen);
    return out;
  }
}
