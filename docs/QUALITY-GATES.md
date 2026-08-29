# Quality gates

This is the doc the hooks point at when they block a commit or a push. If a gate just failed you,
the relevant section below says what it proves and what to do about it. Short version lives in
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
  and is what both the pre-commit foreign-registry check and the pre-push Trivy gate read.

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

**`commit-msg`** — enforces the commit message convention (Conventional Commits style: `feat:`,
`fix:`, `docs:`, …, matching this repo's own history). No bypass variable; `--no-verify` skips it
like any hook.

**`pre-commit`** — local, runs on every commit. The first eight checks are cheap and read only the
working tree or the staged index; the last (Qodana) needs Docker and a cloud token, so
"local" stops applying at that point:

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
3b. A staged file that **also** has unstaged edits on top. This is a soundness guard for checks
   4-6, not a style rule: they read the working tree while `git commit` records the index, so
   when those differ a green run certifies a tree the commit will not contain. To commit a
   subset and keep the gates meaningful, make the two equal for the duration:
   `git stash push --keep-index && git commit && git stash pop`. No bypass.
4. `tsc --noEmit` (strict). No bypass.
5. `yarn coverage` — 100% lines/branches/functions/statements. No bypass.
6. Qodana (`./qodana.sh`, `SKIP_TESTS=1` to reuse the coverage report gate 5 just wrote). Bypass:
   `SKIP_QODANA=1`.

Checks 0-5 (3a and 3b included) have no bypass variable of their own; `git commit --no-verify`
skips the whole hook (including check 6) the same way it skips any hook.

> **Known scope limit — Qodana does not see the files a commit adds.** Measured on this repo with
> one file held byte-identical across three states: untracked → not scanned; staged in the index
> but not committed → still not scanned; committed → flagged `Hardcoded passwords`, Critical.
> Qodana analyses the committed tree, so at `pre-commit` time check 6 can only speak for files
> that were **already** tracked. A brand-new file is first scanned by `pre-push` gate 6, which is
> still before anything leaves the machine — that is the safety net, and it is why gate 6 is
> duplicated at push instead of being trusted once at commit. Do not read a green pre-commit
> Qodana as coverage of the files that commit introduces. (This is how the credential-URL example
> inside `.githooks/pre-commit` itself went unflagged through many scans and then fired the moment
> the hooks were first committed.)

**`pre-push`** — the full gate, once per push, before anything leaves the machine, six gates
run in this order (the hook's own `[N/6]` progress lines match this numbering):

1. Semgrep (SAST, vendored rules under `semgrep/`, offline). Runs first — cheapest of the six.
   Target selection comes from the project-root `.semgrepignore`, which exists to *undo* part of
   Semgrep's built-in default: that default skips any directory named `test/`, `tests/` or
   `testsuite/` before a rule's own `paths:` is consulted, which silently exempted the whole
   `tests/` tree. The file restates the rest of the built-in list verbatim, because its presence
   replaces that list rather than extending it — an empty file would scan `.git/` and
   `node_modules/` instead. Details in `semgrep/README.md`, "Closed gap". Bypass:
   `SKIP_SEMGREP=1`.
2. Trivy (dependency advisories, HIGH/CRITICAL, read from `yarn.lock` and
   `tests-integration/uv.lock`). Bypass: `SKIP_TRIVY=1`.
3. Lint: `tsc --noEmit`, then — for the Python integration suite —
   `uv run --directory tests-integration ruff check .` and `ruff format --check .`. No bypass
   variable for either half.
4. One combined gate, two probes then two suites. The probes: `WHISPER_SAMPLE_WAV` must resolve to
   a readable file (the speech sample the `live` tests POST — resolved from the process
   environment first, then from the git-ignored `.env`, the same order `qodana.sh` uses for
   `QODANA_TOKEN`), and a TCP probe of `127.0.0.1:8081` must answer. Both fail fast with the exact
   fix printed — the start command, or the `.env` line — because both would otherwise surface only
   after a full `yarn coverage` run. Then `yarn coverage` at its 100% floor, then
   `uv run --directory tests-integration pytest --cov` at *its* 100% floor
   (`tests-integration/pyproject.toml`'s `[tool.coverage.report] fail_under = 100`). No bypass
   variable — a live-server test that silently no-oped when the server was down, or when there was
   no audio to send it, would pass on every machine that forgot to set it up. Setting the variable:
   [`README.md`](../README.md), section 5.
5. `yarn mutation` — 100% break threshold, read from Stryker's own JSON verdict
   (`reports/mutation/mutation.json`), not a percentage this hook configures. The hook applies
   Stryker's accounting, not a stricter one of its own: `Survived`, `NoCoverage`, `CompileError`
   and `RuntimeError` block, while a `Timeout` counts as *detected* (the mutant hung the suite, so
   it was caught) and an `Ignored` mutant — a reasoned `// Stryker disable`, see the register
   below — is excluded from the score entirely. This tree currently has 5 timeouts and 6 ignored
   mutants and still scores 100.00%. An empty scored population blocks like a real survivor, so a
   missing or all-ignored report cannot pass. Bypass: `SKIP_MUTATION=1`.
6. Qodana (`./qodana.sh`, `SKIP_TESTS=1` to reuse the coverage report gate 4 just wrote). Also the
   only gate that ever runs on the merge commit — see the hook's own comment on why. Bypass:
   `SKIP_QODANA=1`.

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

### Bypassing a gate

`SKIP_QODANA`, `SKIP_SEMGREP`, `SKIP_TRIVY`, `SKIP_MUTATION`, and `--no-verify` all exist for the
same one reason: **an infrastructure outage** — Docker isn't running, the Semgrep binary isn't on
this machine, Trivy's vulnerability DB can't be fetched with no network, Stryker hangs or OOMs on a
particular box. They exist so a real outage doesn't block work indefinitely.

They do not exist to get past a real finding. A bypass used because a gate is *right* — the
mutation score genuinely dropped, Semgrep genuinely found something — just moves the same problem
to whoever reviews or pulls the branch next, with less context than the person who just saw it
fail. If a gate is red for a reason, fix the reason.

### A gate that passed vacuously, once

Worth remembering as a cautionary case: `ruff.toml`'s `extend-exclude` originally listed `src` and
`tests` unanchored. Ruff treats an unanchored pattern like an unanchored `.gitignore` line — it
matches a directory of that name at *any* depth, not just at the repo root. That silently excluded
`tests-integration/src` and `tests-integration/tests` too, which is the entire Python tree this
project has — so `ruff check .` and `ruff format --check .` both walked zero files and printed "All
checks passed!", and gate 3 above was green for a reason that had nothing to do with the code being
clean. Anchoring the patterns with a leading `/` (`/src`, `/tests`) fixed it. The lesson generalizes
past this one file: a gate that can be pointed at an empty file set is a gate that can pass having
checked nothing, and "green" and "clean" are not the same claim unless something has confirmed the
gate actually looked at the files it was meant to.

## The live-backend rule

`tests-integration/` talks to a real `whisper-server` on `127.0.0.1:8081` — no mock, no recorded
fixture. If nothing is listening on `:8081`, `pre-push` blocks and names the start command (see
[`CLAUDE.md`](../CLAUDE.md)) instead of skipping the suite.

The honest trade-off: this costs a running server on every single push, on every machine that
pushes, indefinitely — including CI, if this repo ever grows one. A skip-when-absent version would
be far more convenient and would also be worthless the day it matters, because "the HTTP contract
against the real binary" is exactly the thing a mocked test cannot verify — a `multipart/form-data`
field the server actually expects, a status code it actually returns, a response shape it actually
sends. Those drift silently in a mock and get caught for free against the real thing. The user's
call was that the inconvenience is worth paying every time rather than getting a suite that quietly
stops meaning what it says.

## Secrets

`.env` is git-ignored and has never been committed — the ignore rule is already in the repo's
first commit. `.env.example` is the committed template: copy it to `.env` and fill in real
values, starting with `QODANA_TOKEN` for `./qodana.sh`.

Not everything in `.env` is a secret, and that is deliberate: `WHISPER_SAMPLE_WAV` (gate 4's
speech sample, see [`README.md`](../README.md) section 5) is just a filesystem path. It lives here
because the *other* rule it has to satisfy is the same one — no machine-specific absolute path in a
tracked file — and a second git-ignored config file would mean two places to look, two things to
document, and one of them forgotten on the next machine. Consumers read it the same way
`QODANA_TOKEN` is read: process environment first, then this file. `pre-push` extracts just that
one key in a subshell rather than sourcing `.env` in place, so `QODANA_TOKEN` is not exported into
vitest, uv, pytest, or the Qodana container as a side effect of needing a WAV path.

`pre-commit`'s secret scan runs over staged file paths and the added lines of the staged diff —
not the whole working tree, and not removed lines. Its value patterns were deliberately narrowed to
what *this* project can actually leak: npm/yarn registry tokens, a Qodana token, PEM key material,
and credential-bearing URLs (`user:pass@host`). The AWS-key, OpenAI-key, and database-connection-
string patterns that ship in generic secret-scanner rulesets were removed — this repo has no cloud
credentials and no database, so those patterns only ever fire on noise (test fixtures, unrelated
hex strings) and train people to skim past a real hit.
