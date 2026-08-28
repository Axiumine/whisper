import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SEGMENTER_CONFIG, resampleLinear, Segmenter } from '../../src/audio/segmenter';
import type { SegmenterConfig, SegmentEvent, SegmentListener } from '../../src/types';
import { silence, tone } from '../setup/fakes';

/**
 * Base config for the Segmenter tests: sampleRate 1000 makes 1 sample =
 * 1 ms, so the numbers in the tests are readable at a glance. The 0.25
 * threshold is an exact binary value (2^-2): a constant block of amplitude
 * 0.25 produces an RMS that is EXACTLY 0.25 bit-for-bit (verified: the
 * conversion to Float32 and the RMS calculation introduce no rounding
 * error for this value), which lets us test `>=` versus `>` with no
 * floating-point ambiguity.
 *
 *   maxUtteranceMs 40 -> maxUtteranceSamples 40, floor(40/4)=10 samples,
 *   msToSamples(1500,1000)=1500 -> maxSplitBacktrackSamples = min(1500,10) = 10
 *   (the floor(max/4) branch wins, not the constant-1500ms branch).
 */
const BASE: SegmenterConfig = {
  sampleRate: 1000,
  silenceRmsThreshold: 0.25,
  silenceHangoverMs: 5,
  minUtteranceMs: 10,
  maxUtteranceMs: 40,
  preRollMs: 6,
  interimIntervalMs: 9,
};

function cfg(overrides: Partial<SegmenterConfig> = {}): SegmenterConfig {
  return { ...BASE, ...overrides };
}

/** Huge interimIntervalMs: no interim fires by accident during the test. */
function cfgNoInterim(overrides: Partial<SegmenterConfig> = {}): SegmenterConfig {
  return cfg({ interimIntervalMs: 1_000_000, ...overrides });
}

function listener(): { onEvent: SegmentListener & ReturnType<typeof vi.fn>; events: SegmentEvent[] } {
  const events: SegmentEvent[] = [];
  const onEvent = vi.fn<SegmentListener>((ev) => {
    events.push(ev);
  });
  return { onEvent, events };
}

/** Constant-value PCM block of an arbitrary value (to identify chunks in the concatenated output). */
function block(n: number, value: number): Float32Array {
  return new Float32Array(n).fill(value);
}

