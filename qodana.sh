#!/usr/bin/env bash
# qodana.sh — wrapper around `qodana scan`: loads the token, regenerates coverage,
# then launches the scan passing through every argument it received
# For a manual run from a terminal, with or without arguments such as
# `--results-dir .qodana/results`. CI does not use it: the `qodana` job of
# .github/workflows/gates.yml runs the scan with the Qodana action.
#
# The actual GATE lives in CI, not here: this script has to be able to produce
# a report even with a red suite or coverage under threshold, because a manual scan
# exists precisely to show what Qodana would say — bailing out before it even starts
# would make it useless for that case. SKIP_TESTS=1 reuses a coverage report that
# is already there instead of running the suite again.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# QODANA_TOKEN: first the process environment (that's how CI exposes it), otherwise
# the root .env, git-ignored, where the user has already put it (see .env.example).
# The value must NEVER be printed: `set -a` exports the sourced file's variables
# without going through a command that would write them to stdout/stderr.
if [ -z "${QODANA_TOKEN:-}" ] && [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

if [ -z "${QODANA_TOKEN:-}" ]; then
  echo "qodana.sh: QODANA_TOKEN is missing (neither in the process nor in .env)." >&2
  echo "           Qodana 2023.2+ won't start without a token: see .env.example." >&2
  exit 1
fi

# Coverage feeds testCoverageThresholds in qodana.yaml, read from the Cobertura +
# lcov reports vitest writes to .qodana/code-coverage/ (vitest.config.ts,
# reportsDirectory) — it must exist and be up to date before the scan.
#
# `|| true` is deliberate: a manual scan has to run even with a red suite or
# coverage under threshold, to show what Qodana would say regardless. The gate
# is the CI job, not this script — see the comment at the top of the file.
if [ "${SKIP_TESTS:-0}" != "1" ]; then
  yarn coverage || true
fi

exec qodana scan "$@"
