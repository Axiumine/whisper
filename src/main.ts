/**
 * Wiring UI <-> pipeline: microphone -> Segmenter -> transcription queue -> textarea.
 * No domain logic here: just orchestration across the audio/, transcribe/, ui/ modules.
 */

import type { AppStatus, Capture, JobKind, SegmentEvent } from './types';
import { startCapture, TARGET_SAMPLE_RATE } from './audio/capture';
import { DEFAULT_SEGMENTER_CONFIG, Segmenter, resampleLinear } from './audio/segmenter';
import { encodeWav16 } from './audio/wav';
import { TranscribeHttpError, serverAlive, transcribe } from './transcribe/client';
import { TranscribeQueue } from './transcribe/queue';
import { Transcript } from './ui/transcript';
import { ensureLabelPermission, refreshMicSelect, watchDeviceChanges } from './ui/devices';

/* --------------------------------------------------------------- constants */

const SERVER_START_COMMAND =
  './build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 4 --port 8081';
const SERVER_DOWN_MESSAGE = 'Transcription server not running. Start it with:';
const SERVER_RETRY_MS = 5000;
const MIC_DENIED_MESSAGE =
  "Microphone permission denied. Allow access from the browser settings " +
  "(padlock icon in the address bar) and reload the page. " +
  "Note: the microphone requires a secure origin (HTTPS or localhost).";
const COPY_FEEDBACK_MS = 1500;

const STATUS_LABELS: Record<AppStatus, string> = {
  idle: 'idle',
  listening: 'listening',
  speaking: 'speaking',
  transcribing: 'transcribing…',
  error: 'error',
};

/* ------------------------------------------------------------------ DOM */

/** Fetches an element by id, typed; throws if missing (fail fast at boot). */
function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) {
    throw new Error(`Element #${id} missing from the DOM.`);
  }
  return found as T;
}

const micSelect = el<HTMLSelectElement>('mic');
const toggleBtn = el<HTMLButtonElement>('toggle');
const statusEl = el<HTMLSpanElement>('status');
const vuBar = el<HTMLDivElement>('vu-bar');
const outText = el<HTMLTextAreaElement>('out');
const copyBtn = el<HTMLButtonElement>('copy');
const clearBtn = el<HTMLButtonElement>('clear');
const latencyEl = el<HTMLSpanElement>('latency');
const bannerEl = el<HTMLDivElement>('banner');

/* --------------------------------------------------------------- state */

let capture: Capture | null = null;
let segmenter: Segmenter | null = null;
let currentStatus: AppStatus | null = null;
let busy = false; // true during the async start/stop, to prevent double clicks
let micsAvailable = false;
let applyingProgrammatic = false; // true while WE are the one writing to #out
let adoptingUserEdit = false; // true while handling a user input: no re-render
let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let serverPollTimer: ReturnType<typeof setInterval> | null = null;
/**
 * True after a manual edit of the textarea: interims from the abandoned utterance
 * must not reappear tacked onto the text the user just rewrote.
 * Reset on the first event of the next utterance.
 */
// Stryker disable next-line BooleanLiteral: the initial value isn't observable. The
// only read of `discardInterims` is in `onInterim`, and an interim job only exists if
// `handleSegmentEvent` has enqueued it — after assigning `false` to this same
// variable. The first value ever read is therefore never the initializer's.
let discardInterims = false;

type BannerReason = 'mic' | 'server';
interface BannerContent {
  message: string;
  command?: string;
}
/** The two banner causes are independent: mic denied and server down can coexist. */
const banners: Record<BannerReason, BannerContent | null> = { mic: null, server: null };

/* ------------------------------------------------------------- UI state */

function setStatus(next: AppStatus): void {
  if (next === currentStatus) return;
  currentStatus = next;
  statusEl.textContent = STATUS_LABELS[next];
  statusEl.classList.toggle('speaking', next === 'speaking');
}