function concat(...chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe('DEFAULT_SEGMENTER_CONFIG', () => {
  it('is exactly 16000/0.01/700/400/10000/300/1500', () => {
    expect(DEFAULT_SEGMENTER_CONFIG).toEqual({
      sampleRate: 16000,
      silenceRmsThreshold: 0.01,
      silenceHangoverMs: 700,
      minUtteranceMs: 400,
      maxUtteranceMs: 10000,
      preRollMs: 300,
      interimIntervalMs: 1500,
    });
  });
});

describe('resampleLinear', () => {
  it('from === to: returns the SAME array identity, not a copy', () => {
    const pcm = new Float32Array([1, 2, 3]);
    expect(resampleLinear(pcm, 16000, 16000)).toBe(pcm);
  });

  it('from === to with empty input: still returns the same identity', () => {
    const pcm = new Float32Array(0);
    expect(resampleLinear(pcm, 16000, 16000)).toBe(pcm);
  });

  it('empty input with from !== to: returns a NEW empty array', () => {
    const pcm = new Float32Array(0);
    const out = resampleLinear(pcm, 8000, 16000);
    expect(out).not.toBe(pcm);
    expect(out.length).toBe(0);
  });

  it('upsample 4 -> 8 samples: linear interpolation computed by hand', () => {
    const pcm = new Float32Array([0, 1, 2, 3]);
    const out = resampleLinear(pcm, 4, 8);
    expect(out.length).toBe(8);
    // step = (n-1)/(outLength-1) = 3/7; srcPos = i*step
    const expected = [0, 3 / 7, 6 / 7, 9 / 7, 12 / 7, 15 / 7, 18 / 7, 3];
    expected.forEach((v, i) => expect(out[i]).toBeCloseTo(v, 5));
    // the last sample reads exactly index n-1 (3), never beyond
    expect(out[7]).toBeCloseTo(3, 5);
  });

  it('downsample 8 -> 4 samples: linear interpolation computed by hand', () => {
    const pcm = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7]);
    const out = resampleLinear(pcm, 8, 4);
    expect(out.length).toBe(4);
    // step = (n-1)/(outLength-1) = 7/3
    const expected = [0, 7 / 3, 14 / 3, 7];
    expected.forEach((v, i) => expect(out[i]).toBeCloseTo(v, 5));
  });

  it('outLength = round(n*to/from) with a floor of 1 (cannot drop to 0)', () => {
    // round(1 * 1 / 100) = round(0.01) = 0 -> clamped to max(1, 0) = 1
    const pcm = new Float32Array([5]);
    const out = resampleLinear(pcm, 100, 1);
    expect(out.length).toBe(1);
  });

  it('outLength 1 (step 0): a single sample, equal to the first input element', () => {
    // n=1 also forces i1 = min(0+1, n-1) = 0: the clamp on the last index
    // fires here too, not just in the multi-sample case.
    const pcm = new Float32Array([5]);
    const out = resampleLinear(pcm, 100, 1);
    expect(out[0]).toBe(5);
  });

  it('the final sample lands exactly on n-1 and never reads beyond it', () => {
    // step = (5-1)/(3-1) = 2, all integer: no fractional interpolation to
    // muddy the assertion. At the last index srcPos = 4 = n-1 exactly:
    // without the clamp, i1 = min(5, 4) would read pcm[5], out of bounds.
    const pcm = new Float32Array([10, 20, 30, 40, 50]);
    const out = resampleLinear(pcm, 5, 3);
    expect(Array.from(out)).toEqual([10, 30, 50]);
  });
});

describe('Segmenter — push([]) while IDLE', () => {
  it('pushing an empty array is a no-op: no event, stays non-speaking', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(new Float32Array(0));
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);
  });

  it('IDLE, RMS below threshold: no event, stays non-speaking, feeds the pre-roll', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(tone(4, 0.24)); // 0.24 < 0.25
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);
  });

  it('IDLE, RMS exactly at the threshold (>=, not >): starts the utterance', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    expect(s.speaking).toBe(false);
    s.push(tone(4, 0.25)); // RMS == exactly 0.25: fails under '>', fires under '>='
    expect(s.speaking).toBe(true);
    expect(onEvent).not.toHaveBeenCalled(); // only the opening so far, no final/interim yet
  });

  it('IDLE, just above threshold: starts the utterance anyway', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(tone(4, 1));
    expect(s.speaking).toBe(true);
  });
});

