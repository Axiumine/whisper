/**
 * HTTP client toward whisper-server (proxied by Vite on /api -> :8081).
 */

import type { TranscribeResult } from '../types';

/** Transcription endpoint (rewritten by Vite: /api -> http://127.0.0.1:8081). */
const ENDPOINT = '/api/inference';

/** Root endpoint, used only to check that the server responds. */
const ROOT_ENDPOINT = '/api/';

/** Timeout for the `serverAlive` probe: the server must respond promptly or it's considered down. */
const ALIVE_TIMEOUT_MS = 3000;

/**
 * Timeout for a single transcription. Without it, a hung server (a stalled CUDA
 * inference, a mutex that never releases) would keep the concurrency-1 queue
 * blocked forever, and the retry banner would never trigger. Generous relative to
 * `maxUtteranceMs` = 10 s.
 */
const TRANSCRIBE_TIMEOUT_MS = 60000;

/**
 * Marker that whisper-server emits on audio with no actual speech (silence,
 * music, noise): a single token wrapped in `[]` or `()` with no nested brackets,
 * e.g. `[BLANK_AUDIO]`, `[Musica]`, `(rumore)`.
 *
 * The negated classes `[^\[\]]` / `[^()]` are deliberate: with a greedy `.*`, text
 * like `[BLANK_AUDIO] Ciao a tutti [BLANK_AUDIO]` would get wiped out entirely,
 * real speech included.
 */
const MARKER_SOURCE = String.raw`(?:\[[^\[\]]*\]|\([^()]*\))`;

/** Markers at the start and end: stripped only at the edges, never mid-sentence. */
const EDGE_MARKERS = new RegExp(
  `^(?:\\s*${MARKER_SOURCE})+|(?:${MARKER_SOURCE}\\s*)+$`,
  'g',
);

/** HTTP error from the transcription server: exposes status and body for logging. */
export class TranscribeHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`whisper-server responded ${status}`);
    this.name = 'TranscribeHttpError';
    this.status = status;
    this.body = body;
  }
}

function isRecordWithText(value: unknown): value is { text: unknown } {
  return typeof value === 'object' && value !== null && 'text' in value;
}

/** Extracts the `text` field from the JSON response, tolerating malformed shapes. */
function extractText(payload: unknown): string {
  if (isRecordWithText(payload) && typeof payload.text === 'string') {
    return payload.text;
  }
  return '';
}

/** Sends the WAV to whisper-server and gets back the transcribed text (trimmed, non-speech markers filtered). */
export async function transcribe(wav: Blob, signal?: AbortSignal): Promise<TranscribeResult> {
  const form = new FormData();
  form.set('file', wav, 'audio.wav');
  form.set('temperature', '0.0');
  form.set('temperature_inc', '0.2');
  form.set('response_format', 'json');
  form.set('language', 'it');

  const timeoutSignal = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  // Do NOT set Content-Type by hand: the browser needs to generate the multipart boundary.
  const res = await fetch(ENDPOINT, { method: 'POST', body: form, signal: combinedSignal });

  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch {
      // body unreadable: the error still propagates, with status and an empty body
    }
    throw new TranscribeHttpError(res.status, body);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    // non-JSON body: `payload` stays undefined, extractText treats it as empty text
  }

  // No trim before the replace: the leading branch of EDGE_MARKERS already absorbs
  // the initial whitespace (`^(?:\s*MARKER)+`), and the trailing trim removes the rest.
  const text = extractText(payload).replace(EDGE_MARKERS, '').trim();

  return { text };
}

/** Checks whether whisper-server responds (any HTTP status counts as "alive"). */
export async function serverAlive(signal?: AbortSignal): Promise<boolean> {
  const timeoutSignal = AbortSignal.timeout(ALIVE_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    await fetch(ROOT_ENDPOINT, { method: 'GET', signal: combinedSignal });
    return true;
  } catch {
    return false;
  }
}
