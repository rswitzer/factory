// #35: the verify step's results, kept on the branch as docs/qrspi/<n>/verify.json so Review can
// count them as proof. Claude's session can't always finish a long suite (a UI suite of 1000+ tests
// takes 15 minutes), but the verify step after it runs the slice's checkpoint and the full gate
// every time. Before this file, only the run log had those results, and Review never sees the log.
//
//   verify  (phase.mjs)  builds the record from the slice's checks and the commit it checked
//   advance (phase.mjs)  commits it with progress.json when the slice passes
//   prepare (phase.mjs)  reads it for Review and says whether it is for the code under review

export const VERIFY_FILE = (dir) => `${dir}/verify.json`;
export const VERIFY_VERSION = 1;

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Test counts from a command's output, for the runners the factory knows. Each entry is one runner
 * summary line found in the output, in order. Unknown output gives [] (the exit code still counts).
 */
export function parseCounts(output) {
  const text = (output || "").replace(ANSI, "");
  const found = [];
  const num = (re, s) => {
    const m = re.exec(s);
    return m ? Number(m[1]) : 0;
  };
  // node --test (TAP summary): "# pass 48", "# fail 0", "# skipped 0", "# todo 0"
  for (const m of text.matchAll(/^# pass (\d+)\s*$/gm)) {
    const rest = text.slice(m.index, m.index + 200);
    found.push({ runner: "node --test", passed: Number(m[1]), failed: num(/^# fail (\d+)/m, rest), skipped: num(/^# skipped (\d+)/m, rest) });
  }
  // Vitest: "      Tests  392 passed (392)" or "Tests  2 failed | 390 passed (392)"
  for (const m of text.matchAll(/^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/gm)) {
    const s = m[1];
    found.push({ runner: "vitest", passed: num(/(\d+) passed/, s), failed: num(/(\d+) failed/, s), skipped: num(/(\d+) skipped/, s) });
  }
  // Playwright: "  1225 passed (14.5m)", with "  2 failed", "  1 flaky", "  3 skipped" lines around it
  for (const m of text.matchAll(/^\s*(\d+) passed \((?:[\d.]+(?:ms|s|m|h))\)\s*$/gm)) {
    const around = text.slice(Math.max(0, m.index - 4000), m.index + 400);
    const last = (re) => {
      const all = [...around.matchAll(re)];
      return all.length ? Number(all.at(-1)[1]) : 0;
    };
    found.push({
      runner: "playwright",
      passed: Number(m[1]),
      failed: last(/^\s*(\d+) failed\s*$/gm),
      flaky: last(/^\s*(\d+) flaky\s*$/gm),
      skipped: last(/^\s*(\d+) skipped\s*$/gm),
    });
  }
  return found;
}

/** The record verify writes. `checks` are evidence.mjs results ({ name, command, ok, counts }). */
export function buildRecord({ issue, slice, total, commit, runUrl, checks, at = new Date().toISOString() }) {
  return {
    version: VERIFY_VERSION,
    issue: Number(issue),
    slice: Number(slice),
    slices: Number(total),
    commit,
    run: runUrl,
    at,
    ok: checks.every((c) => c.ok),
    checks: checks.map((c) => ({ name: c.name, command: c.command || "", exit: c.ok ? 0 : 1, counts: c.counts || [] })),
  };
}

/** A record from the file, or null if it's missing or not one of ours. */
export function parseRecord(text) {
  if (!text) return null;
  try {
    const r = JSON.parse(text);
    return r && r.version === VERIFY_VERSION && typeof r.commit === "string" && /^[0-9a-f]{40}$/.test(r.commit) && Array.isArray(r.checks) ? r : null;
  } catch {
    return null;
  }
}

/**
 * Whether the record is for the code under review. `changedSince(commit)` lists the files that
 * differ between that commit and HEAD, or returns null if the commit isn't in the history.
 * Changes inside docs/qrspi/<n>/ (progress.json, verify.json, review.md, implementation.md) don't
 * change the code, so they don't make the record stale.
 */
export function recordStatus({ text, dir, changedSince }) {
  const record = parseRecord(text);
  if (!text) return { status: "absent", reason: `${VERIFY_FILE(dir)} doesn't exist` };
  if (!record) return { status: "absent", reason: `${VERIFY_FILE(dir)} isn't a verify record the factory wrote` };
  const changed = changedSince(record.commit);
  if (changed === null) return { status: "stale", record, reason: `its commit ${record.commit.slice(0, 7)} isn't in this branch's history` };
  const code = changed.filter((f) => !f.startsWith(`${dir}/`));
  if (code.length) {
    const list = code.slice(0, 5).map((f) => `\`${f}\``).join(", ") + (code.length > 5 ? `, and ${code.length - 5} more` : "");
    return { status: "stale", record, reason: `files changed after its commit ${record.commit.slice(0, 7)}: ${list}` };
  }
  return { status: "current", record };
}

const countText = (counts) =>
  counts
    .map((c) => `${c.runner} ${c.passed} passed${c.failed ? `, ${c.failed} failed` : ""}${c.flaky ? `, ${c.flaky} flaky` : ""}${c.skipped ? `, ${c.skipped} skipped` : ""}`)
    .join("; ");

/** The block the Review prompt gets in place of {{VERIFY}}. */
export function verifyBlock({ status, record, reason }) {
  if (status === "absent") {
    return `No verify record: ${reason}. Judge every criterion from the code, the tests and implementation.md.`;
  }
  if (status === "stale") {
    return `The verify record is **not** for the code under review (${reason}). Treat it as absent: it proves nothing, so say so in review.md if you would otherwise have relied on it.`;
  }
  const lines = record.checks.map((c) => {
    const counts = c.counts.length ? ` (${countText(c.counts)})` : "";
    const cmd = c.command ? `: \`${c.command}\`` : "";
    return `- ${c.exit === 0 ? "exited 0" : "**failed**"}, ${c.name}${cmd}${counts}`;
  });
  return [
    `The factory's verify step checked commit \`${record.commit.slice(0, 7)}\` after Implement slice ${record.slice} of ${record.slices} ([run](${record.run})), and no code has changed since. It ran:`,
    ...lines,
  ].join("\n");
}