describe('Segmenter — pre-roll ring buffer', () => {
  it('chunk >= capacity: only the tail is kept, in chronological order', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent); // capacity 6
    // 8-sample chunk of distinct values, all below threshold
    s.push(new Float32Array([0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08]));
    s.push(block(10, 1)); // onset == minUtteranceSamples: guarantees emission
    s.flush();

    expect(events).toEqual([
      { kind: 'final', pcm: concat(new Float32Array([0.03, 0.04, 0.05, 0.06, 0.07, 0.08]), block(10, 1)) },
    ]);
  });

  it('chunk that lands before the end of the ring, ring not yet full', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(new Float32Array([0.11, 0.12])); // writePos 0 -> 2
    s.push(new Float32Array([0.13, 0.14, 0.15])); // writePos 2 -> 5, not full
    s.push(block(10, 1));
    s.flush();

    expect(events).toEqual([
      {
        kind: 'final',
        pcm: concat(new Float32Array([0.11, 0.12, 0.13, 0.14, 0.15]), block(10, 1)),
      },
    ]);
  });

  it('chunk that exactly fills the remaining space: the ring becomes full', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(new Float32Array([0.01, 0.02, 0.03, 0.04])); // writePos 0 -> 4
    s.push(new Float32Array([0.05, 0.06])); // writePos 4 -> 6 == capacity: wraps to 0, full
    s.push(block(10, 1));
    s.flush();

    expect(events).toEqual([
      {
        kind: 'final',
        pcm: concat(new Float32Array([0.01, 0.02, 0.03, 0.04, 0.05, 0.06]), block(10, 1)),
      },
    ]);
  });

  it('chunk that wraps past the end of the ring: reading rebuilds chronological order', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.push(new Float32Array([0.01, 0.02, 0.03, 0.04])); // writePos 0 -> 4
    // 2 slots remain, chunk is 4 long: writes [0.11,0.12] at the tail
    // (pos 4,5), then [0.13,0.14] at the head (pos 0,1), overwriting 0.01/0.02
    s.push(new Float32Array([0.11, 0.12, 0.13, 0.14]));
    s.push(block(10, 1));
    s.flush();

    expect(events).toEqual([
      {
        kind: 'final',
        pcm: concat(new Float32Array([0.03, 0.04, 0.11, 0.12, 0.13, 0.14]), block(10, 1)),
      },
    ]);
  });

  it('preRollMs = 0: write and read are no-ops, no pre-roll in the utterance', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);
    s.push(new Float32Array([0.05, 0.05, 0.05, 0.05, 0.05])); // writePreRoll: capacity 0 -> return
    s.push(block(10, 1));
    s.flush();

    expect(events).toEqual([{ kind: 'final', pcm: block(10, 1) }]);
  });

  it('ring already full, a new chunk smaller than capacity wraps again: FIFO eviction of the oldest samples', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent); // capacity 6
    s.push(new Float32Array([0.01, 0.02, 0.03, 0.04, 0.05, 0.06])); // fills it exactly, wraps to 0, full
    s.push(new Float32Array([0.07, 0.08])); // writePos 0 -> 2: overwrites the 2 oldest samples (0.01, 0.02)
    s.push(block(10, 1));
    s.flush();

    expect(events).toEqual([
      {
        kind: 'final',
        // the 2 oldest samples (0.01, 0.02) were evicted: the other 4 remain plus the 2 new ones
        pcm: concat(new Float32Array([0.03, 0.04, 0.05, 0.06, 0.07, 0.08]), block(10, 1)),
      },
    ]);
  });

  it('writePreRoll keeps the ring warm while already SPEAKING: the next utterance inherits the just-written pre-roll, not the stale pre-onset one', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent); // preRollMs 6 by default (capacity 6)

    s.push(block(6, 0.05)); // initial pause: fills the ring with 0.05
    s.push(block(10, 1)); // onset: consumes the pre-roll (0.05*6), utteranceLength 16
    // speech in progress: if the ring stays warm (writePreRoll also called
    // while SPEAKING), it gets fully overwritten with 0.9; if that call were
    // removed the ring would stay stuck at 0.05
    s.push(block(6, 0.9));
    s.flush(); // closes the first utterance
    expect(events[0]).toEqual({
      kind: 'final',
      pcm: concat(block(6, 0.05), block(10, 1), block(6, 0.9)),
    });

    s.push(block(10, 1)); // new onset: the pre-roll read NOW reveals whether the ring was warm
    s.flush();
    expect(events[1]).toEqual({ kind: 'final', pcm: concat(block(6, 0.9), block(10, 1)) });
  });
});

