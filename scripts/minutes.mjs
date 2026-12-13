#!/usr/bin/env node
// The minutes check (#30). On 2026-11-29 a project's jobs stopped starting when its account ran out of
// Actions minutes, and nothing could report it because nothing ran. This runs at the start of every
// route job and on the weekly canary. At `minutesWarnPercent` of the account's included minutes it
// posts one warning (an "Actions minutes" issue with one comment, edited in place) and tells the
// picker to start no new story.
//   node "$FACTORY_DIR/scripts/minutes.mjs"   -> appends hold=true|false to $GITHUB_OUTPUT; always exits 0
// Every doubt goes the other way: no token, no quota in the config, a refused or odd answer, or an
// account that pays for extra minutes is one log line and no hold. A wrong reading must not stop work.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.mjs";
import { FACTORY_BOT, gh, ghJson, issueComments, LABELS, setOutput } from "./lib.mjs";

export const MINUTES_MARKER = "<!-- factory-minutes -->";
export const MINUTES_TITLE = "Actions minutes";
export const MINUTES_LABEL = "factory-minutes";

// ---- The billing API. UNVERIFIED: GitHub's docs could not be reached when this was written or reviewed. ----
// The route and the answer's shape are the usage report of GitHub's current billing platform as
// remembered (https://docs.github.com/en/rest/billing/usage). A web search at review agreed on the two
// routes and on the names `usageItems`, `unitType` and `netAmount`; nobody has read the page itself or
// run the call. A wrong guess is harmless: a wrong route fails the read, and an answer without
// `usageItems`, or with other field names, gives no reading or a count of 0. Each is one log line, no
// warning and no hold. Only these two functions know the API.

/** The usage report for the owner's account, this month (UTC). */
export function billingPath({ owner, ownerType = "User", now = new Date() }) {
  const account = ownerType === "Organization" ? `organizations/${owner}` : `users/${owner}`;
  return `${account}/settings/billing/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`;
}

/**
 * { used, paid } from a usage report, or null when it isn't one. `used` adds up the minutes of every
 * Actions item (runner minutes count once each; larger and non-Linux runners are not weighted).
 * `paid` is true when any of them has a net charge: the account pays for minutes beyond the included ones.
 */
export function readUsage(response) {
  if (!response || !Array.isArray(response.usageItems)) return null;
  let used = 0;
  let paid = false;
  for (const item of response.usageItems) {
    if (!item || String(item.product || "").toLowerCase() !== "actions" || !/^minutes?$/i.test(String(item.unitType || ""))) continue;
    // A part count would read low and look safe, so one bad item means no reading at all.
    if (typeof item.quantity !== "number" || !Number.isFinite(item.quantity) || item.quantity < 0) return null;
    used += item.quantity;
    if (typeof item.netAmount === "number" && item.netAmount > 0) paid = true;
  }
  return { used: Math.round(used), paid };
}

// ---- End of the billing API ----

const firstLine = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0].slice(0, 200);

/** { reading, error }: the account's usage, or why it couldn't be read. Never throws. */
export function fetchUsage({ owner, ownerType, now, billingApi }) {
  let response;
  try {
    response = billingApi(billingPath({ owner, ownerType, now }));
  } catch (e) {
    return { reading: null, error: firstLine(e) };
  }
  const reading = readUsage(response);
  return reading ? { reading, error: "" } : { reading: null, error: "the response has no usageItems list" };
}

/**
 * What to do with a reading: { warn, hold, percent, why }. Warn at or over the level. Hold the picker
 * too, unless the account pays for extra minutes: then jobs keep starting until its spending limit,
 * which the factory can't read. Anything that isn't a plain count against a plain quota does nothing.
 */
export function decideMinutes({ reading, included, warnPercent }) {
  const none = (why) => ({ warn: false, hold: false, percent: null, why });
  if (!reading || typeof reading.used !== "number" || !Number.isFinite(reading.used) || reading.used < 0) return none("no usable reading of the minutes used");
  if (!Number.isInteger(included) || included <= 0) return none("`minutesIncluded` is not set, so there is no quota to compare with");
  if (!Number.isInteger(warnPercent) || warnPercent < 1 || warnPercent > 100) return none("`minutesWarnPercent` is not a percent from 1 to 100");
  const percent = Math.floor((reading.used * 100) / included);
  const count = `${reading.used} of ${included} included minutes used (${percent}%)`;
  if (reading.used * 100 < included * warnPercent) return { warn: false, hold: false, percent, why: `${count}, under the ${warnPercent}% level` };
  if (reading.paid) return { warn: true, hold: false, percent, why: `${count}, at or over the ${warnPercent}% level; the account pays for extra minutes, so nothing is held` };
  return { warn: true, hold: true, percent, why: `${count}, at or over the ${warnPercent}% level; the picker starts no new story` };
}