/** Recomputes the overall status from the available signals (capture/segmenter/queue/banner). */
function refreshStatus(): void {
  let next: AppStatus;
  if (capture) {
    if (segmenter?.speaking) {
      next = 'speaking';
    } else if (queue.inFlight > 0) {
      next = 'transcribing';
    } else {
      next = 'listening';
    }
  } else if (queue.inFlight > 0) {
    next = 'transcribing'; // last utterance (Stop's flush) still in flight
  } else if (banners.mic !== null || banners.server !== null) {
    next = 'error';
  } else {
    next = 'idle';
  }
  setStatus(next);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* --------------------------------------------------------------- banner */

/** Redraws the banner with every active cause: none overwrites the other. */
function renderBanner(): void {
  bannerEl.textContent = '';
  let visible = false;

  for (const reason of ['mic', 'server'] as const) {
    const content = banners[reason];
    if (!content) continue;
    visible = true;

    const block = document.createElement('p');
    block.textContent = content.message;
    if (content.command) {
      const code = document.createElement('code');
      code.textContent = content.command;
      block.appendChild(code);
    }
    bannerEl.appendChild(block);
  }

  bannerEl.classList.toggle('visible', visible);
  refreshStatus();
}

function showBanner(reason: BannerReason, message: string, command?: string): void {
  // An undefined `command` and an absent property are the same thing to renderBanner,
  // which tests `if (content.command)`: no ternary needed here.
  banners[reason] = { message, command };
  renderBanner();
}

/** Hides only the given cause: a banner from another origin stays on screen. */
function hideBanner(reason: BannerReason): void {
  if (banners[reason] === null) return;
  banners[reason] = null;
  renderBanner();
}

/* ---------------------------------------------------- whisper-server */

function startServerPolling(): void {
  if (serverPollTimer !== null) return; // already polling
  showBanner('server', SERVER_DOWN_MESSAGE, SERVER_START_COMMAND);
  serverPollTimer = setInterval(() => {
    void checkServerRecovered();
  }, SERVER_RETRY_MS);
}

function stopServerPolling(): void {
  if (serverPollTimer === null) return;
  clearInterval(serverPollTimer);
  serverPollTimer = null;
}

async function checkServerRecovered(): Promise<void> {
  if (await serverAlive()) {
    stopServerPolling();
    hideBanner('server');
  }
}

/** Initial probe on page load: if the server is already down, polling starts right away. */
async function checkServerOnBoot(): Promise<void> {
  if (!(await serverAlive())) {
    startServerPolling();
  }
}

/* ---------------------------------------------------------------- transcript */

/**
 * Applies the new committed+interim value to the textarea while preserving UX:
 * auto-scroll to the bottom only if the caret was already there, otherwise the
 * user's selection and scroll position stay untouched.
 */
function applyTranscriptValue(value: string): void {
  // While `adoptUserEdit` is running, the textarea already holds exactly `value`:
  // rewriting it would break IME composition and dead keys (accents) mid-keystroke.
  if (adoptingUserEdit) return;

  const oldLength = outText.value.length;
  // The start of the selection is enough to check: the DOM always keeps
  // selectionEnd >= selectionStart (the selectionStart setter pushes selectionEnd
  // forward with it), so if the start is at the end so is the end.
  const wasAtEnd = outText.selectionStart >= oldLength;
  const prevStart = outText.selectionStart;
  const prevEnd = outText.selectionEnd;
  const prevScrollTop = outText.scrollTop;

  applyingProgrammatic = true;
  outText.value = value;
  applyingProgrammatic = false;

  if (wasAtEnd) {
    outText.selectionStart = outText.selectionEnd = value.length;
    outText.scrollTop = outText.scrollHeight;
  } else {
    outText.selectionStart = prevStart;
    outText.selectionEnd = prevEnd;
    outText.scrollTop = prevScrollTop;
  }
}

/** The user hand-edited the textarea: the edit becomes the new committed text, never lost. */
function handleTextareaInput(): void {
  if (applyingProgrammatic) return; // one of our own updates via applyTranscriptValue, not a user edit

  // The utterance in progress has been "abandoned": the segmenter is reset so it
  // won't emit further interims or a final on audio that predates the edit. Final
  // jobs already queued are NOT touched (README §9: they take priority and are
  // never dropped), but interims still in flight must be ignored on arrival.
  segmenter?.reset();
  discardInterims = true;

  adoptingUserEdit = true;
  try {
    transcript.adoptUserEdit(outText.value);
  } finally {
    adoptingUserEdit = false;
  }
}

const transcript = new Transcript(applyTranscriptValue);

/* -------------------------------------------------------------------- queue */

function updateLatencyBadge(ms: number, kind: JobKind): void {
  latencyEl.textContent = `${kind === 'final' ? 'final' : 'interim'} ${Math.round(ms)} ms`;
}

function handleQueueError(err: unknown, kind: JobKind): void {
  // Request failed: the utterance is dropped and logged, capture never stops.
  console.error(`Transcription (${kind}) failed, utterance dropped:`, err);
  if (!(err instanceof TranscribeHttpError)) {
    // Non-HTTP error (fetch itself failed): the server is probably unreachable.
    startServerPolling();
  }
}

const queue = new TranscribeQueue({
  transcribe,
  onFinal: (text) => transcript.appendFinal(text),
  onInterim: (text) => {
    if (discardInterims) return; // interim from an utterance abandoned by a manual edit
    transcript.setInterim(text);
  },
  onError: (err, kind) => handleQueueError(err, kind),
  onStats: () => refreshStatus(),
  onLatency: (ms, kind) => updateLatencyBadge(ms, kind),
});

/* --------------------------------------------------------------- audio pipeline */

function handleSegmentEvent(ev: SegmentEvent): void {
  // New utterance after the manual edit: interims become valid again from here. An
  // old interim that still landed after this enqueue is already dropped by the
  // queue (the `latestSeq` guard).
  discardInterims = false;
  const wav = encodeWav16(ev.pcm, DEFAULT_SEGMENTER_CONFIG.sampleRate);
  queue.enqueue(ev.kind, wav);
}

function handleFrames(pcm: Float32Array): void {
  // A frame can arrive from the worklet after stop (capture and segmenter already
  // cleared), or with capture still alive but no segmenter, if its constructor threw.
  if (!capture || !segmenter) return;
  // No ternary on the sample rate: resampleLinear already returns `pcm` unchanged
  // when `from === to`.
  const frame = resampleLinear(pcm, capture.sampleRate, TARGET_SAMPLE_RATE);
  segmenter.push(frame);
  refreshStatus();
}

function handleLevel(rms: number): void {
  // Normal speech RMS is low (~0.01-0.1): a non-linear (sqrt) scale keeps the bar
  // readable even at low levels. Only writes style.width, never reads layout: no
  // layout thrashing even at ~20 Hz.
  const level = Math.min(1, Math.sqrt(rms) * 3);
  vuBar.style.width = `${(level * 100).toFixed(1)}%`;
}

function handleCaptureError(err: unknown): void {
  console.error('Microphone capture error:', err);
  if (err instanceof DOMException && err.name === 'NotAllowedError') {
    showBanner('mic', MIC_DENIED_MESSAGE);
  } else {
    showBanner(
      'mic',
      `Could not access the microphone: ${describeError(err)}. ` +
        "Check that the site is served over HTTPS or localhost and that a microphone is connected.",
    );
  }
}

function setToggleUI(active: boolean): void {
  toggleBtn.textContent = active ? 'Stop' : 'Start';
  micSelect.disabled = active || !micsAvailable;
}

async function startDictation(): Promise<void> {
  const deviceId = micSelect.value || undefined;
  try {
    const started = await startCapture({ deviceId, onFrames: handleFrames, onLevel: handleLevel });
    capture = started;
    if (started.sampleRate !== TARGET_SAMPLE_RATE) {
      console.warn(
        `Actual microphone sample rate: ${started.sampleRate} Hz (expected ${TARGET_SAMPLE_RATE} Hz). Applying fallback resampling.`,
      );
    }
    segmenter = new Segmenter(DEFAULT_SEGMENTER_CONFIG, handleSegmentEvent);
    hideBanner('mic');
    setToggleUI(true);
    refreshStatus();
  } catch (err) {
    handleCaptureError(err);
  }
}

async function stopDictation(toStop: Capture): Promise<void> {
  segmenter?.flush(); // doesn't lose the sentence still in progress
  capture = null;
  segmenter = null;
  vuBar.style.width = '0%'; // no more levels arrive without capture: the bar would stay frozen
  setToggleUI(false);
  refreshStatus();
  // `toStop` comes from the caller, which reads it inside `if (capture)`: it can't
  // be null here, so no guard (it would be an unreachable branch and coverage
  // would stay red forever — see docs/QUALITY-GATES.md).
  await toStop.stop(); // the mic actually turns off (LED off); the text stays in transcript
}

async function toggleDictation(): Promise<void> {
  if (busy) return;
  busy = true;
  toggleBtn.disabled = true;
  try {
    if (capture) {
      await stopDictation(capture);
    } else {
      await startDictation();
    }
  } finally {
    busy = false;
    updateToggleAvailability();
  }
}

/* ------------------------------------------------------------------- copy */

function legacyCopy(text: string): void {
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.style.position = 'fixed';
  temp.style.opacity = '0';
  document.body.appendChild(temp);
  temp.select();
  document.execCommand('copy');
  document.body.removeChild(temp);
}

function flashCopyFeedback(message: string): void {
  copyBtn.textContent = message;
  if (copyFeedbackTimer !== null) clearTimeout(copyFeedbackTimer);
  copyFeedbackTimer = setTimeout(() => {
    copyBtn.textContent = 'Copy';
    copyFeedbackTimer = null;
  }, COPY_FEEDBACK_MS);
}

async function handleCopyClick(): Promise<void> {
  const text = transcript.value;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    try {
      legacyCopy(text);
    } catch (err) {
      console.error('Clipboard copy failed:', err);
      flashCopyFeedback('Copy failed');
      return;
    }
  }
  flashCopyFeedback('Copied!');
}

