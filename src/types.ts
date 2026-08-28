/**
 * Types shared across modules. No runtime dependency, type-level only.
 */

/* ------------------------------------------------------------------ audio */

export interface CaptureOptions {
  /** deviceId of the microphone chosen in the UI; absent = system default */
  deviceId?: string;
  /** mono PCM frame at `sampleRate` (nominally 16 kHz) */
  onFrames: (pcm: Float32Array) => void;
  /** RMS of the current block, ~20 Hz, for the VU meter */
  onLevel?: (rms: number) => void;
}

export interface Capture {
  stop(): Promise<void>;
  /** actual AudioContext sample rate (may differ from 16000) */
  readonly sampleRate: number;
}

export interface SegmenterConfig {
  sampleRate: number;          // 16000
  silenceRmsThreshold: number; // 0.01 (tune as needed)
  silenceHangoverMs: number;   // 700  — silence that closes the utterance
  minUtteranceMs: number;      // 400  — below this threshold, it's dropped
  maxUtteranceMs: number;      // 10000 — forced flush
  preRollMs: number;           // 300  — audio kept before the onset
  interimIntervalMs: number;   // 1500 — cadence of partial transcriptions
}

export type SegmentEvent =
  | { kind: 'interim'; pcm: Float32Array }   // current buffer, utterance in progress
  | { kind: 'final';   pcm: Float32Array };  // closed utterance

export type SegmentListener = (ev: SegmentEvent) => void;

/* ------------------------------------------------------------- transcribe */

export interface TranscribeResult {
  text: string;
}

/** Job queued toward whisper-server. */
export type JobKind = 'interim' | 'final';

export interface QueueStats {
  /** jobs waiting to start */
  pending: number;
  /** jobs currently in flight (0 or 1: concurrency 1) */
  inFlight: number;
}

/* ---------------------------------------------------------------- ui/app */

export type AppStatus = 'idle' | 'listening' | 'speaking' | 'transcribing' | 'error';
