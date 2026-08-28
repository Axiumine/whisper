# Setup — prerequisites (one-time)

Do this **before** working on the frontend code. It covers: building `whisper.cpp` with CUDA
support, downloading the model, starting the transcription server, checking the microphone, and
starting the Vite frontend.

Corresponds to sections 1-4 of [`README.md`](../README.md).

---

## 1. System prerequisites

- **OS**: Linux with PipeWire or PulseAudio.
- **Target GPU**: NVIDIA RTX PRO 4000 Blackwell, 24 GB, `sm_120` architecture.
- **CUDA toolkit >= 12.8** — mandatory: Blackwell architectures (`sm_120`) aren't supported by
  earlier CUDA toolkits.
- **NVIDIA driver** compatible with the installed toolkit.
- **cmake** (a recent version, required by whisper.cpp).
- **C++ compiler** (gcc/g++ or clang with C++17 support).
- **git**.
- **Node.js + npm** — only needed for part 8 (frontend).

Check the CUDA toolkit:

```bash
nvcc --version
```

It must report a release `>= 12.8`. If `nvcc` is missing or the version is lower, install or
upgrade the CUDA toolkit before continuing — the build with `-DCMAKE_CUDA_ARCHITECTURES=120` will
either fail or produce a binary that doesn't run on the GPU.

### Installing the CUDA toolkit (Debian 13 / trixie)

**Warning**: Debian 13's distribution package `nvidia-cuda-toolkit` is stuck at **12.4** — it
doesn't support `sm_120` and isn't good enough. You need the NVIDIA repository:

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

The NVIDIA **driver** is independent from the toolkit: if `nvidia-smi` already answers and reports
the GPU, the driver is there and must not be touched.

---

## 2. Building whisper.cpp

`whisper.cpp` is a **separate** project: clone it **outside** this repository's directory (e.g.
next to it), not inside it.

In the examples, the working directory is `/path/to/workdir` — replace it everywhere with your own
path.

```bash
cd /path/to/workdir
git clone https://github.com/ggml-org/whisper.cpp.git
cd /path/to/workdir/whisper.cpp

cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120
cmake --build build -j --config Release
```

The `build/` directory **is not part of the clone**: `cmake` creates it. Before the build,
`./build/bin/whisper-server` doesn't exist and bash answers `No such file or directory`.

When it finishes, the binaries are in `build/bin/` (specifically `whisper-cli` and
`whisper-server`, used further on).

From here on, every command is assumed to run from the root of the `whisper.cpp` clone. The paths
`./build/bin/...` and `./models/...` are relative to **that** directory: running `whisper-server`
from the frontend's folder produces a "file not found".

### CPU-only variant (without CUDA)

Only to check the pipeline end-to-end without installing the toolkit:

```bash
cmake -B build -DCMAKE_BUILD_TYPE=Release      # no -DGGML_CUDA=ON
cmake --build build -j
```

With a CPU build, use a small model (`small` instead of `large-v3-turbo`, section 3): it works, but
latency is well beyond the expected ~2 s. It's not the target configuration.

---

## 3. Downloading the model

```bash
./models/download-ggml-model.sh large-v3-turbo
```

- Download size: **~1.5 GB**.
- Resulting file: `models/ggml-large-v3-turbo.bin`.

---

## 4. Checking CUDA

Transcribe the sample included in the repo and check that the GPU is actually being used:

```bash
./build/bin/whisper-cli -m models/ggml-large-v3-turbo.bin -f samples/jfk.wav -l it
```

Look for this line in the output:

```
ggml_cuda_init: found 1 CUDA devices
```

If this line **doesn't appear** (or a CUDA-related error appears instead), the build is running on
CPU, or the CUDA build didn't succeed — see [Troubleshooting](#troubleshooting).

---

## 5. Starting the server

From the root of the `whisper.cpp` clone, in a **dedicated terminal** (the process stays in the
foreground):

```bash
./build/bin/whisper-server \
  -m models/ggml-large-v3-turbo.bin \
  -l it -t 4 --port 8081
```

- `-m` — path to the model downloaded in step 3.
- `-l it` — language (Italian; change it to match the language you dictate in).
- `-t 4` — number of CPU threads.
- `--port 8081` — **port 8081 is the one the Vite proxy expects** (`vite.config.ts`, see section 11
  of the README). Don't change it without also updating the proxy.

The server stays in the foreground and logs every request. Keep it running for the whole
development/use session of the frontend: **the frontend alone doesn't transcribe anything**.

