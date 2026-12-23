# CLAUDE.md

Working notes for Claude on this repo. Human-facing docs live in `README.md` and `docs/SETUP.md`,
both English. Do not duplicate them here — keep this file to what an agent needs.

## What this is

Browser frontend for local real-time dictation. Vite + TypeScript, vanilla DOM, **no framework,
zero runtime dependencies**. There is no backend in this repo: transcription is done by
`whisper-server`, a binary from the separate whisper.cpp project, reached through the Vite dev
proxy `/api` → `http://127.0.0.1:8081`.

## Commands

```bash
yarn dev               # vite dev server on :5173  (npm run dev also works)
yarn typecheck         # tsc --noEmit, strict
yarn build             # tsc --noEmit && vite build
yarn test              # vitest run — both projects (unit, integration)
yarn test:unit         # vitest run --project unit
yarn test:integration  # vitest run --project integration (jsdom-mocked boundary, not the live server)
yarn coverage          # vitest run --coverage — v8, 100% lines/branches/functions/statements
yarn mutation           # stryker run — 100% break threshold
yarn lock:check        # report any yarn.lock `resolved` host that is not the public registry
yarn lock:public       # rewrite those hosts back to https://registry.yarnpkg.com
```

Run `yarn typecheck` after every edit; run `yarn coverage` and `yarn mutation` before considering a
change to `src/` done. `tests-integration/` (uv/ruff/pytest, separate from the two vitest projects
above) exercises the real `whisper-server` HTTP contract and never skips. Full gate policy, hook
order, and bypass variables: `docs/QUALITY-GATES.md` (README §5).

## Backend

whisper.cpp clone: `/path/to/workdir/whisper.cpp` (outside this repo, not a submodule). The real
path on this machine, and every other machine-specific value, lives in `CLAUDE.local.md` —
git-ignored, read it first if it exists.

```bash
cd /path/to/workdir/whisper.cpp
./build/bin/whisper-server -m models/ggml-large-v3-turbo.bin -l it -t 16 --port 8081
```

Never start it in the background from a tool call without being asked: it is long-running and the
user keeps it in a dedicated terminal.

Check whether it is up before debugging frontend HTTP failures:

```bash
ss -ltnp | grep 8081
```

`[vite] http proxy error ... ECONNREFUSED 127.0.0.1:8081` means the backend is down — not a bug in
`src/`. `build/` is not part of the whisper.cpp clone; if the binary is missing, the build was
never run.

Sample WAV for `tests-integration/`'s `live` tests (real speech, 16 kHz mono):
`/path/to/workdir/whisper.cpp/samples/jfk.wav`. `WHISPER_SAMPLE_WAV` must point at it; the real
path is in `CLAUDE.local.md`. It belongs in the git-ignored root `.env` (`WHISPER_SAMPLE_WAV=…`,
documented in `.env.example`), which a manual run reads with `uv run --env-file ../.env` — a
shell-profile `export` alone does *not* reach a tool call, because that shell is non-interactive and
skips `~/.bashrc`. `conftest.py` fails, never skips, when the file is missing. The hooks do not run
this suite: CI does.

Environment facts already verified: Debian 13 (trixie), NVIDIA RTX PRO 4000 Blackwell (`sm_120`,
driver 590.x), `cmake`/`g++`/`node`/`yarn` present. Debian's `nvidia-cuda-toolkit` is 12.4 and
cannot build for `sm_120`; the NVIDIA `debian13` repo is required.

## Invariants — do not break

- **16 kHz mono everywhere.** It is Whisper's native rate (`WHISPER_SAMPLE_RATE`, plus `N_FFT`/
  `HOP_LENGTH` defined in samples). Any other rate is pointless: whisper.cpp resamples down anyway.
- **Concurrency 1 toward the server.** `whisper-server` serializes with a mutex. `transcribe/queue.ts`
  must never have more than one request in flight; `interim` jobs are droppable, `final` jobs are not.
- **Zero runtime dependencies.** Never add anything to `dependencies` in `package.json` — this
  does not change.
- **devDependencies are a closed set:** `vite`, `typescript`, `vitest`, `@vitest/coverage-v8`,
  `jsdom`, `@stryker-mutator/core`, `@stryker-mutator/vitest-runner`, `@types/node`. Adding to it
  needs a reason written down, not just a `yarn add -D`.
- **No framework, no CSS library.** Vanilla DOM and hand-written CSS only.
- **Port 8081** is duplicated in `vite.config.ts` and in the server command line — change both or
  neither.
- **Capture never dies on error.** A failed transcription drops that utterance and logs; it must
  not stop the microphone.
- **Silence sends nothing.** No HTTP request while the VAD is not in `SPEAKING`.
- `getUserMedia` needs a secure context: test on `http://localhost:5173`, never a LAN IP.
- **Coverage and mutation are 100% and never lowered.** A red gate is fixed with a test, a deleted
  dead branch, or (only for a provably equivalent mutant) a documented Stryker disable comment —
  never by editing a threshold. Policy and the equivalent-mutant rule: `docs/QUALITY-GATES.md`.
