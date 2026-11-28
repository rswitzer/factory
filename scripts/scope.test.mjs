// node --test scripts/factory/scope.test.mjs
import "./test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RESET_SUBJECT, isImplementCommit, parseNameOnlyLog, phaseScopedFiles, redesignReset } from "./scope.mjs";

const commits = [
  { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md"] },
  { subject: "qrspi(#51): implement slice 1 of 5", files: ["docs/qrspi/51/progress.json"] },
  { subject: "#51 step 2: site constants test and SocialLinks", files: ["src/lib/site.ts", "tests/site.test.ts"] },
  { subject: "#51 step 5: slice 1 checkpoint", files: ["docs/qrspi/51/needs-revision.md"] },
  { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md", "docs/qrspi/51/needs-revision.md"] },
];

test("Design re-run after an Implement send-back ignores Implement's code commits", () => {
  assert.deepEqual(phaseScopedFiles({ phase: "design", n: 51, commits }), [
    "docs/qrspi/51/design.md",
    "docs/qrspi/51/needs-revision.md",
  ]);
});

test("Design editing code itself is still caught", () => {
  const bad = [...commits, { subject: "qrspi(#51): design", files: ["src/pages/index.tsx"] }];
  assert.ok(phaseScopedFiles({ phase: "design", n: 51, commits: bad }).includes("src/pages/index.tsx"));
});

test("Implement sees every file", () => {
  assert.ok(phaseScopedFiles({ phase: "implement", n: 51, commits }).includes("src/lib/site.ts"));
});

test("only this story's step commits are excluded", () => {
  assert.equal(isImplementCommit("#51 step 3: x", 51), true);
  assert.equal(isImplementCommit("#5 step 3: x", 51), false);
  assert.equal(isImplementCommit("qrspi(#51): slice 2 of 5 done", 51), true);
  assert.equal(isImplementCommit("qrspi(#51): plan", 51), false);
});

test("parses git log --name-only with NUL-separated subjects", () => {
  const out = "\0qrspi(#51): design\n\ndocs/qrspi/51/design.md\n\0#51 step 2: x\n\nsrc/lib/site.ts\ntests/site.test.ts\n";
  assert.deepEqual(parseNameOnlyLog(out), [
    { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md"] },
    { subject: "#51 step 2: x", files: ["src/lib/site.ts", "tests/site.test.ts"] },
  ]);
});

const dir = "docs/qrspi/51";
const base = new Set(["src/components/Footer.tsx", "src/pages/index.tsx"]);

test("redesign reset restores changed code, deletes new code and Implement's docs", () => {
  const changed = [
    `${dir}/design.md`, `${dir}/plan.md`, `${dir}/progress.json`, `${dir}/implementation.md`, `${dir}/needs-revision.md`,
    "src/components/Footer.tsx", "src/components/SocialLinks.tsx", "src/pages/index.tsx", "tests/site.test.ts",
  ];
  assert.deepEqual(redesignReset({ dir, changed, inBase: (f) => base.has(f) }), {
    restore: ["src/components/Footer.tsx", "src/pages/index.tsx"],
    remove: [`${dir}/implementation.md`, `${dir}/progress.json`, "src/components/SocialLinks.tsx", "tests/site.test.ts"],
  });
});

test("redesign reset does nothing before Implement has built anything", () => {
  const changed = [`${dir}/design.md`, `${dir}/research.md`, `${dir}/needs-revision.md`];
  assert.deepEqual(redesignReset({ dir, changed, inBase: () => false }), { restore: [], remove: [] });
});

test("redesign reset never touches .github/", () => {
  const r = redesignReset({ dir, changed: [".github/workflows/ci.yml", "src/x.ts"], inBase: () => true });
  assert.deepEqual(r, { restore: ["src/x.ts"], remove: [] });
});

test("the reset commit doesn't count against Design's scope", () => {
  const files = phaseScopedFiles({
    phase: "design", n: 51,
    commits: [
      { subject: RESET_SUBJECT(51), files: ["src/components/Footer.tsx", `${dir}/progress.json`] },
      { subject: "qrspi(#51): design", files: [`${dir}/design.md`] },
    ],
  });
  assert.deepEqual(files, [`${dir}/design.md`]);
});
