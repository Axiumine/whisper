import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TranscribeHttpError, serverAlive, transcribe } from '../../src/transcribe/client';

/** Signature of `fetch` as client.ts uses it: string url, optional init. */
type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Fake WAV blob: arbitrary content, only used to check it passes through the FormData intact. */
function wavBlob(): Blob {
  return new Blob(['fake-wav-content'], { type: 'audio/wav' });
}

/** Minimal fetch response: client.ts only reads ok/status/text()/json(). */
function fakeResponse(init: {
  ok?: boolean;
  status?: number;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    text: init.text ?? (async () => ''),
    json: init.json ?? (async () => undefined),
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn<FetchFn>>;

beforeEach(() => {
  fetchMock = vi.fn<FetchFn>(async () => fakeResponse({}));
  vi.stubGlobal('fetch', fetchMock);
});

describe('transcribe — HTTP request', () => {
  it('POSTs to /api/inference with a FormData containing exactly the 5 expected fields, in order', async () => {
    const wav = wavBlob();
    await transcribe(wav);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/inference');
    expect(init?.method).toBe('POST');

    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect([...form.keys()]).toEqual([
      'file',
      'temperature',
      'temperature_inc',
      'response_format',
      'language',
    ]);

    const file = form.get('file') as File;
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe('audio.wav');
    expect(file.type).toBe('audio/wav');
    expect(file.size).toBe(wav.size);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(await wav.arrayBuffer()));

    expect(form.get('temperature')).toBe('0.0');
    expect(form.get('temperature_inc')).toBe('0.2');
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBe('it');
  });

  it('sets no headers by hand: the browser must generate the multipart boundary itself', async () => {
    await transcribe(wavBlob());
    const [, init] = fetchMock.mock.calls[0]!;

    expect(init).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(init!, 'headers')).toBe(false);
    // No extra fields beyond these three: if 'headers' showed up, it would appear here.
    expect(Object.keys(init!).sort()).toEqual(['body', 'method', 'signal']);
  });
});

describe('transcribe — signal', () => {
  it('with no caller signal, fetch receives only the 60000ms timeout signal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const anySpy = vi.spyOn(AbortSignal, 'any');

    await transcribe(wavBlob());

    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(60000);
    expect(anySpy).not.toHaveBeenCalled();

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });

  it('with a caller signal, fetch receives the combined AbortSignal.any([signal, timeoutSignal])', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const anySpy = vi.spyOn(AbortSignal, 'any');
    const controller = new AbortController();

    await transcribe(wavBlob(), controller.signal);

    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(60000);
    const timeoutSignal = timeoutSpy.mock.results[0]?.value as AbortSignal;

    expect(anySpy).toHaveBeenCalledTimes(1);
    expect(anySpy).toHaveBeenCalledWith([controller.signal, timeoutSignal]);

    const combinedSignal = anySpy.mock.results[0]?.value as AbortSignal;
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.signal).toBe(combinedSignal);
  });

  it('aborting the caller signal aborts the combined signal fetch received', async () => {
    const controller = new AbortController();
    await transcribe(wavBlob(), controller.signal);

    const [, init] = fetchMock.mock.calls[0]!;
    const signalSeenByFetch = init?.signal as AbortSignal;
    expect(signalSeenByFetch.aborted).toBe(false);

    controller.abort();
    expect(signalSeenByFetch.aborted).toBe(true);
  });
});