- **The live-backend suite never skips.** `tests-integration/` needs a real `whisper-server` (`:8081`,
  or `WHISPER_SERVER_URL`); if it's not listening, the suite fails rather than passing silently.
- **`yarn.lock` is the only lockfile.** `package-lock.json` was deleted — install with `yarn`, not
  `npm`, and don't let one reappear.
- **`yarn.lock` resolves against the public registry, always.** This machine installs through a
  Verdaccio mirror on the LAN (`registry "http://<your-mirror-host>:4873/"` in the repo-root
  `.yarnrc`, git-ignored along with `.yarnrc.yml`/`.npmrc`; the real host is in
  `CLAUDE.local.md`). That is fine and stays — but yarn 1 writes the host it actually resolved
  against into every `resolved` line, so any install that re-resolves leaves the mirror's host in
  the lockfile and the lockfile then installs on that LAN only. Run `yarn lock:public` before
  staging `yarn.lock`; `pre-commit` check 3 blocks the commit otherwise. Never "fix" it by
  widening the hook's allowlist.

## Conventions

- Everything in the repo — code comments, UI strings, docs — is **English**.
- No machine-specific absolute path, LAN hostname or local port belongs in any tracked file —
  this one included. Tracked files use `/path/to/workdir`, `/path/to/this/repo` and
  `<your-mirror-host>`. Real values live in `CLAUDE.local.md`, which is git-ignored: the repo is
  public, so anything committed here is published.
- README sections are numbered and cross-referenced by number. Adding a section means renumbering
  and fixing the references (`docs/SETUP.md` points at README section numbers too).

## Map

| path | role |
|---|---|
| `src/audio/capture.ts` | getUserMedia + AudioContext@16k + worklet wiring |
| `src/audio/pcm-capture.worklet.ts` | AudioWorkletProcessor, copies and posts PCM chunks |
| `src/audio/segmenter.ts` | RMS VAD, pre-roll, interim/final utterance events |
| `src/audio/wav.ts` | `encodeWav16` — 44-byte RIFF header, mono 16-bit |
| `src/transcribe/client.ts` | multipart POST to `/api/inference` |
| `src/transcribe/queue.ts` | concurrency-1 queue, replaceable interims |
| `src/ui/devices.ts` | mic enumeration + `<select>` |
| `src/ui/transcript.ts` | committed + interim text state, honours manual edits |
| `src/main.ts` | wiring, status, VU meter, server-down banner |
| `vite.config.ts` | `/api` proxy, `worker: { format: 'es' }` |
| `vitest.config.ts` | two projects (unit, integration), both jsdom, v8 coverage at 100% |
| `tests/unit/` | one module isolated per test, dependencies faked |
| `tests/integration/` | several real modules wired together, only the outer boundary faked |
| `tests/setup/`, `tests/stubs/` | shared fixtures/fakes for both projects — owned by the test agents, do not edit |
| `tests-integration/` | uv/ruff/pytest suite against the real `whisper-server` HTTP contract, not vitest |
| `stryker.config.json` | mutation testing config, 100% break threshold |
| `scripts/lockfile-public-registry.mjs` | rewrites `yarn.lock` `resolved` hosts back to the public registry (`yarn lock:public` / `lock:check`) |
| `qodana.yaml`, `qodana.sh` | Qodana static analysis (`jetbrains/qodana-js:2026.2`) |
| `semgrep/` | vendored offline Semgrep ruleset |
| `.semgrepignore` | target list for the Semgrep gate — replaces Semgrep's built-in default so `tests/` is scanned; see `semgrep/README.md` |
| `.githooks/` | commit-msg, pre-commit, pre-push, post-commit — see `docs/QUALITY-GATES.md` |
| `.github/workflows/gates.yml` | the slow gates, chained, on every pull request into `main` |
| `.github/workflows/qodana.yml` | Qodana, on a `v*` tag only |
| `scripts/mutation-verdict.mjs` | reads Stryker's JSON report; the verdict of the CI mutation gate |
| `.gitnexusrc` | GitNexus analyze defaults — `noStats` keeps volatile counts out of `AGENTS.md`/`CLAUDE.md` |

`.githooks/` is wired in by `yarn install` (the `prepare` script runs `git config core.hooksPath
.githooks`); the same command re-enables the hooks by hand if they were ever pointed elsewhere.
Both hooks are deliberately light: `pre-commit` runs the secret/lockfile guards and `tsc`,
`pre-push` runs `tsc` and ruff. Trivy, Semgrep, coverage, the live-backend tests and mutation run in
CI on every pull request (`.github/workflows/gates.yml`); Qodana runs on a `v*` tag only
(`qodana.yml`). Do not move any of them back into a hook. Details in `docs/QUALITY-GATES.md`.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **whisper**. Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/whisper/context` | Codebase overview, check index freshness |
| `gitnexus://repo/whisper/clusters` | All functional areas |
| `gitnexus://repo/whisper/processes` | All execution flows |
| `gitnexus://repo/whisper/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
