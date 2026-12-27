# Quality gates

This is the doc for the git hooks and the CI gates. If a hook or a CI job just failed you, the
relevant section below says what it proves and what to do about it. Short version lives in
[`README.md`](../README.md), section 5; this is the long version.

## Stack

- **vitest 4** — two projects, `unit` and `integration`, both `jsdom`. `unit` isolates one module
  at a time with its dependencies faked; `integration` wires several real modules together
  (segmenter + queue + client + DOM) and fakes only the outer boundary — `fetch`, `getUserMedia`,
  `AudioContext`. Currently 11 test files, 281 tests, all passing.
- **Coverage**, `@vitest/coverage-v8` — lines, branches, functions, statements, threshold **100%**
  on all four, currently held at 100/100/100/100. The report also lands in
  `.qodana/code-coverage`, which Qodana reads to fold coverage into its own analysis instead of
  computing a second, disagreeing number.
- **Stryker** (`@stryker-mutator/core` + the vitest runner) — mutation testing, break threshold
  **100%**. Currently 882 mutants, run in roughly 52 s.

  `tsconfigFile` in `stryker.config.json` deliberately points at a file that does not exist
  (`stryker-no-tsconfig.json`). Stryker's `TSConfigPreprocessor` rewrites `extends`/`references`
  paths when a tsconfig is copied into the sandbox by calling `ts.parseConfigFileTextToJson` — an
  API TypeScript 7's native compiler removed. With a real `tsconfigFile` set, `yarn mutation` died
  before generating a single mutant: `TypeError: ts.parseConfigFileTextToJson is not a function`.
  Pointing the option at a nonexistent path makes the preprocessor no-op, which loses nothing here
  — `tsconfig.json` has neither `extends` nor `references`, so the rewrite it would have done was
  already a no-op. The alternative, `inPlace: true`, avoids the same crash a different way but
  mutates the real source files on disk while the run is in progress — unacceptable if a run is
  killed partway through, since it can leave a mutated line committed to disk instead of to the
  sandbox copy. Revisit this workaround on the next TypeScript or Stryker upgrade — either one
  could restore or replace the removed API.
- **Qodana** (`jetbrains/qodana-js:2026.2`) — static analysis, run via `./qodana.sh` against
  `qodana.yaml`.
- **Semgrep** — a vendored, offline ruleset under `semgrep/` (no network call to a rule registry
  at gate time).
- **Trivy** — dependency advisories, read from `yarn.lock` and `tests-integration/uv.lock`.
  Run with `--include-dev-deps`: Trivy suppresses dev/test dependencies by default, and since
  this repo's `dependencies` is empty by invariant, omitting the flag makes the JS side of the
  gate vacuous (48 of 305 yarn packages scanned, 1 of 14 Python ones).
- **`tests-integration/`** — a separate suite, not vitest: `uv` + `ruff` + `pytest`, testing the
  real `whisper-server` HTTP contract instead of a fake. `tests-integration/uv.lock` is committed
  and is what both the pre-commit foreign-registry check and the CI Trivy gate read.

## Commands

```bash
yarn test              # vitest run — both projects
yarn test:unit         # vitest run --project unit
yarn test:integration  # vitest run --project integration
yarn coverage           # vitest run --coverage
yarn mutation            # stryker run
yarn typecheck           # tsc --noEmit, strict
./qodana.sh               # static analysis, needs QODANA_TOKEN (see Secrets below)
```