function handleClearClick(): void {
  // "Clear" must leave the textarea empty and keep it that way: without also
  // clearing the queue and segmenter, the utterance in progress and jobs already
  // queued would rewrite the just-cleared text a moment after the click.
  queue.clear();
  segmenter?.reset();
  discardInterims = true;
  transcript.clear();
  refreshStatus();
}

/* ---------------------------------------------------------------- device */

function updateToggleAvailability(): void {
  // Without a mic, dictation can't start, but if already listening "Stop" stays clickable.
  toggleBtn.disabled = !micsAvailable && !capture;
}

async function refreshMicrophones(): Promise<void> {
  try {
    await refreshMicSelect(micSelect);
    micsAvailable = !micSelect.disabled;
  } catch (err) {
    console.error('Could not enumerate microphones:', err);
    micsAvailable = false;
  }
  // `refreshMicSelect` re-enables the select when it finds microphones: during an
  // active capture it must stay locked, otherwise the device could change mid-stream.
  micSelect.disabled = capture !== null || !micsAvailable;
  updateToggleAvailability();
}

async function initDevices(): Promise<void> {
  try {
    await ensureLabelPermission();
  } catch (err) {
    handleCaptureError(err);
  }
  await refreshMicrophones();
  watchDeviceChanges(() => {
    void refreshMicrophones();
  });
}

/* ------------------------------------------------------------------- boot */

function init(): void {
  toggleBtn.addEventListener('click', () => void toggleDictation());
  copyBtn.addEventListener('click', () => void handleCopyClick());
  clearBtn.addEventListener('click', handleClearClick);
  outText.addEventListener('input', handleTextareaInput);

  updateToggleAvailability(); // disabled until microphones are known
  refreshStatus();
  void initDevices();
  void checkServerOnBoot();
}

init();
