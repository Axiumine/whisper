// Mutation verdict, run by the `mutation` job of .github/workflows/gates.yml after `yarn mutation`
// (whose exit code the job ignores): node scripts/mutation-verdict.mjs
//
// The only verdict read is the machine-readable report Stryker writes,
// reports/mutation/mutation.json. A pass needs a non-empty scored population and no
// mutant Survived, NoCoverage, CompileError or RuntimeError. A Timeout counts as
// detected and an Ignored mutant is left out of the score, as Stryker does it.
// A missing report, invalid JSON or no `files` object fails.
import fs from "node:fs";

const path = "reports/mutation/mutation.json";

if (!fs.existsSync(path)) {
  console.log("no reports/mutation/mutation.json -- yarn mutation did not run, or crashed before writing a report");
  process.exit(1);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(path, "utf8"));
} catch (err) {
  console.log(`reports/mutation/mutation.json is not valid JSON: ${err.message}`);
  process.exit(1);
}

if (!report.files || typeof report.files !== "object") {
  console.log(`reports/mutation/mutation.json has no "files" object -- the reporter schema changed, or the run produced an empty report`);
  process.exit(1);
}

const counts = {};
let total = 0;
for (const file of Object.values(report.files)) {
  for (const mutant of file.mutants ?? []) {
    total += 1;
    counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
  }
}

const n = (status) => counts[status] ?? 0;

// The mutation-score denominator Stryker itself uses: detected + undetected,
// with Ignored and the two error statuses left out of it. Recomputed here so
// the number this gate prints is the number `yarn mutation` printed, not a
// second, stricter score that disagrees with the tool it is quoting.
const detected = n("Killed") + n("Timeout");
const undetected = n("Survived") + n("NoCoverage");
const scored = detected + undetected;

const bad = ["Survived", "NoCoverage", "CompileError", "RuntimeError"]
  .reduce((sum, status) => sum + n(status), 0);
const ok = total > 0 && scored > 0 && bad === 0;

console.log(
  `${detected}/${scored} detected (${n("Killed")} killed + ${n("Timeout")} timeout) -- ` +
  `survived=${n("Survived")} noCoverage=${n("NoCoverage")} ` +
  `compileError=${n("CompileError")} runtimeError=${n("RuntimeError")} ` +
  `ignored=${n("Ignored")} of ${total} generated`
);
process.exit(ok ? 0 : 1);
