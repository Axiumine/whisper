# whisper-contract-tests

Python contract tests against `whisper-server` (the whisper.cpp binary that
serves `/inference` — see the root `CLAUDE.md`). They verify the layer a
TypeScript frontend test in jsdom can't structurally reach: the real HTTP
response of a real process, over the real network.

This isn't a backend for this repo — the repo stays "zero runtime
dependencies" at the frontend level (`package.json`). This is a separate test
suite, in Python, managed with [uv](https://docs.astral.sh/uv/), that lives
under `tests-integration/` specifically so it doesn't touch the Vite/
TypeScript toolchain.

## What it covers

- `src/whisper_contract/wav.py` — Python port of `src/audio/wav.ts::encodeWav16`:
  same 44-byte RIFF/WAVE header, same clamping, same truncation toward zero.
  This is the oracle used to prove the two encoders produce exactly the same
  bytes.
- `src/whisper_contract/client.py` — Python port of `src/transcribe/client.ts`:
  same multipart fields (`file`/`audio.wav`, `temperature=0.0`,
  `temperature_inc=0.2`, `response_format=json`, `language=it`), same
  liveness probe, same filtering of non-speech markers at the edges
  (`[BLANK_AUDIO]`, `(rumore)`, …).
- `tests/test_wav.py` — unit tests, no server: a header built by hand with
  `struct.pack` (independent of the encoder, for a real cross-check) plus a
  committed WAV fixture (`tests/fixtures/golden-440hz-16k.wav`) that pins the
  output byte-for-byte against a future regression.
- `tests/test_server_contract.py` — two families:
  - Unmarked tests: hit a small local HTTP server that the file itself
    starts (standard-library `http.server`) to verify how the client
    interprets responses that a real whisper-server won't let you provoke on
    demand (malformed JSON, a 500, a closed port). Always run, no real
    binary needed.
  - `@pytest.mark.live` tests: hit the real `whisper-server` and verify its
    real contract — inference on real speech, silence, mutex (two requests
    in parallel, both succeeding), an invalid body rejected without hanging.

## Starting whisper-server

Replace `/path/to/workdir` with wherever you cloned whisper.cpp:

```bash
cd /path/to/workdir/whisper.cpp && ./build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 16 --port 8081
```

The `@pytest.mark.live` tests **are never skipped**: if the server doesn't
respond, they fail with this same command printed in the error message (see
`tests/conftest.py`, `_server_reachable` fixture). A skip here would be
indistinguishable from "green because there was nothing to verify" — the
opposite of what this suite must demonstrate.

To run only the tests that don't need the real binary:

```bash
uv run pytest -m "not live"
```

## Environment variables

| variable | default | use |
|---|---|---|
| `WHISPER_SERVER_URL` | `http://127.0.0.1:8081` | server base URL for the `live` tests |
| `WHISPER_SAMPLE_WAV` | `/path/to/workdir/whisper.cpp/samples/jfk.wav` | 16 kHz mono WAV of real speech; not copied into the repo |

Both defaults are placeholders in the sense that matters: the URL default is
right on a normal local setup, the WAV default is a path that exists on no
machine, so `WHISPER_SAMPLE_WAV` is the one that has to be set. `conftest.py`
**fails** rather than skipping when it doesn't resolve — the whole point of
this suite.

Set it once, in the git-ignored `.env` at the **repo root** (not in this
directory) — the same file `QODANA_TOKEN` lives in, documented key by key in
`.env.example`:

```bash
cd ..                   # repo root
cp .env.example .env    # first time only
echo 'WHISPER_SAMPLE_WAV=/path/to/workdir/whisper.cpp/samples/jfk.wav' >> .env
```

Absolute path — the value is read literally and a `~` will not expand. That
one file then serves both callers: `.githooks/pre-push` reads the key out of
it (process environment first, so CI can just export the variable), and a
by-hand run picks it up with `uv run --env-file ../.env`. Exporting it in
your shell profile instead works for the by-hand run and for a push from that
same shell.

## Commands

```bash
cd tests-integration
uv sync
uv run ruff check .
uv run ruff format --check .          # ruff.toml lives at the repo root, shared
uv run --env-file ../.env pytest --cov --cov-report=term-missing
```

Coverage: `[tool.coverage.report]` in `pyproject.toml` blocks below 100% on
lines and branches, measured only on `whisper_contract` (the tests
themselves are outside the scope). With the real server off, `pytest -m "not
live"` alone already covers the whole package: both `wav.py` and the
`client.py` code paths that don't depend on real inference (response
parsing, HTTP errors, connection refused) are exercised by the local HTTP
server that `test_server_contract.py` starts on its own.

## Fixture

`tests/fixtures/golden-440hz-16k.wav` is a 0.1 s, 440 Hz tone, generated once
with `encode_wav16` itself (the formula is repeated in
`test_wav.py::_tone_pcm`, deterministic, no random numbers) and committed as
a regression pin: if a future change to the encoder produces different bytes
for the same input, the test fails on the binary comparison. The actual
proof of correctness — that the header matches `wav.ts`'s spec, not just
itself — lives instead in
`test_wav.py::test_header_matches_hand_written_struct`, against a header
built from scratch with `struct.pack`.
