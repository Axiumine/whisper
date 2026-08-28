/**
 * Microphone enumeration and management of the device-picker <select>.
 */

/** true once getUserMedia has successfully unlocked device labels. */
let labelPermissionGranted = false;

/** deviceId for the "none found" device, never really selectable. */
const NO_DEVICE_VALUE = '';

/**
 * navigator.mediaDevices can be absent on insecure origins (http, non-localhost):
 * here that failure becomes a readable error instead of a cryptic TypeError downstream.
 */
function requireMediaDevices(): MediaDevices {
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices) {
    throw new Error(
      'Audio APIs unavailable: a secure origin is required (HTTPS or localhost).'
    );
  }
  return mediaDevices;
}

/**
 * Unlocks device labels by requesting microphone permission once, then immediately
 * stops the stream (it must not stay on). Idempotent: if permission was already
 * granted in this session, it won't ask again. If the user denies it, the error
 * propagates to the caller.
 */
export async function ensureLabelPermission(): Promise<void> {
  if (labelPermissionGranted) return;
  const mediaDevices = requireMediaDevices();
  const stream = await mediaDevices.getUserMedia({ audio: true });
  for (const track of stream.getTracks()) track.stop();
  labelPermissionGranted = true;
}

/** Lists the audio input devices (kind === 'audioinput'). */
export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  const mediaDevices = requireMediaDevices();
  const devices = await mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput');
}

/**
 * Repopulates the <select> with the available microphones, preserving the current
 * selection if that device still exists (otherwise selects the first one). If there
 * are no microphones, shows a single disabled option and disables the select.
 */
export async function refreshMicSelect(select: HTMLSelectElement): Promise<void> {
  const mics = await listMicrophones();
  const previousValue = select.value;

  select.innerHTML = '';

  if (mics.length === 0) {
    const opt = document.createElement('option');
    opt.value = NO_DEVICE_VALUE;
    opt.textContent = 'No microphone found';
    opt.disabled = true;
    opt.selected = true;
    select.appendChild(opt);
    select.disabled = true;
    return;
  }

  select.disabled = false;
  mics.forEach((mic, i) => {
    const opt = document.createElement('option');
    opt.value = mic.deviceId;
    opt.textContent = mic.label || `Microphone ${i + 1}`;
    select.appendChild(opt);
  });

  select.value = mics.some((m) => m.deviceId === previousValue)
    ? previousValue
    : mics[0].deviceId;
}

/**
 * Registers a listener on 'devicechange' (mic hot-plugged/unplugged).
 * Returns the unsubscribe function.
 */
export function watchDeviceChanges(cb: () => void): () => void {
  const mediaDevices = requireMediaDevices();
  mediaDevices.addEventListener('devicechange', cb);
  return () => mediaDevices.removeEventListener('devicechange', cb);
}
