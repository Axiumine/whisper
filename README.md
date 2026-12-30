# Live Speech-to-Text — local whisper.cpp + TypeScript frontend

Real-time dictation: you speak into the webcam microphone, the text shows up in a `<textarea>`.
Everything runs **locally** — no cloud API, no account, no Python.

Target: Linux (PipeWire/PulseAudio), NVIDIA RTX PRO 4000 Blackwell GPU (24 GB, `sm_120`).

---

## 1. Setup — CUDA toolkit

Mandatory for the Blackwell GPU (`sm_120`): a **CUDA toolkit >= 12.8** is required.

```bash
nvcc --version
```

If the command is missing or reports an older version, install from the NVIDIA repository.
The Debian package `nvidia-cuda-toolkit` is stuck at **12.4** and does not support `sm_120`: do
not use it.

```bash
wget https://developer.download.nvidia.com/compute/cuda/repos/debian13/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i cuda-keyring_1.1-1_all.deb
sudo apt update && sudo apt install -y cuda-toolkit
```

Several GB of download. On other distributions, replace `debian13` with the matching directory in
<https://developer.download.nvidia.com/compute/cuda/repos/>.

Open a **new** terminal and verify:

```bash
nvcc --version     # release >= 12.8
nvidia-smi         # must list the GPU and the driver version
```

On Debian 13 the package registers `nvcc` in the `PATH` on its own: if the command answers, skip
straight to the next section.

**Only if `nvcc: command not found`** — on some distributions the binary stays in
`/usr/local/cuda/bin`, outside the `PATH`. Add it **permanently**: an `export` run in the current
shell only applies to that terminal and is lost when it closes.

```bash
echo 'export PATH=/usr/local/cuda/bin:$PATH' >> "$HOME/.bashrc"
echo 'export LD_LIBRARY_PATH=/usr/local/cuda/lib64:$LD_LIBRARY_PATH' >> "$HOME/.bashrc"
source "$HOME/.bashrc"
nvcc --version
```

The NVIDIA driver is independent from the toolkit: if `nvidia-smi` already answers, the driver is
there and must not be touched.

---

## 2. Building whisper.cpp

`whisper.cpp` is a separate project: clone it **outside** this repository's directory.
The examples use `/path/to/workdir` as the working directory — replace it everywhere with your
own path.

```bash
cd /path/to/workdir
git clone https://github.com/ggml-org/whisper.cpp.git
cd /path/to/workdir/whisper.cpp

cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120
cmake --build build -j --config Release
```

The `build/` directory **is not part of the clone**: `cmake` creates it. Until the build has run,
`./build/bin/whisper-server` does not exist and bash answers `No such file or directory`.

When the build finishes, the binary must be there:

```bash
ls -l /path/to/workdir/whisper.cpp/build/bin/whisper-server
```

If it is missing, the build failed: re-read the `cmake --build` output.

Every command in sections 3 and 4 runs from `/path/to/workdir/whisper.cpp`: the paths
`./build/bin/...` and `./models/...` are relative to **that** directory, not to this repository.

### CPU-only variant (without CUDA)

Only to check the pipeline without installing the toolkit:

```bash
cmake -B build -DCMAKE_BUILD_TYPE=Release      # no -DGGML_CUDA=ON
cmake --build build -j
```

With a CPU build, use a small model (`small` instead of `large-v3-turbo`): it works, but latency
lands well beyond the ~2 s of acceptance criterion 2. It is not the target configuration.

---

## 3. Downloading the model

From `/path/to/workdir/whisper.cpp`:

```bash
./models/download-ggml-model.sh large-v3-turbo
```

A ~1.5 GB download producing `models/ggml-large-v3-turbo.bin`. In the clone, `models/` only holds
conversion/download scripts: the `.bin` file appears **only** after this command.

Model and CUDA check in one shot:

```bash
./build/bin/whisper-cli -m models/ggml-large-v3-turbo.bin -f samples/jfk.wav -l it
```

The output must contain `ggml_cuda_init: found 1 CUDA devices`. If it does not, the binary is
running on CPU — see [`docs/SETUP.md`](docs/SETUP.md), section "Common issues".

---

## 4. Running

Two processes in **two separate terminals**. No script starts both.

**Terminal 1 — backend** (stays in the foreground and logs every request, keep it open for the
whole session):

