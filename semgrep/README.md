# Semgrep — vendored ruleset

SAST gate for `pre-push` (`docs/QUALITY-GATES.md`, gate 1/6). Every rule in `custom.yml` is
hand-written for this repo, encoding invariants from `CLAUDE.md` that no general-purpose linter or
Qodana profile knows about (16 kHz mono, concurrency 1 toward `whisper-server`, zero runtime
dependencies, and the rest — see the comment above each rule).

## Offline policy

This scan never talks to a registry. `--config /src/semgrep` points only at the rules vendored in
this directory — there is no `p/...` or `r/...` registry pack reference anywhere in `custom.yml`,
and the container runs with `--network none`, so a pack reference would fail closed rather than
silently pull rules from the network. If a rule is needed, it is written here, by hand, about this
codebase — never added as a registry dependency.

## Run it

This is exactly the command the gate runs (`.githooks/pre-push`), pinned to the image tag that
hook greps out of this file:

```bash
docker run --rm --network none -v "$PWD":/src:ro semgrep/semgrep:1.172.0 \
  semgrep --config /src/semgrep --error --metrics=off --disable-version-check --quiet /src
```

`--network none` proves the offline claim above rather than just asserting it. `--error` makes any
finding a non-zero exit, which is what actually blocks the push; `--quiet` is what the hook passes,
so a clean run prints nothing and a failing one prints only findings.

For the human-readable form — full per-finding detail, no exit-code-only silence — drop `--quiet`:

```bash
docker run --rm --network none -v "$PWD":/src:ro semgrep/semgrep:1.172.0 \
  semgrep --config /src/semgrep --metrics=off --disable-version-check /src
```

Pull the image once if it is not present locally (`docker image inspect semgrep/semgrep:1.172.0`);
the hook blocks rather than pulling on demand, so this is a one-time step per version bump, not a
per-push cost.

## Rules

| id | catches |
|---|---|
| `whisper-hardcoded-sample-rate` | a numeric sample-rate literal (integer, decimal, negative or exponent form) other than `16000` in `new AudioContext({sampleRate: ...})` or `encodeWav16(...)` |
| `whisper-concurrent-transcribe-promise-all` | `transcribe()` fanned out through `Promise.all`/`Promise.allSettled` instead of `TranscribeQueue` |
| `whisper-inference-fetch-outside-client` | a `fetch('/api/inference', ...)` outside `src/transcribe/client.ts`, bypassing the concurrency-1 queue |
| `whisper-manual-content-type-multipart` | a hand-set `Content-Type` header on a `fetch` that also carries a `body` (breaks the multipart boundary) |
| `whisper-runtime-dependency-import` | an `import`/`require` of a bare package specifier in `src/**` (the zero-runtime-dependency invariant) |
| `whisper-capture-fatal-exit` | `process.exit(...)` / `location.reload(...)` in `src/**` (capture must survive an error, never die on it) |
| `whisper-dom-innerhtml-unsafe` | `.innerHTML = ...` assigned anything other than the empty-string literal |
| `whisper-dom-dangerous-eval` | `eval(...)`, `new Function(...)`, `document.write(...)` |
| `whisper-port-8081-duplication` | the literal `8081` outside the three places CLAUDE.md says it is deliberately duplicated (`vite.config.ts`, `SERVER_START_COMMAND` in `src/main.ts`, the header comment of `src/transcribe/client.ts`). `tests/` **is** scanned — see "Closed gap" below — and its two hand-copied `SERVER_START_COMMAND` replicas carry an inline `nosemgrep` with the reason |
| `whisper-segmenter-wall-clock` | `Date.now()` / `new Date(...)` / `performance.now()` inside `src/audio/segmenter.ts` (the VAD must use the sample clock) |

## Closed gap: how `tests/` came to be scanned

**Status: fixed.** The project root now carries a `.semgrepignore`; `tests/` is a scanned target
like any other. This section stays because the *reason* that file exists is not guessable from its
contents, and deleting it would invite someone to delete the file too.

With no `.semgrepignore` file anywhere in the scanned tree — which was the state of this repo until
that file landed — Semgrep 1.172.0 applies a built-in default ignore list *before* any rule in
`custom.yml` ever runs. A file matching it is never collected as a candidate target, so no rule's
own `paths:` can see it either way (verified: giving `whisper-port-8081-duplication` its own
`paths.include: [tests]` still scanned zero files). That built-in list — recovered from the strings
embedded in the image's `semgrep-core` binary — is:

```
.git  .svn  _darcs                              # VCS admin dirs
build/  vendor/  dist/  *.min.js  .env/  .tox/   # large/generated paths
node_modules/  .npm/  .yarn/  .venv/  _opam/  _build/  _cargo/   # package managers
test/  tests/  testsuite/  *_test.go             # common test paths
```

The last line was the problem: it made `tests/unit/main.test.ts` and `tests/integration/app.test.ts`
invisible to every rule in this file, `whisper-port-8081-duplication` included — both contain a bare
`8081` literal (the `SERVER_START_COMMAND` fixture string) that the rule flags immediately under
`specs/` or `src/`, and did not flag under `tests/`. Reproduced with the exact command in "Run it"
above against this repo (`docker run ... /src` — zero findings under `tests/`) and against a
throwaway scratch tree with the same file duplicated under `tests/`, `specs/` and `src/` (only the
`tests/` copy was skipped).

**The fix was a project-root `.semgrepignore`** (outside this directory, so this vendored ruleset
could not add it itself). Its mere *presence* swaps Semgrep over from the built-in default list to
that file's own content, so an empty file would not have been a safe fix: it would scan `tests/`
again but also start scanning `.git/`, `node_modules/`, `dist/`, `build/`, etc. — a real regression
in a different direction (slow, and noisy on generated/vendored code). `/.semgrepignore` therefore
carries forward every line above *except* the last one, and says so in its own header.

Two consequences worth keeping in mind:

- Turning the gap off turned the rule on, and it immediately found the two files named above. Both
  are deliberate hand-written replicas of a private constant in `src/main.ts` — importing it would
  make the assertion tautological — so each got an inline `nosemgrep` with that argument written
  above it, which is the documented route for a genuine false positive (see "A finding" below).
- A rule meant only for production code can no longer rely on the accident of a default that no
  longer applies: it needs an explicit `paths.include`, the way `whisper-segmenter-wall-clock`
  already has one.

## A finding

1. **True positive** — fix the source. Never weaken or delete the rule that caught it.
2. **Genuine false positive** — silence just that line with an inline comment naming the rule and
   why, on the line above:

   ```ts
   // nosemgrep: whisper-port-8081-duplication -- <reason>
   ```

   Never a bare `// nosemgrep` (silences every rule on that line). If a rule is wrong often enough
   to need this more than once, fix the rule's precision instead of collecting suppressions.

## Adding or changing a rule

- One rule = one invariant, with a comment above it explaining *why* the invariant exists (cite the
  `CLAUDE.md` section), not just what the pattern matches.
- `severity`, a unique `id`, and a `message` that says what to do instead, not only what is wrong.
- Verify a new rule against a scratch PoC file *outside* this repo before trusting it — a pattern
  that looks right can silently match nothing (see the comment on `whisper-port-8081-duplication`
  for a case where that happened) or over-match. Then re-run the exact command above and confirm it
  still exits 0 against this tree.