From `tests-integration/` (its own environment, not this repo's `node_modules`):

```bash
uv sync
uv run ruff check .
uv run ruff format --check .
uv run pytest --cov
```

## The policy

Three different tools, three different claims, and none of them substitutes for another:

- **Coverage proves the lines ran.** It says nothing about whether the test would have noticed if
  the line did the wrong thing.
- **Mutation proves the assertions actually catch a change in them.** Stryker rewrites a line
  (flips a comparison, drops a negation, changes a boundary) and reruns the suite; a mutant that
  survives means some code executed under test with no assertion sensitive to it — coverage was
  green for a line nothing actually checks.
- **The scanners prove nothing else regressed.** Qodana, Semgrep and Trivy are not a substitute for
  either of the above — they catch a different class of problem (static defects, known
  vulnerability patterns, vulnerable dependency versions) that a green test suite can't see.

**Neither the coverage threshold nor the mutation threshold may be lowered. Ever.** A red gate is
fixed one of three ways, in order of preference:

1. **Write a test** that exercises the uncovered line or kills the surviving mutant. This is the
   answer almost every time.
2. **Delete the dead branch.** If nothing reaches it, it doesn't need a test — it needs to not
   exist. Two real instances of this, from getting the suite to 100%: `stopDictation` in
   `src/main.ts` took a plain `Capture | null` and guarded with `if (toStop)` even though its only
   caller (`toggleDictation`) reads `capture` inside `if (capture)` before ever calling it — the
   `null` branch could never execute, so no test could ever legitimately reach it. The guard was
   deleted and the parameter's type tightened to a required `Capture`, which is what actually
   proves the branch is gone: a future caller that tries to pass `null` again fails at
   `tsc --noEmit`, not at a coverage report nobody is looking at. Likewise `computeRms` in
   `src/audio/segmenter.ts` guarded against an empty `Float32Array`, but its one call site already
   returns early on `pcm.length === 0` before calling it — the guard was dead for the same reason,
   and was deleted rather than tested around. Both deletions are commented in place, pointing back
   at this section.
3. **A documented Stryker disable comment**, and only when the mutant is *provably equivalent* —
   see below. This is the last resort, not a first move when a test is merely inconvenient to
   write.

Lowering `thresholds` in `vitest.config.ts` or `stryker.config.json` is not on this list. Neither is
`--no-verify` on a commit that has a real finding in it — see [Bypassing a gate](#bypassing-a-gate).

### Equivalent mutants

A mutant is **equivalent** when the mutated line is a different piece of syntax but produces the
identical observable behavior for every input the code can actually be reached with — there is no
test, however thorough, that could ever kill it, because there is no behavioral difference for an
assertion to catch. This is different from "the branch is dead" (delete it) and different from
"nobody wrote a test yet" (write one) — an equivalent mutant is a case where a test is provably
impossible to write, not merely missing.

A valid disable comment names the specific invariant, upstream guard, or type constraint that makes
the two versions of the line behave identically for every reachable input, e.g.:

```ts
// Stryker disable next-line ConditionalExpression: `chunk.length` is always > 0 here —
// appendChunk() is only called from onFrames(), which the worklet never invokes with an
// empty buffer (pcm-capture.worklet.ts always accumulates >=1 sample before posting).
```

That is a reachability argument: it points at the actual code that makes the alternate branch
unreachable. `// Stryker disable: not worth testing` or `// Stryker disable: low value` are not
valid — they don't argue equivalence, they argue priority, and priority does not get to lower a
100% gate. A disable comment that cannot show its reachability argument should be a test instead.

**The whole register, as of the last full run — five lines in `src/`, each with its argument
written above it.** Anything added here must come with the same kind of reachability argument, and
anything that stops being equivalent must become a test:

| file | mutator | why no test can kill it |
|---|---|---|
| `src/main.ts` | `BooleanLiteral` | `discardInterims`'s initializer is never the first value read: the only reader is `onInterim`, and an interim job exists only after `handleSegmentEvent` assigned `false` to it. |
| `src/audio/segmenter.ts` | `EqualityOperator` | `i <= outLength` writes one past the end of a `Float32Array`, which the language discards silently — the extra iteration leaves no trace. |
| `src/audio/segmenter.ts` (×2) | `ArrayDeclaration` | Both `utteranceChunks = []` sites are overwritten by `beginUtterance` before any read; outside an utterance nobody reads the field. |
| `src/transcribe/queue.ts` | `UpdateOperator` | `seq` is only ever compared for equality with `latestSeq`, never ordered — any injective sequence, decreasing included, behaves identically. |

Every other survivor found in the last sweep was killed with a test or deleted as a dead branch —
`segmenter.ts` alone lost 33 mutants that way (210 → 177), because the branches generating them
had no observable effect at all.

## Hooks

`yarn install` runs the `prepare` script, which runs `git config core.hooksPath .githooks` —
hooks are on by default for anyone who installs the project. Run `yarn install` again to
re-enable them if `core.hooksPath` was ever pointed elsewhere by hand.

The hooks are kept light on purpose, about a minute at most: no test suite, scanner, container or
build. Those run in [CI](#ci).

**`commit-msg`** — enforces the commit message convention (Conventional Commits style: `feat:`,
`fix:`, `docs:`, …, matching this repo's own history). No bypass variable; `--no-verify` skips it
like any hook.

**`pre-commit`** — local, runs on every commit. Checks 0-3b are cheap and read only the working
tree or the staged index:

0. A working-tree `.env`/`.env.*` value split across two physical lines (dotenv truncates it
   silently and turns the orphan tail into a junk variable) — no bypass.
1. Staged file **paths** that look like a secret file (`.env`, `id_rsa`, `*.pem`, …) — see
   [Secrets](#secrets). No bypass: a real secret file does not get a pass for being inconvenient.
2. Staged **added lines** scanned for a high-entropy secret value (PEM header, a credential URL,
   an `npm_…` token, a `KEY=`/`KEY: "…"` assignment) — see [Secrets](#secrets). No bypass.
3. `yarn.lock` and, once it exists, `tests-integration/uv.lock` — as committed in the index —
   checked against a non-public registry/index host. No bypass: a lockfile pinned to a private
   mirror installs on one network only. Installing behind a mirror is fine and stays supported —
   the `.yarnrc` / `.yarnrc.yml` / `.npmrc` that configures it is git-ignored, and `yarn
   lock:public` swaps the hosts in the lockfile back to `registry.yarnpkg.com` before the commit
   (`yarn lock:check` reports without writing). The swap is host-only: a mirror serves the same
   `/{name}/-/{file}.tgz` path and forwards the upstream shasum, so `#<sha1>` fragments and
   `integrity` lines survive it and still verify. A URL that is *not* a registry tarball (a
   git/codeload dependency) is reported and left alone rather than mangled.
3a. A staged path that is a generated artifact (`.coverage`, `coverage.xml`, `reports/`,
   `.qodana/`, `.stryker-tmp/`, `dist/`, `node_modules/`, `__pycache__/`, `*.pyc`, `*.sqlite`).
   `.gitignore` is the primary defence; this is the backstop for the failure that actually
   happened — `coverage/` ignored the *directory*, coverage.py writes a *file* named `.coverage`,
   and a 53 KB SQLite database went into a commit unnoticed. No bypass.
3b. A staged file that **also** has unstaged edits on top. This is a soundness guard for check 4,
   not a style rule: it reads the working tree while `git commit` records the index, so when those
   differ a green run certifies a tree the commit will not contain. To commit a subset and keep
   the gate meaningful, make the two equal for the duration:
   `git stash push --keep-index && git commit && git stash pop`. No bypass.
4. `tsc --noEmit` (strict). No bypass.

No check has a bypass variable of its own; `git commit --no-verify` skips the whole hook the same
way it skips any hook.

**`pre-push`** — two gates, once per push:

1. `tsc --noEmit`.
2. For the Python integration suite, `uv run --directory tests-integration ruff check .` and
   `ruff format --check .`.

**`post-commit`** — non-blocking by construction (the commit object already exists by the time it
runs), so it is housekeeping, not a gate. It re-indexes the repo with GitNexus so the code graph
stays fresh without a manual `analyze`, and every path is guarded so the hook always exits 0.
`GITNEXUS_SKIP=1` turns it off.

The generated GitNexus block in `AGENTS.md` and `CLAUDE.md` must not carry the volatile file/symbol
counts: they change on every reindex, so a commit would leave the working tree dirty and the next
`git add -A` would sweep the churn back in. `.gitnexusrc` at the repo root sets `"noStats": true`,
which applies to *every* invocation — the hook, a bare `gitnexus analyze`, the MCP server — and
GitNexus config can only turn stats off, never force them back on. The hook also passes
`--no-stats` explicitly, so it still behaves if that file is ever removed.

## CI

[`.github/workflows/gates.yml`](../.github/workflows/gates.yml) runs on every pull request into
`main`, one job per gate, on GitHub-hosted `ubuntu-24.04` runners. The jobs form one chain, cheapest
first, in the order of the table: the first failure stops the run.
[`.github/workflows/qodana.yml`](../.github/workflows/qodana.yml) runs Qodana on a release tag `v*`
only, never on a pull request.

| job | what it runs | threshold |
|---|---|---|
| `trivy` | the pinned trivy image on `yarn.lock` and `tests-integration/uv.lock`, dev dependencies included | HIGH, CRITICAL |
| `semgrep` | the pinned semgrep image on the vendored rules, offline | any finding fails |
| `coverage` | `yarn coverage` | 100% lines, branches, functions, statements |
| `integration` | `uv run --directory tests-integration pytest --cov` against a live `whisper-server` | 100% lines and branches |
| `mutation` | `yarn mutation`, then `node scripts/mutation-verdict.mjs` | no surviving, uncovered or erroring mutant |
| `qodana` (release tag) | `yarn coverage`, then a full Qodana scan | `qodana.yaml` |

- **Semgrep.** Target selection comes from the project-root `.semgrepignore`, which exists to *undo*
  part of Semgrep's built-in default: that default skips any directory named `test/`, `tests/` or
  `testsuite/` before a rule's own `paths:` is consulted, which silently exempted the whole `tests/`
  tree. The file restates the rest of the built-in list verbatim, because its presence replaces that
  list rather than extending it — an empty file would scan `.git/` and `node_modules/` instead.
  Details in `semgrep/README.md`, "Closed gap".
- **Trivy.** The advisory database updates by itself: a tree that is clean today can go red tomorrow
  with no commit in between. That is the gate working. Fix by upgrading the dependency; only when no
  upgrade exists, a dated, reasoned `.trivyignore` line for that one CVE.
- **Integration.** `whisper-server` comes from the official whisper.cpp container image, pinned by
  digest: CPU build, `ggml-base.en` model, `samples/jfk.wav`. The suite checks the HTTP contract,
  not the quality of the transcription. The GPU build and the `large-v3-turbo` model are **not**
  exercised in CI.
- **Mutation.** The verdict comes from Stryker's own JSON report
  (`reports/mutation/mutation.json`), not from a percentage: `Survived`, `NoCoverage`,
  `CompileError` and `RuntimeError` fail, a `Timeout` counts as *detected* (the mutant hung the
  suite, so it was caught) and an `Ignored` mutant — a reasoned `// Stryker disable`, see the
  register above — is excluded from the score. An empty scored population fails too.
- **Qodana.** Reads `QODANA_TOKEN` from Infisical (folder `/whisper`) over GitHub OIDC, and fails without it. It scans the tagged
  commit, so a finding shows up at release time, after the merge.

### Bypassing a gate

`git commit --no-verify` and `git push --no-verify` skip a hook. They exist for an infrastructure
outage, never to get past a real finding: a bypass used because a gate is *right* just moves the same
problem to whoever reviews or pulls the branch next, with less context than the person who just saw
it fail. If a gate is red for a reason, fix the reason. No CI job has a skip switch.

### A gate that passed vacuously, once

Worth remembering as a cautionary case: `ruff.toml`'s `extend-exclude` originally listed `src` and
`tests` unanchored. Ruff treats an unanchored pattern like an unanchored `.gitignore` line — it
matches a directory of that name at *any* depth, not just at the repo root. That silently excluded
`tests-integration/src` and `tests-integration/tests` too, which is the entire Python tree this
project has — so `ruff check .` and `ruff format --check .` both walked zero files and printed "All
checks passed!", and the ruff gate was green for a reason that had nothing to do with the code being
clean. Anchoring the patterns with a leading `/` (`/src`, `/tests`) fixed it. The lesson generalizes
past this one file: a gate that can be pointed at an empty file set is a gate that can pass having
checked nothing, and "green" and "clean" are not the same claim unless something has confirmed the
gate actually looked at the files it was meant to.

## The live-backend rule

`tests-integration/` talks to a real `whisper-server` on `127.0.0.1:8081` — no mock, no recorded
fixture. If nothing is listening, the suite fails and names the start command (see
[`CLAUDE.md`](../CLAUDE.md)) instead of skipping.

The honest trade-off: this costs a running server on every run, the CI job included (it starts its
own). A skip-when-absent version would be far more convenient and would also be worthless the day it matters, because "the HTTP contract
against the real binary" is exactly the thing a mocked test cannot verify — a `multipart/form-data`
field the server actually expects, a status code it actually returns, a response shape it actually
sends. Those drift silently in a mock and get caught for free against the real thing. The user's
call was that the inconvenience is worth paying every time rather than getting a suite that quietly
stops meaning what it says.

## Secrets

`.env` is git-ignored and has never been committed — the ignore rule is already in the repo's
first commit. `.env.example` is the committed template: copy it to `.env` and fill in real
values, starting with `QODANA_TOKEN` for `./qodana.sh`.

`.env` also carries `WHISPER_SAMPLE_WAV` (the integration suite's speech sample, [`README.md`](../README.md)
section 5), which is no secret — a path, kept out of tracked files by the rule that keeps every
machine-specific path out of them. A manual run of the suite reads it with
`uv run --env-file ../.env`; no hook reads it.

`pre-commit`'s secret scan runs over staged file paths and the added lines of the staged diff —
not the whole working tree, and not removed lines. Its value patterns cover what *this* project can
actually leak: npm/yarn registry tokens, a Qodana token, PEM key material, and credential-bearing
URLs (`user:pass@host`).