describe('Segmenter — hangover and silence', () => {
  it('consecutive silence below hangoverSamples does not close; a word resets the count; >= hangover closes including the tail', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);

    s.push(block(6, 1)); // onset, utteranceLength 6
    s.push(block(3, 0.2)); // silenceRun 3 < 5, no event
    expect(onEvent).not.toHaveBeenCalled();

    s.push(block(2, 1)); // speech: resets silenceRunSamples to 0
    s.push(block(4, 0.2)); // silenceRun 4 < 5, still no event
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(true);

    s.push(block(1, 0.2)); // silenceRun 4+1 = 5 >= 5: closes
    expect(s.speaking).toBe(false);

    expect(events).toEqual([
      {
        kind: 'final',
        // all 5 chunks, including the hangover's silence tail: 6+3+2+4+1 = 16
        pcm: concat(block(6, 1), block(3, 0.2), block(2, 1), block(4, 0.2), block(1, 0.2)),
      },
    ]);
  });

  it('hangover closes the utterance but the useful samples stay below minUtteranceMs: no event emitted', () => {
    // short onset (3) followed by a complete hangover (5): utteranceLength 8,
    // useful = 8 - 0 (leadingPreRoll) - 5 (silenceRun) = 3 < 10 -> finalizeUtterance
    // fires but stays silent, unlike the case above where useful was >= 10.
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);
    s.push(block(3, 1));
    s.push(block(2, 0.1)); // silenceRun 2 < 5
    s.push(block(3, 0.1)); // silenceRun 5 >= 5: closes, but useful 3 < 10
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);
  });

  it('rms EXACTLY at the threshold WHILE SPEAKING (>=, not >): resets silenceRunSamples instead of accumulating it', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent); // hangover 5

    s.push(block(10, 1)); // onset, utteranceLength 10
    s.push(block(3, 0.2)); // silenceRun 3 < 5, no event
    // exactly at the threshold: with '>=' this resets to 0; with '>' it would rise to 3+1=4
    s.push(block(1, 0.25));
    // if reset: silenceRun 4 < 5, still nothing; with the mutant (not reset)
    // it would be 3+1+4 = 8 >= 5 and would already close here, failing the assertion below
    s.push(block(4, 0.2));
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(true);

    s.push(block(1, 0.2)); // if correctly reset: 4+1 = 5 >= 5, closes now
    expect(s.speaking).toBe(false);
    expect(events).toEqual([
      {
        kind: 'final',
        pcm: concat(block(10, 1), block(3, 0.2), block(1, 0.25), block(4, 0.2), block(1, 0.2)),
      },
    ]);
  });
});

describe('Segmenter — minUtteranceMs', () => {
  it('useful samples exactly at the threshold (>=): emits', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);
    s.push(block(10, 1)); // == minUtteranceSamples
    s.flush();
    expect(events).toEqual([{ kind: 'final', pcm: block(10, 1) }]);
  });

  it('useful samples one sample below the threshold: emits nothing', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);
    s.push(block(9, 1)); // < minUtteranceSamples
    s.flush();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('README §9 point 6: a short click preceded by a pause must not qualify on pre-roll samples alone', () => {
    const { onEvent } = listener();
    // preRollMs 20 -> preRollSamples 20, already past minUtteranceSamples (10)
    // on its own: if the pre-roll counted as "useful" a 3-sample click would pass anyway.
    const s = new Segmenter(cfgNoInterim({ preRollMs: 20 }), onEvent);
    s.push(block(20, 0.1)); // fills the whole pre-roll ring (a long pause)
    s.push(block(3, 1)); // click: an onset of only 3 samples, below minUtteranceMs
    s.flush();
    expect(onEvent).not.toHaveBeenCalled();
  });
});

describe('Segmenter — interim', () => {
  it('emits every interimIntervalSamples with the whole utterance accumulated so far; the counter resets on every emission', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfg({ preRollMs: 0 }), onEvent); // interimIntervalSamples = 9

    s.push(block(5, 1)); // onset: samplesSinceInterim zeroed after opening
    s.push(block(4, 1)); // 0+4=4 < 9: no interim
    expect(onEvent).not.toHaveBeenCalled();

    s.push(block(5, 1)); // 4+5=9 >= 9: interim, with ALL 14 samples so far
    expect(events).toEqual([{ kind: 'interim', pcm: block(14, 1) }]);

    s.push(block(9, 1)); // counter restarted from 0: 0+9=9 >= 9, second interim
    expect(events).toEqual([
      { kind: 'interim', pcm: block(14, 1) },
      { kind: 'interim', pcm: block(23, 1) }, // the whole utterance, not just the delta
    ]);

    s.flush(); // usefulSamples 23 >= 10: closing final
    expect(events).toEqual([
      { kind: 'interim', pcm: block(14, 1) },
      { kind: 'interim', pcm: block(23, 1) },
      { kind: 'final', pcm: block(23, 1) },
    ]);
  });
});