```bash
cd /path/to/workdir/whisper.cpp
./build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 16 --port 8081
```

- `-m` — the model downloaded in section 3
- `-l it` — dictation language (Italian in this example; change it to whichever language you're
  speaking into the mic). This is independent of the UI language, which is always English.
- `-t 16` — CPU threads (they affect preprocessing even with CUDA enabled)
- `--port 8081` — **the port the Vite proxy expects** (`vite.config.ts`, section 11): changing it
  means updating the proxy too

**Terminal 2 — frontend**, from this repository's root:

```bash
cd /path/to/this/repo
yarn install && yarn dev        # or: npm install && npm run dev
```

Open **`http://localhost:5173`**, not the network IP: `getUserMedia` requires a *secure context*
(`localhost` or HTTPS).

If the backend is not running the frontend still starts, but every transcription fails with:

```
[vite] http proxy error: /inference
Error: connect ECONNREFUSED 127.0.0.1:8081
```

That is not a frontend error: it means `whisper-server` is not listening on 8081.

The microphone is picked from the UI; to check the system sees it:
`wpctl status` (PipeWire) or `pactl list sources short`.

### whisper-server API contract

- `POST /inference`, `multipart/form-data`
- fields: `file` (WAV **16 kHz, mono, PCM 16-bit**), `temperature=0.0`, `temperature_inc=0.2`, `response_format=json`, `language=it`
- response: `{ "text": "..." }` — the text often carries leading/trailing spaces, trim it
- **the server serializes requests with a mutex**: send at most 1 request at a time, never in parallel

---

## 5. Testing & quality gates

The git hooks run only the fast checks: secret and lockfile guards, the TypeScript typecheck and
ruff. Everything slow runs in CI. On every pull request into `main`
([`.github/workflows/gates.yml`](.github/workflows/gates.yml)): Trivy, Semgrep, 100% coverage, a
suite that talks to a real `whisper-server` and Stryker mutation testing, one after the other. On a
release tag `v*` ([`.github/workflows/qodana.yml`](.github/workflows/qodana.yml)): Qodana. Full policy (why 100% and not less, what a bypass is actually
for, what counts as an equivalent mutant) lives in
[`docs/QUALITY-GATES.md`](docs/QUALITY-GATES.md); this section is the short version.

```bash
yarn test              # vitest run — both projects
yarn test:unit         # vitest run --project unit
yarn test:integration  # vitest run --project integration
yarn coverage           # vitest run --coverage
yarn mutation            # stryker run
yarn typecheck           # tsc --noEmit, strict
```

- `unit` (`tests/unit/**`) isolates one module at a time, its dependencies faked.
- `integration` (`tests/integration/**`) wires several real modules together (segmenter + queue +
  client + DOM) and fakes only the outer boundary — `fetch`, `getUserMedia`, `AudioContext`.
- Coverage (v8) and Stryker's mutation score both gate at **100%**, on every metric, and neither
  number may be lowered — see `docs/QUALITY-GATES.md` for what that means in practice and what a
  legitimate exception looks like.

`tests-integration/` is a separate, third suite (Python: `uv` + `ruff` + `pytest`, not vitest) that
exercises the real `whisper-server` HTTP contract over the network instead of a fake:

```bash
cd tests-integration
uv sync
uv run ruff check .
uv run ruff format --check .
uv run --env-file ../.env pytest --cov
```

It needs two things and fails on either, because it **never skips** — a live-server test that
quietly no-ops would pass on every machine that forgot to set it up:

