// Visibility (S-55): one log comment per story, edited in place on every phase run, and a usage
// summary when the story merges. The rows ride along in the comment as base64 JSON, so each run
// re-renders the table without any other state.
import { readFileSync, existsSync } from "node:fs";
import { gh, ghJson } from "./lib.mjs";

export const LOG_MARKER = "<!-- factory-log -->";
const DATA = /<!-- factory-log-data:([A-Za-z0-9+/=]*) -->/;

/** Rows and summary stored in a log comment body (empty for anything else). */
export function parseLog(body = "") {
  const m = DATA.exec(body);
  if (!m) return { rows: [], summary: null };
  try {
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
  } catch {
    return { rows: [], summary: null };
  }
}

/** Turns and tokens from a Claude transcript (the action's execution file), or null if it reports none. */
export function usageFrom(transcript) {
  let data;
  try {
    data = typeof transcript === "string" ? JSON.parse(transcript) : transcript;
  } catch {
    return null;
  }
  const result = (Array.isArray(data) ? data : [data]).filter((m) => m && m.type === "result").pop();
  if (!result) return null;
  const u = result.usage || {};
  const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  if (result.num_turns == null && !u.input_tokens && !u.output_tokens) return null;
  return { turns: result.num_turns ?? null, input, output: u.output_tokens ?? 0 };
}

/** The usage summary: runs, total minutes, and per-phase turns and tokens (or "not reported"). */
export function summarize(rows) {
  const perPhase = {};
  for (const r of rows) {
    const p = (perPhase[r.phase] ||= { runs: 0, minutes: 0, turns: 0, input: 0, output: 0, reported: false });
    p.runs += 1;
    p.minutes += r.minutes || 0;
    if (r.usage) {
      p.reported = true;
      p.turns += r.usage.turns || 0;
      p.input += r.usage.input || 0;
      p.output += r.usage.output || 0;
    }
  }
  return { runs: rows.length, minutes: Math.round(rows.reduce((s, r) => s + (r.minutes || 0), 0)), perPhase };
}

const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function renderLog({ rows, summary }) {
  const out = [LOG_MARKER, "## Factory log", "", "| # | Phase | Attempt | Result | Minutes | Model | Turns | Tokens in / out | Run |", "|---|---|---|---|---|---|---|---|---|"];
  rows.forEach((r, i) => {
    const phase = r.slice ? `${r.phase} (slice ${r.slice})` : r.phase;
    const u = r.usage ? [r.usage.turns ?? "—", `${fmt(r.usage.input)} / ${fmt(r.usage.output)}`] : ["not reported", "not reported"];
    out.push(`| ${i + 1} | ${phase} | ${r.attempt} | ${r.ok ? "ok" : "failed"} | ${Math.round(r.minutes || 0)} | ${r.model ? `\`${r.model}\`` : "—"} | ${u[0]} | ${u[1]} | [run](${r.runUrl}) |`);
  });
  if (summary) {
    out.push("", "### Usage at merge", "", `${summary.runs} runs, ${summary.minutes} minutes in all.`, "", "| Phase | Runs | Minutes | Turns | Tokens in / out |", "|---|---|---|---|---|");
    for (const [phase, p] of Object.entries(summary.perPhase)) {
      out.push(`| ${phase} | ${p.runs} | ${Math.round(p.minutes)} | ${p.reported ? p.turns : "not reported"} | ${p.reported ? `${fmt(p.input)} / ${fmt(p.output)}` : "not reported"} |`);
    }
  }
  out.push("", `<!-- factory-log-data:${Buffer.from(JSON.stringify({ rows, summary })).toString("base64")} -->`);
  return out.join("\n");
}

/** The story's log comment ({ id, body }), or null. */
export function findLog(n, api = ghJson) {
  const comments = api(["api", `repos/{owner}/{repo}/issues/${n}/comments?per_page=100`]) || [];
  return comments.find((c) => (c.body || "").startsWith(LOG_MARKER)) || null;
}

function write(n, existing, body, run) {
  if (existing) run(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${existing.id}`, "-f", `body=${body}`]);
  else run(["api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/comments`, "-f", `body=${body}`]);
}

/** Add one run's row and rewrite the comment in place (creating it on the first run). */
export function logRun(n, row, { api = ghJson, run = gh } = {}) {
  const existing = findLog(n, api);
  const data = parseLog(existing?.body);
  data.rows.push(row);
  write(n, existing, renderLog(data), run);
}

/** At merge: add the usage summary to the log comment. */
export function finishLog(n, { api = ghJson, run = gh } = {}) {
  const existing = findLog(n, api);
  if (!existing) return;
  const data = parseLog(existing.body);
  data.summary = summarize(data.rows);
  write(n, existing, renderLog(data), run);
}

/** The row for the run that's ending, from the workflow's environment. */
export function rowFromEnv(env, { phase, attempt, ok, now = Date.now() }) {
  const started = Number(env.FACTORY_CLAUDE_START || 0) * 1000;
  const file = env.EXECUTION_FILE;
  return {
    phase,
    slice: env.SLICE || "",
    attempt,
    ok,
    minutes: started ? (now - started) / 60000 : 0,
    model: env.MODEL || "",
    usage: file && existsSync(file) ? usageFrom(readFileSync(file, "utf8")) : null,
    runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
  };
}