describe('Segmenter — forced flush on maxUtteranceMs (forcedFlushContinue)', () => {
  /**
   * Deliberately high hangover: in these tests the silences only serve to
   * create a "natural pause" candidate for the cut — they must never close
   * the utterance on their own before maxUtteranceSamples fires.
   */
  const FF = cfgNoInterim({ silenceHangoverMs: 1000, preRollMs: 0 });
  // maxUtteranceSamples 40, floor(40/4)=10, msToSamples(1500,1000)=1500 -> backtrack = 10

  it('recent pause within the backtrack window (distance == 10, boundary is <=): the cut lands on the pause, the two segments are contiguous', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfg({ silenceHangoverMs: 1000, preRollMs: 6 }), onEvent);

    // pre-roll: 6 samples of pause, then it enters the utterance as a lead-in
    s.push(block(6, 0.1));
    s.push(block(20, 1)); // onset: utteranceLength 6+20 = 26
    s.push(block(4, 0.1)); // natural pause: lastPauseOffset = 30
    s.push(block(10, 1)); // utteranceLength 40 >= 40: forced flush, distance 40-30=10 <= 10

    expect(s.speaking).toBe(true); // forcedFlushContinue does not exit SPEAKING
    expect(events).toEqual([
      {
        kind: 'final',
        // pre-roll + onset + pause: the first 30 samples, cut at the pause
        pcm: concat(block(6, 0.1), block(20, 1), block(4, 0.1)),
      },
    ]);

    // the tail (the last 10, all speech) stays in the buffer: leadingPreRollSamples
    // was zeroed by the cut, so those 10 samples alone are enough to clear
    // minUtteranceSamples when closed with flush()
    s.flush();
    expect(events).toEqual([
      { kind: 'final', pcm: concat(block(6, 0.1), block(20, 1), block(4, 0.1)) },
      { kind: 'final', pcm: block(10, 1) },
    ]);

    // acceptance criterion from README §13 point 4: no sample lost or duplicated
    const reassembled = concat(events[0]!.pcm, events[1]!.pcm);
    const original = concat(block(6, 0.1), block(20, 1), block(4, 0.1), block(10, 1));
    expect(reassembled).toEqual(original);
  });

  it('pause just outside the window (distance == 11, boundary is <=): the cut lands at the end of the buffer, not on the pause', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(FF, onEvent);

    s.push(block(24, 1)); // onset
    s.push(block(5, 0.1)); // pause: lastPauseOffset = 29
    s.push(block(11, 1)); // utteranceLength 40, distance 40-29=11 > 10: pause discarded

    expect(s.speaking).toBe(true);
    expect(events).toEqual([{ kind: 'final', pcm: concat(block(24, 1), block(5, 0.1), block(11, 1)) }]);

    // rest.length === 0: the buffer restarts empty
    s.flush();
    expect(events).toEqual([{ kind: 'final', pcm: concat(block(24, 1), block(5, 0.1), block(11, 1)) }]);
  });

  it('no natural pause observed (lastPauseOffset stays 0, below minUtteranceSamples): a clean cut at the end of the buffer', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(FF, onEvent);

    s.push(block(20, 1));
    s.push(block(20, 1)); // utteranceLength 40, never dropped below threshold: lastPauseOffset still 0

    expect(events).toEqual([{ kind: 'final', pcm: block(40, 1) }]);
    expect(s.speaking).toBe(true);

    // rest is empty: a subsequent flush has nothing to emit
    s.flush();
    expect(events).toEqual([{ kind: 'final', pcm: block(40, 1) }]);
    expect(s.speaking).toBe(false);
  });

  it('maxSplitBacktrackSamples = min(1500ms, floor(max/4)): when the constant-1500ms branch wins (not floor(max/4))', () => {
    // sampleRate 10: maxUtteranceMs 8000 -> maxUtteranceSamples 80, floor(80/4) = 20.
    // msToSamples(1500,10) = 15. min(15, 20) = 15: the 1500ms constant wins.
    // If the code mistakenly used floor(max/4)=20, a distance of 16 would
    // still cut on the pause: the test below rules that out.
    const MS_BRANCH = cfgNoInterim({
      sampleRate: 10,
      silenceHangoverMs: 1000,
      minUtteranceMs: 300,
      maxUtteranceMs: 8000,
      preRollMs: 0,
    });

    // distance 15 <= 15: the pause is just inside the window -> cut there
    {
      const { onEvent, events } = listener();
      const s = new Segmenter(MS_BRANCH, onEvent);
      s.push(block(61, 1)); // onset
      s.push(block(4, 0.1)); // pause: lastPauseOffset = 65
      s.push(block(15, 1)); // utteranceLength 80, distance 80-65=15
      expect(events).toEqual([{ kind: 'final', pcm: concat(block(61, 1), block(4, 0.1)) }]);
    }

    // distance 16 > 15: just outside -> no cut on the pause (this would fail
    // if the limit were actually 20, the floor(max/4) value)
    {
      const { onEvent, events } = listener();
      const s = new Segmenter(MS_BRANCH, onEvent);
      s.push(block(60, 1)); // onset
      s.push(block(4, 0.1)); // pause: lastPauseOffset = 64
      s.push(block(16, 1)); // utteranceLength 80, distance 80-64=16
      // falls back to the end of the buffer: the final includes everything, pause included
      expect(events).toEqual([{ kind: 'final', pcm: concat(block(60, 1), block(4, 0.1), block(16, 1)) }]);
    }
  });

  it('push([]) DURING speaking must not be able to "move" lastPauseOffset: stays a no-op even when the initial guard is skipped', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(FF, onEvent);

    s.push(block(20, 1)); // onset, utteranceLength 20
    s.push(block(4, 0.1)); // natural pause: lastPauseOffset = 24
    s.push(block(6, 1)); // speech: silenceRunSamples reset, lastPauseOffset stays 24

    // no-op guaranteed by `if (pcm.length === 0) return`: if that guard were
    // removed, computeRms([]) is NaN (>= threshold is false) and it would
    // still fall into the "silence" branch, which overwrites lastPauseOffset
    // with the CURRENT utteranceLength (30) instead of leaving it at 24 —
    // a completely empty push must not be able to alter the pause candidate
    // for the cut.
    s.push(new Float32Array(0));

    s.push(block(10, 1)); // utteranceLength 40 >= 40: forced flush. distance from 24 = 16 > 10: no cut
    expect(s.speaking).toBe(true);
    expect(events).toEqual([
      {
        kind: 'final',
        // no cut on the pause: if lastPauseOffset had been moved to 30 by
        // the empty push, distance 40-30=10<=10 would have cut there instead of at the end of the buffer
        pcm: concat(block(20, 1), block(4, 0.1), block(6, 1), block(10, 1)),
      },
    ]);
  });

  it('L230, minUtteranceSamples > maxSplitBacktrackSamples: pause candidate BELOW minUtteranceSamples (16 < 17) but inside the backtrack window must not cut (>= on the first term, not forced to true)', () => {
    const BOUNDARY = cfgNoInterim({
      silenceHangoverMs: 1000,
      minUtteranceMs: 17,
      maxUtteranceMs: 20,
      preRollMs: 0,
    });
    // maxUtteranceSamples 20, floor(20/4)=5, msToSamples(1500,1000)=1500 -> backtrack = 5
    // minUtteranceSamples 17
    const { onEvent, events } = listener();
    const s = new Segmenter(BOUNDARY, onEvent);

    s.push(block(15, 1)); // onset, utteranceLength 15
    s.push(block(1, 0.1)); // pause: lastPauseOffset = 16 (< 17 = minUtteranceSamples)
    s.push(block(1, 1)); // speech: utteranceLength 17, lastPauseOffset stays 16
    s.push(block(3, 1)); // utteranceLength 20 >= 20: forced flush, distance 20-16=4 <= 5

    expect(s.speaking).toBe(true);
    expect(events).toEqual([
      {
        kind: 'final',
        // 16 < 17: the first term is false, so no cut on the pause despite
        // the distance being inside the backtrack window
        pcm: concat(block(15, 1), block(1, 0.1), block(1, 1), block(3, 1)),
      },
    ]);
  });

  it('L230, exact boundary lastPauseOffset === minUtteranceSamples (17 === 17): with >= it cuts on the pause, with > (non-boundary) it would not', () => {
    const BOUNDARY = cfgNoInterim({
      silenceHangoverMs: 1000,
      minUtteranceMs: 17,
      maxUtteranceMs: 20,
      preRollMs: 0,
    });
    // maxUtteranceSamples 20, backtrack 5, minUtteranceSamples 17
    const { onEvent, events } = listener();
    const s = new Segmenter(BOUNDARY, onEvent);

    s.push(block(16, 1)); // onset, utteranceLength 16
    s.push(block(1, 0.1)); // pause: lastPauseOffset = 17 (=== exactly minUtteranceSamples)
    s.push(block(3, 1)); // utteranceLength 20 >= 20: forced flush, distance 20-17=3 <= 5

    expect(s.speaking).toBe(true);
    expect(events).toEqual([
      {
        kind: 'final',
        // 17 >= 17 true: cut on the pause, not at the end of the buffer
        pcm: concat(block(16, 1), block(1, 0.1)),
      },
    ]);
  });

  it('a forced flush reached by a push BELOW threshold (not by speech): the accumulated silenceRunSamples is clamped to 0, not left at its pre-cut value', () => {
    // hangoverSamples 11: if the clamp `Math.min(silenceRunSamples, utteranceLength)`
    // didn't correctly zero the count after the forced cut, a single
    // subsequent sample of silence (10+1=11 >= 11) would close the
    // utterance immediately; with the correct clamp it takes well more
    // than one sample (0+1=1 < 11).
    const CLAMP = cfgNoInterim({ silenceHangoverMs: 11, minUtteranceMs: 10, maxUtteranceMs: 40, preRollMs: 0 });
    const { onEvent, events } = listener();
    const s = new Segmenter(CLAMP, onEvent);

    s.push(block(30, 1)); // onset, utteranceLength 30
    s.push(block(5, 0.1)); // silence: silenceRunSamples 5, lastPauseOffset 35
    // this same push BELOW threshold triggers the forced flush (utteranceLength
    // 40 >= 40): silenceRunSamples rises to 10 and lastPauseOffset is updated
    // to 40 in the same push, BEFORE forcedFlushContinue runs
    s.push(block(5, 0.1));

    expect(s.speaking).toBe(true);
    expect(events).toEqual([
      { kind: 'final', pcm: concat(block(30, 1), block(5, 0.1), block(5, 0.1)) },
    ]);

    // if the clamp left silenceRunSamples at 10 instead of zeroing it, this
    // single sample would push it to 11 >= hangoverSamples and close immediately
    s.push(block(1, 0.1));
    expect(s.speaking).toBe(true);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });
});