1. `whisper-server` listening on `:8081` (start command in [`CLAUDE.md`](CLAUDE.md)).
2. `WHISPER_SAMPLE_WAV` pointing at a 16 kHz mono WAV of real speech, which the `live` tests POST
   to the server to assert real text comes back — see [Configuring the live-test sample
   WAV](#configuring-the-live-test-sample-wav) just below.

CI provides both from the official whisper.cpp container image (CPU build, `ggml-base.en` model,
`samples/jfk.wav`), so no hook needs a running server.

Static analysis runs alongside: Qodana (`./qodana.sh`), Semgrep (a vendored offline ruleset), and
Trivy (dependency advisories).

`yarn install` runs the `prepare` script, which points git at `.githooks/`
(`git config core.hooksPath .githooks`) — hooks are on by default, and running `yarn install`
again re-enables them if they were ever disabled. What each hook and each CI job runs, and the
standing rule that a bypass is for an infrastructure outage and never for a finding:
`docs/QUALITY-GATES.md`.

### Configuring the live-test sample WAV

`samples/jfk.wav` in the whisper.cpp clone is the file to point at: 11 seconds of real speech,
already 16 kHz mono. It ships with whisper.cpp, not with this repo, so its path differs per machine
and is configured rather than committed. It goes in the git-ignored `.env` at the repo root — the
same file `QODANA_TOKEN` lives in, and the one place any machine-specific gate value belongs
(template and per-key documentation: [`.env.example`](.env.example)):

```bash
cp .env.example .env    # first time only
echo 'WHISPER_SAMPLE_WAV=/path/to/workdir/whisper.cpp/samples/jfk.wav' >> .env
```

Use an absolute path: the value is read literally, so a `~` will not expand. Any 16 kHz mono WAV of
real speech works — the assertion is that the transcript comes back non-empty, not that it says
anything in particular — but a file of silence will fail it.

A by-hand `pytest` run gets it from that file via `uv run --env-file ../.env` (shown above);
exporting it in your shell profile works too, and then neither the flag nor the `.env` entry is
needed. CI passes the value as an ordinary environment variable, with no `.env` at all.

### Installing behind a private registry mirror

You can point yarn at a local mirror or cache — the config that does it (`.yarnrc`, `.yarnrc.yml`,
`.npmrc`) is git-ignored, so it stays on your machine. What must **not** follow it into a commit is
`yarn.lock`: yarn 1 writes the host each package actually resolved against into every `resolved`
line, so a lockfile regenerated behind a mirror installs on that network only, and fails everywhere
else with nothing pointing at the lockfile as the cause. `pre-commit` check 3 blocks a staged
lockfile that names any host but `registry.yarnpkg.com` / `registry.npmjs.org`; the fix is a host
swap, not a re-resolve:

```bash
yarn lock:check   # report any non-public host, change nothing
yarn lock:public  # rewrite them back to https://registry.yarnpkg.com
```

The mirror serves the same `/{name}/-/{file}.tgz` path and forwards the upstream shasum, so paths,
`#<sha1>` fragments and `integrity` lines survive the swap untouched and still verify.

---

## 6. Architecture

```
[webcam mic]
    │ getUserMedia({ audio: { deviceId } })
    ▼
[AudioContext @ 16 kHz]  ──► [AudioWorkletNode "pcm-capture"]
    │                             │ postMessage(Float32Array, 128 frames)
    ▼                             ▼
                          [Segmenter (RMS-based VAD)]
                                  │ utterance closed → Float32Array
                                  ▼
                          [encodeWav16 → Blob]
                                  │ POST multipart /api/inference
                                  ▼
                      [Vite dev proxy → 127.0.0.1:8081]
                                  ▼
                      [whisper-server (C++ binary, CUDA)]
                                  │ { "text": "..." }
                                  ▼
                          [textarea: committed + interim]
```

No backend to write. The "server" is whisper.cpp's `whisper-server` binary.
The Vite proxy only exists to avoid CORS issues in dev.

### Why 16 kHz and not 24 or 48

Not a convenience choice: 16 kHz is the **native sample rate of the Whisper model**. Everything
above it is thrown away.

The constants are hardwired in whisper.cpp (`include/whisper.h`):

```c
#define WHISPER_SAMPLE_RATE 16000
#define WHISPER_N_FFT       400   // 25 ms window @ 16 kHz
#define WHISPER_HOP_LENGTH  160   // 10 ms hop    @ 16 kHz
#define WHISPER_CHUNK_SIZE  30    // 30 s = 480000 samples per chunk
```

Window and hop are defined **in samples**, not in milliseconds: at a rate other than 16000 the mel
frame timing shifts and the acoustic features no longer match the ones seen during training.

Sending a 24 or 48 kHz WAV adds nothing: whisper.cpp resamples it down to 16 kHz before inference
anyway (`examples/common-whisper.cpp`, the miniaudio decoder is initialized with
`ma_decoder_config_init(ma_format_f32, ..., WHISPER_SAMPLE_RATE)`).

Acoustically: 16 kHz means Nyquist at 8 kHz, i.e. *wideband speech*. Formants, plosives and
sibilants all sit below 8 kHz — above that there is "air" and timbre, information the model never
saw in training. The meaningful comparison is 8 kHz telephony (Nyquist 4 kHz), which does lose
real intelligibility.

Concrete cost of raising the rate, for nothing in return:

- 24 kHz = **+50% samples** → 50% bigger WAV per utterance, more work in `encodeWav16`, slower
  upload, higher latency
- the server resamples it down regardless: wasted CPU on both sides
- `new AudioContext({ sampleRate: 16000 })` does the resampling once in the browser's native audio
  thread, which is the best place for it (better than in JS or on the GPU box)

The only way to exploit a higher rate would be retraining the model. Out of scope.

---

## 7. Stack

- Vite + TypeScript, **vanilla DOM, no framework**
- `strict: true`, ES2022 target
- zero runtime dependencies; devDependencies are a closed set — `vite`, `typescript`, plus the
  testing/quality-gate toolchain (section 5, `docs/QUALITY-GATES.md`)
- no Python, no C++ in the app itself — `tests-integration/` (section 5) is a separate Python
  suite that only exercises the whisper-server HTTP contract, it ships no product code

## 8. File layout

```
.
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts              # proxy /api → http://127.0.0.1:8081
├── docs/SETUP.md               # sections 1-4 of this README, in detail
├── scripts/
│   └── lockfile-public-registry.mjs   # yarn lock:public — see section 5
└── src/
    ├── main.ts                 # UI ↔ pipeline wiring
    ├── audio/
    │   ├── pcm-capture.worklet.ts   # AudioWorkletProcessor
    │   ├── capture.ts               # getUserMedia + AudioContext + worklet
    │   ├── segmenter.ts             # VAD + utterance buffering
    │   └── wav.ts                   # encodeWav16(Float32Array, rate) → Blob
    ├── transcribe/
    │   ├── client.ts           # POST /api/inference
    │   └── queue.ts            # concurrency-1 queue
    ├── ui/
    │   ├── devices.ts          # enumeration + microphone <select>
    │   └── transcript.ts       # text state: committed + interim
    └── types.ts
```

---

## 9. Module specs

### `audio/capture.ts`

```ts
export interface CaptureOptions {
  deviceId?: string;
  onFrames: (pcm: Float32Array) => void;   // mono, 16 kHz
  onLevel?: (rms: number) => void;         // for the VU meter, ~20 Hz
}

export interface Capture {
  stop(): Promise<void>;
  readonly sampleRate: number;
}

export async function startCapture(opts: CaptureOptions): Promise<Capture>;
```

- `new AudioContext({ sampleRate: 16000 })` — the browser resamples the source. **Check at runtime** that `ctx.sampleRate === 16000`; if the browser ignores it, apply a linear resampler in `segmenter.ts` and log a warning.
- constraints: `{ audio: { deviceId: deviceId ? { exact: deviceId } : undefined, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }`
- load the worklet with `new URL('./pcm-capture.worklet.ts', import.meta.url)` (Vite compiles it on its own)
- `stop()` must: disconnect the nodes, call `ctx.close()`, and stop **every** track of the stream

### `audio/pcm-capture.worklet.ts`

Minimal `AudioWorkletProcessor`: takes `inputs[0][0]`, makes a **copy** of it (`slice()`, the buffer gets reused), sends it with `port.postMessage`. Always returns `true`.
Accumulate ~1024 samples internally before posting, to cut message traffic.

### `audio/segmenter.ts`

The real-time core. Receives 16 kHz frames and produces complete utterances.

```ts
export interface SegmenterConfig {
  sampleRate: number;          // 16000
  silenceRmsThreshold: number; // 0.01 (needs calibration)
  silenceHangoverMs: number;   // 700  — silence that closes the utterance
  minUtteranceMs: number;      // 400  — below this, discard
  maxUtteranceMs: number;      // 10000 — forced flush
  preRollMs: number;           // 300  — audio kept before the onset
  interimIntervalMs: number;   // 1500 — cadence of partial transcriptions
}

export type SegmentEvent =
  | { kind: 'interim'; pcm: Float32Array }   // current buffer, utterance in progress
  | { kind: 'final';   pcm: Float32Array };  // utterance closed
```

Behaviour:
1. Pre-roll ring buffer always running, so the attack of the first syllable is never lost.
2. RMS above threshold → `SPEAKING` state, everything is queued (pre-roll included).
3. Every `interimIntervalMs` while in `SPEAKING`: emit `interim` with the buffer accumulated so far.
4. RMS below threshold for `silenceHangoverMs` → emit `final` and clear the buffer.
5. Buffer exceeding `maxUtteranceMs` → emit `final` and restart (continuous speech with no pauses).
6. Utterances shorter than `minUtteranceMs` → discarded (coughs, clicks).
7. During silence **nothing** is sent: the GPU must not grind through background noise.

### `audio/wav.ts`

```ts
export function encodeWav16(pcm: Float32Array, sampleRate: number): Blob;
```

Canonical 44-byte RIFF/WAVE header, `audioFormat=1`, mono, 16 bit.
Conversion with clamping: `Math.max(-1, Math.min(1, s)) * 0x7fff | 0`.

### `transcribe/client.ts`

```ts
export interface TranscribeResult { text: string }

export async function transcribe(
  wav: Blob,
  signal?: AbortSignal
): Promise<TranscribeResult>;
```

`FormData` with the fields from section 4. Trim the text. On non-2xx HTTP, throw an error carrying status and body.

### `transcribe/queue.ts`

Queue with **concurrency 1** (the server serializes anyway).

- `final` jobs have priority and are never dropped.
- `interim` jobs are **replaceable**: if a new one arrives while an older one is still queued, the old one is dropped (`AbortController`). This keeps latency from piling up.
- Expose `pending` and `inFlight` for the UI.

### `ui/transcript.ts`

```ts
export class Transcript {
  appendFinal(text: string): void;   // appends to the committed text
  setInterim(text: string): void;    // replaces the provisional tail
  clear(): void;
  get value(): string;               // committed + interim
}
```

- Join with a single space, no double spaces.
- If the user **edits the textarea by hand**, the edited text becomes the new `committed` (never overwrite what they typed).
- Auto-scroll to the bottom only if the caret was already at the bottom.

### `ui/devices.ts`

`getUserMedia({audio:true})` once to unlock the labels, then `enumerateDevices()` filtered on `audioinput`. Populate the `<select>`. Listen for `devicechange` to refresh the list live.

---

## 10. UI (`index.html` + `main.ts`)

Minimal single-column layout:

- `<select id="mic">` — microphone picker
- dictation toggle button — **`Start`** / **`Stop`**
- status indicator: `idle` · `listening` · `speaking` · `transcribing…`
- VU meter (a single bar, width driven by RMS)
- full-width `<textarea id="out">`, ~15 rows, editable
- interim text must be visually distinct — since part of a `<textarea>` cannot be styled, either use a `<div>` underneath in grey italics holding the interim, or append it to the textarea and replace it on `final`. **Pick the second**, simpler and consistent with the requirement.
- **`Copy`** and **`Clear`** buttons
- badge with the latency of the last request (ms)

No CSS library. Sober styling, dark mode via `prefers-color-scheme`.

## 11. `vite.config.ts`

```ts
server: {
  proxy: { '/api': { target: 'http://127.0.0.1:8081', rewrite: p => p.replace(/^\/api/, '') } }
}
```

## 12. Error handling

- `getUserMedia` denied → explicit message with instructions (HTTPS or `localhost`)
- `whisper-server` unreachable → "server not running" banner with the command to launch, automatic retry every 5 s
- Failed request → drop the utterance and log it, **capture never stops**
- If `ctx.sampleRate !== 16000` → console warning and fallback resampling

## 13. Acceptance criteria

1. `npm run dev` starts with no TypeScript errors (`strict`).
2. Selecting the webcam mic and pressing Start, speaking the language the server is configured for (Italian in the example command above) makes the text appear in the textarea within ~2 s of the end of the sentence.
3. During silence no HTTP request is fired (verifiable in the Network tab).
4. Speaking continuously for 30 s updates the text in blocks, with no losses at segment boundaries.
5. Pressing Stop actually turns the mic off (webcam LED off) and the text stays.
6. Editing the textarea by hand and resuming dictation does not lose the edit.
7. No runtime dependencies in `package.json`.

## 14. Out of scope

- Authentication, persistence, multi-user
- Diarization (who is speaking)
- Automatic punctuation beyond what the model already produces
- Production build / deploy
