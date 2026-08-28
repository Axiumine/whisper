/**
 * `devices.ts` keeps module-level state (`labelPermissionGranted`): every test
 * re-imports it fresh with `vi.resetModules()`, otherwise the idempotency
 * test would contaminate the ones that follow it in this file.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMediaStream, installMediaDevices, type FakeDeviceInfo } from '../setup/fakes';

type DevicesModule = typeof import('../../src/ui/devices');

const NO_ORIGIN_MSG = 'Audio APIs unavailable: a secure origin is required (HTTPS or localhost).';

let devices: DevicesModule;

beforeEach(async () => {
  vi.resetModules();
  devices = await import('../../src/ui/devices');
});

describe('requireMediaDevices (API missing)', () => {
  it('ensureLabelPermission rejects with the exact message', async () => {
    installMediaDevices(null);
    await expect(devices.ensureLabelPermission()).rejects.toThrow(new Error(NO_ORIGIN_MSG));
  });

  it('listMicrophones rejects with the exact message', async () => {
    installMediaDevices(null);
    await expect(devices.listMicrophones()).rejects.toThrow(new Error(NO_ORIGIN_MSG));
  });

  it('watchDeviceChanges throws synchronously with the exact message', () => {
    installMediaDevices(null);
    expect(() => devices.watchDeviceChanges(vi.fn())).toThrow(new Error(NO_ORIGIN_MSG));
  });
});

describe('ensureLabelPermission', () => {
  it('calls getUserMedia once, stops every track it returns, then is a no-op', async () => {
    const stream = new FakeMediaStream(2);
    const handle = installMediaDevices({ stream })!;

    await devices.ensureLabelPermission();

    expect(handle.getUserMedia).toHaveBeenCalledTimes(1);
    expect(handle.getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(stream.tracks[1].stop).toHaveBeenCalledTimes(1);

    // second call: permission was already granted, no new getUserMedia call.
    await devices.ensureLabelPermission();
    expect(handle.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('propagates a getUserMedia rejection without setting the permission flag (the next attempt retries)', async () => {
    const err = new Error('Permission denied');
    const failing = installMediaDevices({ getUserMediaError: err })!;

    await expect(devices.ensureLabelPermission()).rejects.toBe(err);
    expect(failing.getUserMedia).toHaveBeenCalledTimes(1);

    const stream = new FakeMediaStream(1);
    const succeeding = installMediaDevices({ stream })!;

    await devices.ensureLabelPermission();
    expect(succeeding.getUserMedia).toHaveBeenCalledTimes(1);
    expect(stream.tracks[0].stop).toHaveBeenCalledTimes(1);
  });
});

describe('listMicrophones', () => {
  it('filters strictly on kind === "audioinput"', async () => {
    const audioIn1: FakeDeviceInfo = { deviceId: 'a1', kind: 'audioinput', label: 'Mic 1' };
    const audioOut: FakeDeviceInfo = { deviceId: 'o1', kind: 'audiooutput', label: 'Speaker' };
    const videoIn: FakeDeviceInfo = { deviceId: 'v1', kind: 'videoinput', label: 'Cam' };
    const audioIn2: FakeDeviceInfo = { deviceId: 'a2', kind: 'audioinput', label: 'Mic 2' };
    installMediaDevices({ devices: [audioIn1, audioOut, videoIn, audioIn2] });

    const result = await devices.listMicrophones();

    expect(result).toEqual([audioIn1, audioIn2]);
  });
});

describe('refreshMicSelect', () => {
  it('with no microphones shows a single disabled placeholder option and disables the select', async () => {
    installMediaDevices({ devices: [] });
    const select = document.createElement('select');

    await devices.refreshMicSelect(select);

    expect(select.options.length).toBe(1);
    const opt = select.options[0];
    expect(opt.value).toBe('');
    expect(opt.textContent).toBe('No microphone found');
    expect(opt.disabled).toBe(true);
    expect(opt.selected).toBe(true);
    expect(select.disabled).toBe(true);
  });

  it('with microphones re-enables the select, one option per mic, empty label => Microphone <1-based index>', async () => {
    const mics: FakeDeviceInfo[] = [
      { deviceId: 'd1', kind: 'audioinput', label: 'USB Mic' },
      { deviceId: 'd2', kind: 'audioinput', label: '' },
    ];
    installMediaDevices({ devices: mics });
    const select = document.createElement('select');
    select.disabled = true;

    await devices.refreshMicSelect(select);

    expect(select.disabled).toBe(false);
    expect(select.options.length).toBe(2);
    expect(select.options[0].value).toBe('d1');
    expect(select.options[0].textContent).toBe('USB Mic');
    expect(select.options[1].value).toBe('d2');
    expect(select.options[1].textContent).toBe('Microphone 2');
    // select empty to start: no valid prior selection -> first mic.
    expect(select.value).toBe('d1');
  });

  it('preserves the previous selection if the device still exists', async () => {
    const mics: FakeDeviceInfo[] = [
      { deviceId: 'd1', kind: 'audioinput', label: 'Mic A' },
      { deviceId: 'd2', kind: 'audioinput', label: 'Mic B' },
    ];
    installMediaDevices({ devices: mics });
    const select = document.createElement('select');
    await devices.refreshMicSelect(select);
    select.value = 'd2';

    await devices.refreshMicSelect(select);

    expect(select.value).toBe('d2');
  });

  it('falls back to the first mic if the previous selection is gone', async () => {
    installMediaDevices({
      devices: [
        { deviceId: 'd1', kind: 'audioinput', label: 'Mic A' },
        { deviceId: 'd2', kind: 'audioinput', label: 'Mic B' },
      ],
    });
    const select = document.createElement('select');
    await devices.refreshMicSelect(select);
    select.value = 'd2';

    installMediaDevices({ devices: [{ deviceId: 'd3', kind: 'audioinput', label: 'Mic C' }] });
    await devices.refreshMicSelect(select);

    expect(select.value).toBe('d3');
  });

  it('clears the select before repopulating: two calls in a row do not duplicate the options', async () => {
    installMediaDevices({ devices: [{ deviceId: 'd1', kind: 'audioinput', label: 'Mic A' }] });
    const select = document.createElement('select');

    await devices.refreshMicSelect(select);
    await devices.refreshMicSelect(select);

    expect(select.options.length).toBe(1);
  });

  it('actually clears the previous markup (not just the <option>s): no leftover nodes after a second call with a different list', async () => {
    installMediaDevices({
      devices: [
        { deviceId: 'd1', kind: 'audioinput', label: 'Mic A' },
        { deviceId: 'd2', kind: 'audioinput', label: 'Mic B' },
      ],
    });
    const select = document.createElement('select');
    await devices.refreshMicSelect(select);

    installMediaDevices({ devices: [{ deviceId: 'd3', kind: 'audioinput', label: 'Mic C' }] });
    await devices.refreshMicSelect(select);

    // select.innerHTML = '' must clear ALL child nodes, not just the <option>s: if it were
    // assigned a non-empty string, the HTML parser would leave a leftover text node that
    // options.length doesn't see (it only counts <option> elements) but childNodes does.
    // Comparing childNodes.length against children.length (== count of <option>s alone)
    // and against the expected mic count exposes that leftover.
    expect(select.childNodes.length).toBe(1);
    expect(select.children.length).toBe(1);
    expect(select.options.length).toBe(1);
    expect(select.options[0].value).toBe('d3');
    expect(select.options[0].textContent).toBe('Mic C');
  });
});

describe('watchDeviceChanges', () => {
  it('registers a devicechange listener and invokes it when it fires', () => {
    const handle = installMediaDevices({})!;
    const cb = vi.fn();

    devices.watchDeviceChanges(cb);

    expect(handle.addEventListener).toHaveBeenCalledTimes(1);
    expect(handle.addEventListener).toHaveBeenCalledWith('devicechange', cb);
    handle.emitDeviceChange();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe removes the listener: afterwards devicechange no longer invokes it', () => {
    const handle = installMediaDevices({})!;
    const cb = vi.fn();
    const unsubscribe = devices.watchDeviceChanges(cb);

    handle.emitDeviceChange();
    expect(cb).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(handle.removeEventListener).toHaveBeenCalledWith('devicechange', cb);

    handle.emitDeviceChange();
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