describe('Segmenter — flush()', () => {
  it('not speaking: flush emits nothing', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent);
    s.flush();
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);
  });

  it('not speaking, minUtteranceMs 0: the guard prevents a phantom final even when usefulSamples() (always >= 0) would alone clear the threshold', () => {
    const { onEvent } = listener();
    const s = new Segmenter(cfgNoInterim({ minUtteranceMs: 0 }), onEvent);
    // never speaking: without the `if (!speakingFlag) return` guard, with
    // minUtteranceSamples 0 the usefulSamples() >= 0 check would always be
    // true and would emit a phantom final with empty pcm
    s.flush();
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);
  });

  it('speaking and long enough: emits a final and resets state for the next push', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);
    s.push(block(9, 1)); // too short
    s.flush();
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);

    // a subsequent push starts from scratch: the final does not contain the 9 discarded samples
    s.push(block(10, 1));
    s.flush();
    expect(events).toEqual([{ kind: 'final', pcm: block(10, 1) }]);
  });
});

describe('Segmenter — reset()', () => {
  it('discards the utterance AND the pre-roll ring without emitting anything; the next push starts clean', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent); // preRollMs 6 (default BASE)
    s.push(new Float32Array([0.1, 0.1, 0.1])); // 3 samples in the pre-roll ring
    s.push(block(10, 1)); // opens the utterance, consumes the pre-roll
    expect(s.speaking).toBe(true);

    s.reset();
    expect(onEvent).not.toHaveBeenCalled();
    expect(s.speaking).toBe(false);

    // if the pre-roll ring hadn't been cleared by reset(), the next onset
    // would carry along the 3 leftover samples: the final would be 13 long,
    // not 10 — the exact length proves BOTH buffers were discarded.
    s.push(block(10, 1));
    s.flush();
    expect(events).toEqual([{ kind: 'final', pcm: block(10, 1) }]);
  });
});