Quick check from another terminal:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8081/inference   # a response = server alive
ss -ltnp | grep 8081                                                       # port listening
```

---

## 6. Checking the microphone

The input device is selected from the frontend UI, but it's worth first checking that the
microphone you want (e.g. the webcam's) is seen by the audio system:

```bash
# PipeWire
wpctl status

# or, PulseAudio-compat
pactl list sources short
```

Look for the entry matching the microphone in the `Sources` section (PipeWire) or in the list of
sources (PulseAudio). If it doesn't show up, the problem is at the audio-system level, not the
browser.

---

## 7. whisper-server API contract

- **Endpoint**: `POST /inference`, `multipart/form-data`.
- **Fields**:
  - `file` — WAV **16 kHz, mono, PCM 16-bit**.
  - `temperature` — `0.0`.
  - `temperature_inc` — `0.2`.
  - `response_format` — `json`.
  - `language` — `it`.
- **Response**: `{ "text": "..." }`. The text often has leading/trailing spaces, it must be
  **trimmed** by the client.
- **Concurrency**: the server serializes requests with an internal mutex — **at most 1 request at a
  time**. Requests sent in parallel just queue up on the server and increase perceived latency; the
  frontend must respect this constraint client-side (see `transcribe/queue.ts` in the README).

### Example curl test

With the server running (section 5) and from the root of the `whisper.cpp` clone:

```bash
curl -F file=@samples/jfk.wav \
     -F temperature=0.0 \
     -F response_format=json \
     -F language=it \
     http://127.0.0.1:8081/inference
```

Expected response: a JSON object with a `text` field containing the sample's transcription.

---

## 8. Starting the frontend

From the root of this repository (`whisper/`, not `whisper.cpp/`):

```bash
npm install && npm run dev
# or, with yarn:
yarn install && yarn dev
```

Open the URL printed in the console (typically `http://localhost:5173`).

**Important**: `getUserMedia` (microphone access) requires a *secure context* — it works on
`localhost` or over HTTPS, **not** on a network IP over plain HTTP. Always open the app through
`localhost`.

The whisper.cpp server (section 5) must already be running: the frontend talks to it through the
Vite proxy (`/api` → `http://127.0.0.1:8081`).

---

## Troubleshooting

**`ECONNREFUSED 127.0.0.1:8081` in Vite's log**

```
[vite] http proxy error: /inference
Error: connect ECONNREFUSED 127.0.0.1:8081
```

Classic symptom of a **backend that hasn't been started**: Vite is up, but nothing is listening on
8081. It's not a frontend error. Start `whisper-server` (section 5) in a second terminal. If the
binary doesn't exist yet, sections 2 and 3 (build + model) are still missing.

**Server unreachable / "server not running" banner**
Check that `whisper-server` is actually running (section 5) and on port `8081`. Try
`curl http://127.0.0.1:8081/inference` (it will fail without `file`, but a response — even an error
one — confirms the server is answering). Check that no other process is occupying port 8081.

**Microphone permission denied or device not listed**
The browser must have granted microphone permission for the `localhost` origin in use. Check the
site settings in the browser. If the device still doesn't show up after granting permission, check
at the system level with `wpctl status` / `pactl list sources short` (section 6) — if it's not seen
there, the problem isn't in the browser.

**No CUDA device found (`ggml_cuda_init` missing, or CPU-only)**
- Check `nvcc --version` (>= 12.8) and that the NVIDIA driver is installed and up to date.
- Redo the build, making sure `cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=120` didn't
  produce any CUDA-related errors or warnings — if cmake can't find the CUDA toolkit, the build
  proceeds anyway, but in CPU-only mode. Delete the `build/` directory and rerun
  `cmake -B build ...` from scratch if you suspect a stale cache.
- Check that the GPU is visible to the system with `nvidia-smi`.

**High latency**
- The server processes **one request at a time** (section 7): if utterances come in close
  together, the client-side queue (`transcribe/queue.ts`) grows longer.
- Try a smaller model (e.g. `base`, `small`, `medium` instead of `large-v3-turbo`) with
  `./models/download-ggml-model.sh <name>`, pointing `whisper-server -m` at the new file — smaller
  models transcribe faster at the cost of accuracy.
- Vary `-t` (thread count) when starting the server based on the CPU cores available; with CUDA
  active, inference runs mainly on the GPU, but `-t` still affects preprocessing.
- Check with `nvidia-smi` that the GPU is actually under load during transcription (confirms the
  CUDA build is in use and hasn't silently fallen back to CPU).