const n = (x) => x.toLocaleString("en-US");

const KEY_OPEN = "<!-- factory-minutes-key: ";
/** The key line of a warning comment (month and state), or "" when it has none. */
const keyOf = (body) => new RegExp(`^${KEY_OPEN}(.*?) -->$`, "m").exec(body || "")?.[1] ?? "";

/** The warning comment. */
export function renderWarning({ used, included, percent, warnPercent, hold, paid, switched, now = new Date() }) {
  const month = now.toISOString().slice(0, 7);
  // What makes a warning news: the month and what is held. postWarning opens a closed issue again only when this changes.
  const key = `${month} ${switched ? "switch" : hold ? "hold" : "warn"}`;
  const state = switched
    ? "The factory set the pause switch (`FACTORY_PAUSED`), so no factory job does anything. When you have dealt with it, resume with `gh variable delete FACTORY_PAUSED`."
    : hold
      ? "The factory is not picking new stories. Stories already in progress carry on; a story that ran ahead and is parked waits. It picks again at the first factory run after usage is back under the level (the count starts again each month) or after you raise `minutesWarnPercent` or `minutesIncluded` in `.github/factory.config.json`. If nothing starts a run by then, run the factory workflow by hand with no inputs."
      : paid
        ? "The account is paying for minutes beyond the included ones, so jobs keep starting until its spending limit is reached. The factory can't read that limit, so it still picks new stories."
        : "The factory still picks new stories.";
  return [
    MINUTES_MARKER,
    `${KEY_OPEN}${key} -->`,
    `**${n(used)} of ${n(included)} included Actions minutes are used (${percent}%)** in ${month}. That is at or over the warning level of ${warnPercent}% (\`minutesWarnPercent\`).`,
    "",
    state,
    "",
    "If jobs stop starting, see \"Jobs aren't starting\" in the factory's `docs/runbook.md`.",
    "",
    `Checked ${now.toISOString()}. The factory edits this comment each time it checks while usage is at or over the level.`,
  ].join("\n");
}

const ISSUE_BODY =
  "The factory warns here when the account's GitHub Actions minutes are nearly used up (factory issue #30). It keeps one comment below and edits it in place. Close this issue when you have read it; the factory opens it again when there is news: a new month, or a change in what it holds.";

const byBot = (x, bot) => (x.user?.login || "").toLowerCase() === bot.toLowerCase();

/**
 * Post the warning, or edit the one already there. Issues are public, so only an issue and a comment
 * the factory App wrote count as the existing ones; a look-alike from anyone else is left alone.
 */
export function postWarning(body, { api = ghJson, run = gh, bot = FACTORY_BOT } = {}) {
  if (!bot) throw new Error("no bot login, so the factory's own warning can't be told from anyone else's");
  const listed = api(["api", `repos/{owner}/{repo}/issues?labels=${MINUTES_LABEL}&state=all&per_page=100`]) || [];
  let issue = listed.filter((i) => !i.pull_request && i.title === MINUTES_TITLE && byBot(i, bot)).sort((a, b) => a.number - b.number)[0];
  const created = !issue;
  if (!issue) {
    try {
      // The issue is found again by its label. A label that didn't exist yet could be left off the new
      // issue, and then every check would open another one. route.mjs makes the labels only after this runs.
      const [color, description] = LABELS[MINUTES_LABEL];
      run(["label", "create", MINUTES_LABEL, "--color", color, "--description", description, "--force"]);
    } catch {
      // The label may be there already; the issue is still opened.
    }
    issue = JSON.parse(run(["api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", `title=${MINUTES_TITLE}`, "-f", `body=${ISSUE_BODY}`, "-f", `labels[]=${MINUTES_LABEL}`]));
    try {
      // Pinned, so it is the first thing on the issues page. GitHub allows three pinned issues; a fourth is refused.
      if (issue.node_id) run(["api", "graphql", "-f", "query=mutation($id: ID!) { pinIssue(input: { issueId: $id }) { clientMutationId } }", "-f", `id=${issue.node_id}`]);
    } catch {
      // Not pinned; the issue and its comment are still there.
    }
  }
  const existing = issueComments(issue.number, api).find((c) => byBot(c, bot) && (c.body || "").startsWith(MINUTES_MARKER));
  // Editing a comment notifies nobody; opening the issue again does. Every route run comes here while
  // usage is over the level, so a closed issue (the owner has read it) is opened again only for news:
  // another month, or a change in what is held.
  if (!created && issue.state === "closed" && !(existing && keyOf(existing.body) && keyOf(existing.body) === keyOf(body))) {
    run(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${issue.number}`, "-f", "state=open"]);
  }
  if (existing) run(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${existing.id}`, "-f", `body=${body}`]);
  else run(["api", "-X", "POST", `repos/{owner}/{repo}/issues/${issue.number}/comments`, "-f", `body=${body}`]);
}

