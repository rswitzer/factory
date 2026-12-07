// Visibility (S-55): one log comment per story, edited in place on every phase run, and a usage
// summary when the story merges (with the Actions minutes the story's runs were billed, #30). The rows ride along in the comment as base64 JSON, so each run
// re-renders the table without any other state.
import { readFileSync, existsSync } from "node:fs";
import { gh, ghJson, resultFrom } from "./lib.mjs";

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

/**
 * Turns, tokens and denied tool calls from a Claude transcript (the action's execution file), or
 * null if it reports none. #34: `denials` is the result's permission_denials_count (or the length of
 * its permission_denials list); null when the result doesn't say.
 */
export function usageFrom(transcript) {
  const result = resultFrom(transcript);
  if (!result) return null;
  // The action's result may carry turns and cost but no token counts; those stay null ("not reported").
  const u = result.usage;
  const tokens = u && (u.input_tokens != null || u.output_tokens != null);
  if (result.num_turns == null && !tokens && result.total_cost_usd == null) return null;
  return {
    turns: result.num_turns ?? null,
    input: tokens ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : null,
    output: tokens ? u.output_tokens || 0 : null,
    cost: result.total_cost_usd ?? null,
    denials: result.permission_denials_count ?? (Array.isArray(result.permission_denials) ? result.permission_denials.length : null),
  };
}

/** #34: this many denied tool calls or more gets a line in the story comment. */
export const DENIAL_WARN_AT = 10;

/** The comment line for a run with many denied tool calls, or "". */
export const denialNote = (usage) =>
  usage?.denials >= DENIAL_WARN_AT ? `Claude was denied ${usage.denials} tool calls; check \`allowedTools\`.` : "";

/** The usage summary: runs, total minutes, and per-phase turns and tokens (or "not reported"). */
export function summarize(rows) {
  const perPhase = {};
  for (const r of rows) {
    const p = (perPhase[r.phase] ||= { runs: 0, minutes: 0, turns: 0, input: 0, output: 0, cost: 0, reported: false, tokens: false, costed: false });
    p.runs += 1;
    p.minutes += r.minutes || 0;
    if (r.usage) {
      p.reported = true;
      p.turns += r.usage.turns || 0;
      if (r.usage.input != null) {
        p.tokens = true;
        p.input += r.usage.input;
        p.output += r.usage.output || 0;
      }
      if (r.usage.cost != null) {
        p.costed = true;
        p.cost += r.usage.cost;
      }
    }
  }
  return { runs: rows.length, minutes: Math.round(rows.reduce((s, r) => s + (r.minutes || 0), 0)), perPhase };
}

/**
 * #30: the billed minutes of one run, from the run timing API's answer
 * ({ billable: { UBUNTU: { total_ms, job_runs: [{ duration_ms }] } } }), or null when it isn't one.
 * GitHub bills each job rounded up to a whole minute. A public repo's runs have nothing billable: 0.
 */
export function runMinutes(timing) {
  const billable = timing?.billable;
  if (!billable || typeof billable !== "object") return null;
  const up = (ms) => (typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms / 60000) : NaN);
  let minutes = 0;
  for (const os of Object.values(billable)) {
    const jobs = Array.isArray(os?.job_runs) && os.job_runs.length ? os.job_runs.map((j) => j?.duration_ms) : [os?.total_ms];
    for (const ms of jobs) minutes += up(ms);
  }
  return Number.isNaN(minutes) ? null : minutes;
}

/** The most runs a summary asks the timing API about; a story with more reports the newest. */
const MAX_TIMED_RUNS = 60;

/**
 * #30: the Actions minutes billed for the runs in a story's log: { minutes, runs, of }, or null when
 * the log links no runs. `timing(runId)` is the timing API. A run it can't read is left out (`runs`
 * of `of`), and after two failures it stops asking: a token without the permission fails every time.
 */
export function actionsMinutes(rows, timing) {
  const ids = [...new Set(rows.map((r) => /\/actions\/runs\/(\d+)/.exec(r.runUrl || "")?.[1]).filter(Boolean))];
  if (!ids.length) return null;
  let minutes = 0;
  let runs = 0;
  let failed = 0;
  for (const id of ids.slice(-MAX_TIMED_RUNS)) {
    let m;
    try {
      m = runMinutes(timing(id));
    } catch {
      m = null;
    }
    if (m == null) {
      failed += 1;
      if (failed >= 2) break;
      continue;
    }
    minutes += m;
    runs += 1;
  }
  return { minutes, runs, of: ids.length };
}

const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** #30: the summary's Actions minutes line. A summary written before #30 has none. */
function actionsLine(actions) {
  if (actions === undefined) return [];
  if (!actions || !actions.runs) return ["", "Actions minutes billed for these runs: not reported."];
  const part = actions.runs < actions.of ? `, from ${actions.runs} of ${actions.of} runs (the timing of the rest could not be read)` : "";
  return ["", `Actions minutes billed for these runs: ${actions.minutes}${part}.`];
}

export function renderLog({ rows, summary }) {
  const tok = (u) => (u && u.input != null ? `${fmt(u.input)} / ${fmt(u.output)}` : "not reported");
  const usd = (c) => (c != null ? `$${c.toFixed(2)}` : "not reported");
  const out = [LOG_MARKER, "## Factory log", "", "| # | Phase | Attempt | Result | Minutes | Model | Turns | Tokens in / out | Cost | Run |", "|---|---|---|---|---|---|---|---|---|---|"];
  rows.forEach((r, i) => {
    const phase = r.slice ? `${r.phase} (slice ${r.slice})` : r.phase;
    // #34: denied tool calls cost turns, so the row shows them beside the turns.
    const turns = `${r.usage?.turns ?? "not reported"}${r.usage?.denials ? ` (${r.usage.denials} denied)` : ""}`;
    out.push(`| ${i + 1} | ${phase} | ${r.attempt} | ${r.ok ? "ok" : "failed"} | ${Math.round(r.minutes || 0)} | ${r.model ? `\`${r.model}\`` : "—"} | ${turns} | ${tok(r.usage)} | ${usd(r.usage?.cost)} | [run](${r.runUrl}) |`);
  });
  if (summary) {
    out.push("", "### Usage at merge", "", `${summary.runs} runs, ${summary.minutes} minutes in all.`, ...actionsLine(summary.actions), "", "| Phase | Runs | Minutes | Turns | Tokens in / out | Cost |", "|---|---|---|---|---|---|");
    for (const [phase, p] of Object.entries(summary.perPhase)) {
      out.push(`| ${phase} | ${p.runs} | ${Math.round(p.minutes)} | ${p.reported ? p.turns : "not reported"} | ${p.tokens ? `${fmt(p.input)} / ${fmt(p.output)}` : "not reported"} | ${p.costed ? `$${p.cost.toFixed(2)}` : "not reported"} |`);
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

/** #30: one run's timing, from the run timing API. Read only at merge, once per run. */
const runTiming = (id) => ghJson(["api", `repos/{owner}/{repo}/actions/runs/${id}/timing`]);

/** At merge: add the usage summary to the log comment. */
export function finishLog(n, { api = ghJson, run = gh, timing = runTiming } = {}) {
  const existing = findLog(n, api);
  if (!existing) return;
  const data = parseLog(existing.body);
  data.summary = { ...summarize(data.rows), actions: actionsMinutes(data.rows, timing) };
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
