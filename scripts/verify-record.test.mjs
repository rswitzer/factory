// node --test "scripts/**/*.test.mjs"  (#35: Review counts the verify step's results as proof)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkSlice } from "./check-phase.mjs";
import { runCheck } from "./evidence.mjs";
import { VERIFY_FILE, buildRecord, parseCounts, parseRecord, recordStatus, verifyBlock } from "./verify-record.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const ESC = String.fromCharCode(27);
const dir = "docs/qrspi/178";
const SHA = "207c0d8".padEnd(40, "a");
const RUN = "https://github.com/o/r/actions/runs/46336019262";

// Trimmed from a real verify step (run 46336019262), colors included.
const CHAIN_OUTPUT = [
  "# tests 48",
  "# pass 48",
  "# fail 0",
  "# skipped 0",
  `${ESC}[2m Test Files ${ESC}[22m ${ESC}[1m${ESC}[32m28 passed${ESC}[39m${ESC}[22m${ESC}[90m (28)${ESC}[39m`,
  `${ESC}[2m      Tests ${ESC}[22m ${ESC}[1m${ESC}[32m392 passed${ESC}[39m${ESC}[22m${ESC}[90m (392)${ESC}[39m`,
  "> test:ui",
  "link-check: no broken internal references",
  "Running 1225 tests using 2 workers",
  "  1225 passed (14.5m)",
].join("\n");

const chain = "npm run check && npm run lint && npm run build && npm run test && npm run test:ui";
const record = (ok, commit = SHA) =>
  buildRecord({
    issue: 178,
    slice: 2,
    total: 2,
    commit,
    runUrl: RUN,
    at: "2026-11-30T02:29:00Z",
    checks: [
      { name: "npm ci", command: "npm ci", ok: true, counts: [] },
      { name: `checkpoint \`${chain}\``, command: chain, ok, counts: parseCounts(ok ? CHAIN_OUTPUT : CHAIN_OUTPUT.replace("  1225 passed (14.5m)", "  2 failed\n  1223 passed (14.5m)")) },
    ],
  });
const status = (rec, changed = []) =>
  recordStatus({ text: rec === null ? null : JSON.stringify(rec), dir, changedSince: (c) => (c === SHA ? changed : null) });

test("#35 AC-1: counts are parsed from node --test, Vitest and Playwright output, colors and all", () => {
  assert.deepEqual(parseCounts(CHAIN_OUTPUT), [
    { runner: "node --test", passed: 48, failed: 0, skipped: 0 },
    { runner: "vitest", passed: 392, failed: 0, skipped: 0 },
    { runner: "playwright", passed: 1225, failed: 0, flaky: 0, skipped: 0 },
  ]);
  const red = parseCounts("  3 failed\n  1 flaky\n  10 skipped\n  1211 passed (13.9m)\n      Tests  2 failed | 390 passed (392)");
  assert.deepEqual(red.find((c) => c.runner === "playwright"), { runner: "playwright", passed: 1211, failed: 3, flaky: 1, skipped: 10 });
  assert.deepEqual(red.find((c) => c.runner === "vitest"), { runner: "vitest", passed: 390, failed: 2, skipped: 0 });
  assert.deepEqual(parseCounts("built in 3s"), []);
});

test("#35 AC-1: runCheck keeps the command and its counts; the record has the commit, run and exit codes", () => {
  const r = runCheck("say", "printf '# pass 3\\n# fail 0\\n'");
  assert.equal(r.command, "printf '# pass 3\\n# fail 0\\n'");
  assert.deepEqual(r.counts, [{ runner: "node --test", passed: 3, failed: 0, skipped: 0 }]);
  const rec = record(true);
  assert.equal(VERIFY_FILE(dir), "docs/qrspi/178/verify.json");
  assert.equal(rec.commit, SHA);
  assert.equal(rec.run, RUN);
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.checks.map((c) => c.exit), [0, 0]);
  assert.equal(rec.checks[1].command, chain);
  assert.deepEqual(parseRecord(JSON.stringify(rec)), rec);
  assert.equal(record(false).checks[1].exit, 1);
  assert.equal(record(false).ok, false);
});