describe('transcribe — HTTP errors', () => {
  it('!res.ok throws TranscribeHttpError with the exact status, body, and message', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse({ ok: false, status: 500, text: async () => 'server blew up' }),
    );

    const promise = transcribe(wavBlob());
    await expect(promise).rejects.toBeInstanceOf(TranscribeHttpError);
    await expect(promise).rejects.toMatchObject({
      name: 'TranscribeHttpError',
      status: 500,
      body: 'server blew up',
      message: 'whisper-server responded 500',
    });
  });

  it('if res.text() rejects, the error still propagates with an empty body', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse({
        ok: false,
        status: 503,
        text: async () => {
          throw new Error('stream closed');
        },
      }),
    );

    const promise = transcribe(wavBlob());
    await expect(promise).rejects.toBeInstanceOf(TranscribeHttpError);
    await expect(promise).rejects.toMatchObject({
      status: 503,
      body: '',
      message: 'whisper-server responded 503',
    });
  });

  it('if res.json() rejects (ok response) the resulting text is empty, without throwing anything', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse({
        ok: true,
        json: async () => {
          throw new SyntaxError('invalid json');
        },
      }),
    );

    await expect(transcribe(wavBlob())).resolves.toEqual({ text: '' });
  });
});

describe('transcribe — extractText', () => {
  it.each<[string, unknown, string]>([
    ['string present -> returned as is', { text: 'x' }, 'x'],
    ['no text field -> empty string', {}, ''],
    ['text present but not a string -> empty string', { text: 42 }, ''],
    ['null payload -> empty string', null, ''],
    ['undefined payload -> empty string', undefined, ''],
    ['number payload -> empty string', 7, ''],
    ['array payload -> empty string', ['x'], ''],
  ])('%s', async (_label, payload, expected) => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ json: async () => payload }));
    await expect(transcribe(wavBlob())).resolves.toEqual({ text: expected });
  });
});

describe('transcribe — EDGE_MARKERS filtering', () => {
  it.each<[string, string, string]>([
    ['a single square-bracket marker is the whole string -> empty', '[BLANK_AUDIO]', ''],
    ['square-bracket marker at the start, with surrounding spaces', '  [Music] hello ', 'hello'],
    ['round-bracket marker at the start', '(noise) hello', 'hello'],
    ['square-bracket marker at the end', 'hello [BLANK_AUDIO]', 'hello'],
    [
      'real speech between two markers survives (the README case)',
      '[BLANK_AUDIO] hello everyone [BLANK_AUDIO]',
      'hello everyone',
    ],
    ['a marker in the middle of the sentence is NOT touched', 'hello [x] everyone', 'hello [x] everyone'],
    ['several markers stacked at the start: all removed', '[A][B][C] hello', 'hello'],
    ['several markers stacked at the end: all removed', 'hello [A][B][C]', 'hello'],
    ['only spaces, no marker -> empty', '   ', ''],
    ['only markers separated by spaces -> empty', '[BLANK_AUDIO]   [Music]', ''],
  ])('%s', async (_label, raw, expected) => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ json: async () => ({ text: raw }) }));
    await expect(transcribe(wavBlob())).resolves.toEqual({ text: expected });
  });
});

describe('serverAlive', () => {
  it('resolves true for any HTTP status, including a 500', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse({ ok: false, status: 500 }));
    await expect(serverAlive()).resolves.toBe(true);
  });

  it('resolves false if fetch rejects, without propagating the error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    await expect(serverAlive()).resolves.toBe(false);
  });

  it('does a GET on /api/', async () => {
    await serverAlive();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/');
    expect(init?.method).toBe('GET');
  });

  it('with no caller signal passes only the 3000ms timeout signal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const anySpy = vi.spyOn(AbortSignal, 'any');

    await serverAlive();

    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    expect(anySpy).not.toHaveBeenCalled();

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });

  it('with a caller signal combines both signals with AbortSignal.any', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const anySpy = vi.spyOn(AbortSignal, 'any');
    const controller = new AbortController();

    await serverAlive(controller.signal);

    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    const timeoutSignal = timeoutSpy.mock.results[0]?.value as AbortSignal;

    expect(anySpy).toHaveBeenCalledTimes(1);
    expect(anySpy).toHaveBeenCalledWith([controller.signal, timeoutSignal]);

    const combinedSignal = anySpy.mock.results[0]?.value as AbortSignal;
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.signal).toBe(combinedSignal);
  });
});