/**
 * The whole check: { hold }. `billingApi(path)` reads with the billing token, `api`/`run` are the
 * App's `gh`, `setSwitch()` sets FACTORY_PAUSED. Never throws; each thing it can't do is one line.
 * `warnOnly` (the canary) never sets the switch: a pause there would leave the canary job waiting
 * hours for canaries that can't run, on an account that is nearly out of minutes.
 */
export function checkMinutes({ config, owner, ownerType, token, warnOnly = false, bot = FACTORY_BOT, now = new Date(), api = ghJson, run = gh, billingApi, setSwitch, log = console.log }) {
  const included = config.minutesIncluded;
  if (!Number.isInteger(included) || included <= 0) {
    log("minutes: not checked: `minutesIncluded` is not set in factory.config.json");
    return { hold: false };
  }
  if (!token) {
    log("minutes: not checked: the project has no FACTORY_BILLING_TOKEN secret");
    return { hold: false };
  }
  const { reading, error } = fetchUsage({ owner, ownerType, now, billingApi });
  if (!reading) {
    log(`minutes: can't read the account's Actions usage (${error}); nothing is paused`);
    return { hold: false };
  }
  const decision = decideMinutes({ reading, included, warnPercent: config.minutesWarnPercent });
  log(`minutes: ${decision.why}`);
  if (!decision.warn) return { hold: false };
  let switched = false;
  if (decision.hold && config.minutesPauseSwitch === true && !warnOnly) {
    try {
      setSwitch();
      switched = true;
    } catch (e) {
      log(`minutes: the pause switch was not set (${firstLine(e)}); the picker is still held for this run`);
    }
  }
  try {
    postWarning(renderWarning({ ...reading, included, percent: decision.percent, warnPercent: config.minutesWarnPercent, hold: decision.hold, switched, now }), { api, run, bot });
  } catch (e) {
    log(`minutes: the warning was not posted (${firstLine(e)})`);
  }
  return { hold: decision.hold };
}

/** Whether this run's minutes check told the picker to start nothing new (the route job's FACTORY_MINUTES_HOLD). */
export const holdsPicker = (env = process.env) => String(env.FACTORY_MINUTES_HOLD ?? "").trim() === "true";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let hold = false;
  try {
    const token = process.env.FACTORY_BILLING_TOKEN || "";
    const eventPath = process.env.GITHUB_EVENT_PATH;
    const event = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, "utf8")) : {};
    // The billing token is the owner's own, so it is used for these two calls only. No retries, and a
    // time limit: this runs before every route job. The report has an item per day, SKU and repository,
    // so a busy account's answer can pass Node's default 1 MiB buffer late in the month.
    const asOwner = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_TOKEN: token } });
    ({ hold } = checkMinutes({
      config: loadConfig(),
      owner: process.env.GITHUB_REPOSITORY_OWNER || "",
      ownerType: event.repository?.owner?.type,
      token,
      warnOnly: String(process.env.FACTORY_MINUTES_WARN_ONLY ?? "").trim() === "true",
      billingApi: (path) => JSON.parse(asOwner(["api", "-H", "X-GitHub-Api-Version: 2022-11-28", path])),
      setSwitch: () => asOwner(["variable", "set", "FACTORY_PAUSED", "--body", "true"]),
    }));
  } catch (e) {
    console.log(`minutes: not checked: ${firstLine(e)}`);
  }
  setOutput("hold", hold);
}