describe('Segmenter — the speaking getter across the whole lifecycle', () => {
  it('reflects the state at every transition: IDLE -> SPEAKING -> close -> reset -> SPEAKING -> flush', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim({ preRollMs: 0 }), onEvent);

    expect(s.speaking).toBe(false);
    s.push(silence(3));
    expect(s.speaking).toBe(false);

    s.push(block(10, 1));
    expect(s.speaking).toBe(true);

    // useful = 10 (onset) + 5 (hangover tail, excluded) -> 10 >= minUtteranceSamples: emits
    s.push(block(5, 0.1)); // silenceRun 5 >= hangoverSamples 5: closes
    expect(s.speaking).toBe(false);
    expect(events).toEqual([{ kind: 'final', pcm: concat(block(10, 1), block(5, 0.1)) }]);

    s.push(block(10, 1));
    expect(s.speaking).toBe(true);

    s.reset();
    expect(s.speaking).toBe(false);

    s.push(block(10, 1));
    expect(s.speaking).toBe(true);

    s.flush();
    expect(s.speaking).toBe(false);
    expect(events).toEqual([
      { kind: 'final', pcm: concat(block(10, 1), block(5, 0.1)) },
      { kind: 'final', pcm: block(10, 1) },
    ]);
  });
});

describe('Segmenter — fresh copy of the emitted pcm', () => {
  it('mutating the emitted pcm does not corrupt internal buffers (pre-roll ring included)', () => {
    const { onEvent, events } = listener();
    const s = new Segmenter(cfgNoInterim(), onEvent); // preRollMs 6

    s.push(block(6, 0.1)); // pre-roll #1
    s.push(block(10, 1));
    s.flush();
    const final1 = events[0]!.pcm;
    expect(final1).toEqual(concat(block(6, 0.1), block(10, 1)));

    final1.fill(999); // mutation of the pcm received by the caller

    s.push(block(6, 0.15)); // pre-roll #2, a different and distinguishable value
    s.push(block(10, 1));
    s.flush();
    const final2 = events[1]!.pcm;

    // if readPreRoll/concatUtterance had shared memory with the internal
    // ring, final1's mutation would show up here as 999 instead of 0.15
    expect(final2).toEqual(concat(block(6, 0.15), block(10, 1)));
  });
});