test("#35 AC-1: verify builds the record and advance commits it with progress.json", () => {
  const src = read("./phase.mjs");
  assert.match(src, /result\.verifyRecord = buildRecord\(/);
  assert.match(src, /commit: sh\("git", \["rev-parse", "HEAD"\]\)/);
  assert.match(src, /writeFileSync\(VERIFY, [\s\S]{0,80}\n\s*sh\("git", \["add", VERIFY\]\)/);
  // The bookkeeping commit carries it, so no phase's scope rule blames it on the agent.
  assert.match(src, /qrspi\(#\$\{n\}\): slice \$\{process\.env\.SLICE\} of \$\{progress\.slices\} done/);
});

test("#35 AC-2/AC-5: a chain that exited 0 on the reviewed code is offered to Review as proof", () => {
  const s = status(record(true), [`${dir}/progress.json`, `${dir}/verify.json`, `${dir}/review.md`]);
  assert.equal(s.status, "current");
  const block = verifyBlock(s);
  assert.match(block, /checked commit `207c0d8`/);
  assert.match(block, /no code has changed since/);
  assert.match(block, new RegExp(`exited 0, checkpoint .*: \`${chain.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
  assert.match(block, /playwright 1225 passed/);
  assert.match(block, /vitest 392 passed/);
  assert.match(block, /\(\[run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/46336019262\)\)/);
});

test("#35 AC-5: a chain that failed is shown as failed, not as proof", () => {
  const block = verifyBlock(status(record(false)));
  assert.match(block, /\*\*failed\*\*, checkpoint/);
  assert.match(block, /playwright 1223 passed, 2 failed/);
  assert.doesNotMatch(block, /exited 0, checkpoint/);
});

test("#35 AC-3/AC-5: a record for an older commit, or one not in the history, is treated as absent", () => {
  const stale = status(record(true), ["src/lib/page.ts", `${dir}/review.md`]);
  assert.equal(stale.status, "stale");
  assert.match(stale.reason, /files changed after its commit 207c0d8: `src\/lib\/page\.ts`/);
  assert.match(verifyBlock(stale), /\*\*not\*\* for the code under review[\s\S]*Treat it as absent: it proves nothing/);
  assert.doesNotMatch(verifyBlock(stale), /exited 0/);
  const gone = status(record(true, "b".repeat(40)));
  assert.equal(gone.status, "stale");
  assert.match(gone.reason, /isn't in this branch's history/);
  assert.equal(status(null).status, "absent");
  assert.equal(recordStatus({ text: "{not json", dir, changedSince: () => [] }).status, "absent");
  assert.equal(recordStatus({ text: JSON.stringify({ version: 1, commit: "abc", checks: [] }), dir, changedSince: () => [] }).status, "absent");
  assert.match(verifyBlock(status(null)), /No verify record: docs\/qrspi\/178\/verify\.json doesn't exist/);
});

test("#35 AC-2: Review's prompt gets the record and the rule for using it", () => {
  const prompt = read("../phases/review.md");
  assert.match(prompt, /\{\{VERIFY\}\}/);
  assert.match(prompt, /exited 0\*\* on the code under review is proof for every acceptance criterion that `plan\.md` or `structure\.md` proves with that command/);
  assert.match(prompt, /A command that \*\*failed\*\*, or a record that isn't for the code under review, proves nothing/);
  assert.match(read("./phase.mjs"), /\.replaceAll\("\{\{VERIFY\}\}", phase === "review" \? reviewVerifyBlock\(\) : "\{\{VERIFY\}\}"\)/);
});

test("#35 AC-4: Implement leaves too-long checks to the verify run and says which AC it proves", () => {
  const prompt = read("../phases/implement.md");
  assert.match(prompt, /## Checks too long for the session/);
  assert.match(prompt, /say in `## How to review` which AC it proves and that the workflow's verify run proves it/);
  assert.match(prompt, /Don't mark that AC as not proved or partial/);
  assert.match(prompt, /Never write `verify\.json` yourself/);
});

test("#35: the agent may not write verify.json; the workflow does", () => {
  const errors = [];
  checkSlice({
    slice: { k: 1, total: 1, commits: ["#7 step 1: do it"], changed: ["docs/qrspi/7/verify.json"], checks: [] },
    issueNumber: 7,
    dir: "docs/qrspi/7",
    docs: { plan: "## Steps\n### Slice 1: a\n1. Do it\n   Verify: `true`\n", implement: "### Slice 1: a\n" },
    errors,
  });
  assert.deepEqual(errors, ["slice 1 of 1: docs/qrspi/7/verify.json is written by the workflow; don't edit it"]);
});

test("#35: a story Review blocks keeps phase:review, so the owner's /revise reaches it", () => {
  const src = read("./phase.mjs");
  const blocked = src.slice(src.indexOf('if (verdict.action === "blocked")'), src.indexOf("say(stopComment(")); // #26: the comment's text moved to decide-review.mjs
  assert.ok(blocked.length > 0);
  assert.match(blocked, /editLabels\(n, \{ add: \["blocked"\] \}\)/);
  assert.doesNotMatch(blocked, /remove: \[`phase:\$\{phase\}`\]/);
  // route ignores comments on stories with no phase label
  assert.match(read("./route.mjs"), /if \(!issue \|\| !phase\) \{\s*emit\(\{\}, "comment is not on a story that is in QRSPI"\)/);
});
