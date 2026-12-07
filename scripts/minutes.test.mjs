// node --test "scripts/**/*.test.mjs"  (#30: a warning before the account's Actions minutes run out)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, loadConfig, validateConfig } from "./config.mjs";
import { LABELS } from "./lib.mjs";
import { pickNext } from "./next-story.mjs";
import { billingPath, checkMinutes, decideMinutes, fetchUsage, holdsPicker, MINUTES_LABEL, MINUTES_MARKER, MINUTES_TITLE, postWarning, readUsage, renderWarning } from "./minutes.mjs";

const BOT = "test-factory[bot]";
const fixture = (f) => JSON.parse(readFileSync(new URL(`./fixtures/minutes/${f}`, import.meta.url), "utf8"));
const NOW = new Date("2026-11-29T12:38:00Z");

/** A fake repo: issues and comments, with every write recorded. Paths are the ones `gh api` would get. */
function fakeRepo({ issues = [], comments = {} } = {}) {
  const writes = [];
  const api = (args) => {
    const path = args[1];
    if (/\/issues\?/.test(path)) return issues;
    const m = /\/issues\/(\d+)\/comments/.exec(path);
    if (m) return /page=1\b/.test(path) ? comments[m[1]] || [] : [];
    throw new Error(`unexpected read ${path}`);
  };
  const run = (args) => {
    const field = (k) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
    writes.push({ method: args[2], path: args[3], body: field("body"), title: field("title"), state: field("state"), args });
    if (args[1] === "graphql") return "{}";
    const [, method, path] = args.slice(1);
    if (method === "POST" && /\/issues$/.test(path)) {
      const issue = { number: 900 + issues.length, node_id: "I_1", title: field("title"), state: "open", user: { login: BOT }, labels: [{ name: MINUTES_LABEL }] };
      issues.push(issue);
      return JSON.stringify(issue);
    }
    const c = /\/issues\/(\d+)\/comments$/.exec(path);
    if (method === "POST" && c) (comments[c[1]] ||= []).push({ id: 50 + writes.length, user: { login: BOT }, body: field("body") });
    const p = /\/issues\/comments\/(\d+)$/.exec(path);
    if (method === "PATCH" && p) Object.values(comments).flat().find((x) => String(x.id) === p[1]).body = field("body");
    return "{}";
  };
  return { issues, comments, writes, api, run };
}

/** Run the whole check with stand-ins; `usage` is the billing response, or an Error to throw. */
function check({ config = {}, usage = fixture("usage.json"), token = "t", repo = fakeRepo(), setSwitch, warnOnly } = {}) {
  const lines = [];
  const billing = [];
  const switched = [];
  const result = checkMinutes({
    config: { ...DEFAULTS, minutesIncluded: 3000, ...config },
    owner: "the-owner",
    ownerType: "User",
    token,
    warnOnly,
    bot: BOT,
    now: NOW,
    api: repo.api,
    run: repo.run,
    billingApi: (path) => {
      billing.push(path);
      if (usage instanceof Error) throw usage;
      return usage;
    },
    setSwitch: setSwitch || (() => switched.push(true)),
    log: (l) => lines.push(l),
  });
  return { ...result, lines, billing, switched, repo };
}

test("config: minutesWarnPercent is 80 unless set; minutesIncluded is 0 (no check) and the pause switch is off", () => {
  const d = loadConfig({ text: null });
  assert.equal(d.minutesWarnPercent, 80);
  assert.equal(d.minutesIncluded, 0);
  assert.equal(d.minutesPauseSwitch, false);
  assert.equal(loadConfig({ text: JSON.stringify({ minutesWarnPercent: 5, minutesIncluded: 2000, minutesPauseSwitch: true }) }).minutesWarnPercent, 5);
  for (const bad of [0, 101, -1, 2.5, "80", null]) assert.deepEqual(validateConfig({ minutesWarnPercent: bad }), ["minutesWarnPercent must be a whole number from 1 to 100"], JSON.stringify(bad));
  for (const bad of [-1, 2.5, "3000", null]) assert.deepEqual(validateConfig({ minutesIncluded: bad }), ["minutesIncluded must be a whole number of minutes, 0 or more (0 means no check)"], JSON.stringify(bad));
  assert.deepEqual(validateConfig({ minutesPauseSwitch: "yes" }), ["minutesPauseSwitch must be true or false"]);
});

test("the billing call: the user's or the organization's usage report for the current month (UTC)", () => {
  assert.equal(billingPath({ owner: "the-owner", ownerType: "User", now: NOW }), "users/the-owner/settings/billing/usage?year=2026&month=11");
  assert.equal(billingPath({ owner: "an-org", ownerType: "Organization", now: new Date("2027-01-01T00:00:01Z") }), "organizations/an-org/settings/billing/usage?year=2027&month=1");
  // No owner type (a schedule event's payload may not carry one): the user route; a wrong guess is a failed read, not a pause.
  assert.match(billingPath({ owner: "x", now: NOW }), /^users\/x\//);
});

test("readUsage: Actions minutes are added up; storage and other products are left out; a net charge means paid minutes", () => {
  assert.deepEqual(readUsage(fixture("usage.json")), { used: 2400, paid: false });
  assert.deepEqual(readUsage(fixture("usage-paid.json")), { used: 3500, paid: true });
  assert.deepEqual(readUsage({ usageItems: [] }), { used: 0, paid: false });
});

test("readUsage: a response it doesn't understand is no reading", () => {
  for (const bad of [null, undefined, "", [], {}, { usageItems: null }, { usageItems: "x" }, { total_minutes_used: 2900 }, { message: "Not Found" }]) {
    assert.equal(readUsage(bad), null, JSON.stringify(bad));
  }
  // One item with a quantity that isn't a number spoils the whole reading: a part count would look low.
  assert.equal(readUsage({ usageItems: [{ product: "Actions", unitType: "minutes", quantity: "many" }] }), null);
  assert.equal(readUsage({ usageItems: [{ product: "Actions", unitType: "minutes", quantity: -5 }] }), null);
  assert.equal(readUsage({ usageItems: [{ product: "Actions", unitType: "minutes" }] }), null);
});

test("decideMinutes: under the level does nothing; at and over it warn and hold the picker", () => {
  const at = (used, over = {}) => decideMinutes({ reading: { used, paid: false }, included: 3000, warnPercent: 80, ...over });
  assert.deepEqual(at(2399), { warn: false, hold: false, percent: 79, why: "2399 of 3000 included minutes used (79%), under the 80% level" });
  assert.equal(at(2400).warn, true);
  assert.equal(at(2400).hold, true);
  assert.equal(at(2400).percent, 80);
  assert.equal(at(2401).hold, true);
  assert.equal(at(9000).hold, true);
  assert.equal(at(9000).percent, 300);
  assert.equal(at(0).warn, false);
  assert.equal(at(30, { warnPercent: 1 }).hold, true);
});

test("decideMinutes: a wrong or missing reading never warns or holds", () => {
  const none = (input, label) => {
    const d = decideMinutes({ warnPercent: 80, included: 3000, reading: { used: 2900, paid: false }, ...input });
    assert.equal(d.warn, false, label);
    assert.equal(d.hold, false, label);
    assert.ok(d.why, label);
  };
  none({ reading: null }, "no reading");
  none({ reading: {} }, "no used count");
  none({ reading: { used: NaN, paid: false } }, "NaN");
  none({ reading: { used: -1, paid: false } }, "negative");
  none({ reading: { used: "2900", paid: false } }, "a string");
  none({ included: 0 }, "zero included minutes");
  none({ included: undefined }, "no included minutes");
  none({ included: Infinity }, "unlimited minutes");
  none({ included: -3000 }, "negative included");
  none({ warnPercent: undefined }, "no level");
  none({ warnPercent: 0 }, "level 0");
});

test("decideMinutes: an account that pays for extra minutes is warned, not held (the spending limit can't be read)", () => {
  const d = decideMinutes({ reading: { used: 3500, paid: true }, included: 3000, warnPercent: 80 });
  assert.equal(d.warn, true);
  assert.equal(d.hold, false);
});

test("fetchUsage: a token without permission is one reason, not a throw", () => {
  const denied = Object.assign(new Error("Command failed: gh api users/the-owner/settings/billing/usage"), { stderr: "gh: Resource not accessible by personal access token (HTTP 403)\nmore\n" });
  const r = fetchUsage({ owner: "the-owner", ownerType: "User", now: NOW, billingApi: () => { throw denied; } });
  assert.equal(r.reading, null);
  assert.equal(r.error, "gh: Resource not accessible by personal access token (HTTP 403)");
  assert.equal(fetchUsage({ owner: "o", now: NOW, billingApi: () => ({ nope: 1 }) }).error, "the response has no usageItems list");
  assert.deepEqual(fetchUsage({ owner: "o", now: NOW, billingApi: () => fixture("usage.json") }), { reading: { used: 2400, paid: false }, error: "" });
});

test("checkMinutes: under the level posts nothing and holds nothing", () => {
  const r = check({ config: { minutesIncluded: 4000 } });
  assert.equal(r.hold, false);
  assert.deepEqual(r.repo.writes, []);
  assert.deepEqual(r.billing, ["users/the-owner/settings/billing/usage?year=2026&month=11"]);
  assert.equal(r.lines.length, 1);
});

test("checkMinutes: at the level it opens the Actions minutes issue with one comment, and holds the picker", () => {
  const r = check();
  assert.equal(r.hold, true);
  const posts = r.repo.writes.filter((w) => w.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(posts[0].title, MINUTES_TITLE);
  assert.ok(posts[0].args.includes(`labels[]=${MINUTES_LABEL}`));
  const [c] = r.repo.comments[900];
  assert.ok(c.body.startsWith(MINUTES_MARKER));
  assert.match(c.body, /2,400 of 3,000 included Actions minutes are used \(80%\)/);
  assert.match(c.body, /not picking new stories/);
  assert.match(c.body, /Jobs aren't starting/);
  // The switch is opt-in: nothing sets FACTORY_PAUSED by default.
  assert.deepEqual(r.switched, []);
});

test("checkMinutes: a second run over the level edits the same comment; no second issue or comment", () => {
  const repo = fakeRepo();
  check({ repo });
  const r = check({ repo, usage: fixture("usage-paid.json"), config: { minutesIncluded: 5000, minutesWarnPercent: 50 } });
  assert.equal(repo.issues.length, 1);
  assert.equal(repo.comments[900].length, 1);
  assert.match(repo.comments[900][0].body, /3,500 of 5,000 included Actions minutes are used \(70%\)/);
  assert.deepEqual(r.repo.writes.filter((w) => w.method === "POST").length, 2);
  assert.equal(r.repo.writes.at(-1).method, "PATCH");
});

test("checkMinutes: only the factory App's issue and comment count; someone else's look-alikes are left alone", () => {
  const repo = fakeRepo({
    issues: [{ number: 7, title: MINUTES_TITLE, state: "open", user: { login: "stranger" }, labels: [{ name: MINUTES_LABEL }] }],
    comments: { 7: [{ id: 1, user: { login: "stranger" }, body: `${MINUTES_MARKER}\nfake` }] },
  });
  check({ repo });
  assert.equal(repo.issues.length, 2);
  assert.equal(repo.comments[7][0].body, `${MINUTES_MARKER}\nfake`);
  assert.equal(repo.comments[901].length, 1);
  // A stranger's comment on the App's own issue is not the one to edit either.
  const own = fakeRepo({
    issues: [{ number: 8, title: MINUTES_TITLE, state: "open", user: { login: BOT } }, { number: 9, title: MINUTES_TITLE, state: "open", user: { login: BOT }, pull_request: {} }],
    comments: { 8: [{ id: 1, user: { login: "stranger" }, body: `${MINUTES_MARKER}\nfake` }] },
  });
  check({ repo: own });
  assert.equal(own.issues.length, 2);
  assert.equal(own.comments[8][0].body, `${MINUTES_MARKER}\nfake`);
  assert.equal(own.comments[8].length, 2);
  assert.equal(own.comments[8][1].user.login, BOT);
});

test("postWarning: a closed Actions minutes issue is opened again only when the warning is new", () => {
  const key = (k) => `${MINUTES_MARKER}\n<!-- factory-minutes-key: ${k} -->\n`;
  const closed = (body) => fakeRepo({ issues: [{ number: 8, title: MINUTES_TITLE, state: "closed", user: { login: BOT } }], comments: { 8: [{ id: 3, user: { login: BOT }, body }] } });
  const states = (repo) => repo.writes.map((w) => [w.method, w.path, w.state]);
  const edit = ["PATCH", "repos/{owner}/{repo}/issues/comments/3", undefined];
  const reopen = ["PATCH", "repos/{owner}/{repo}/issues/8", "open"];
  // The owner read it and closed it; the same warning on the next route run edits the comment and notifies nobody.
  const same = closed(`${key("2026-11 hold")}old`);
  postWarning(`${key("2026-11 hold")}new`, { api: same.api, run: same.run, bot: BOT });
  assert.deepEqual(states(same), [edit]);
  assert.equal(same.comments[8][0].body, `${key("2026-11 hold")}new`);
  // A new month, or a change in what is held, is news: the issue opens again.
  for (const next of ["2026-12 hold", "2026-11 switch"]) {
    const repo = closed(`${key("2026-11 hold")}old`);
    postWarning(`${key(next)}new`, { api: repo.api, run: repo.run, bot: BOT });
    assert.deepEqual(states(repo), [reopen, edit], next);
  }
  // A closed issue whose comment is gone, or has no key (written before the key existed), opens again.
  const bare = closed(`${MINUTES_MARKER}\nold`);
  postWarning(`${key("2026-11 hold")}new`, { api: bare.api, run: bare.run, bot: BOT });
  assert.deepEqual(states(bare), [reopen, edit]);
  // With no bot login nothing can be told apart, so nothing is written.
  assert.throws(() => postWarning("x", { api: same.api, run: same.run, bot: "" }), /bot login/);
});

test("checkMinutes: the owner can close the warning; later checks in the same month and state don't reopen it", () => {
  const repo = fakeRepo();
  check({ repo });
  repo.issues[0].state = "closed";
  repo.writes.length = 0;
  check({ repo });
  assert.ok(!repo.writes.some((w) => w.state === "open"), JSON.stringify(repo.writes.map((w) => [w.method, w.path])));
  assert.equal(repo.writes.filter((w) => w.method === "PATCH").length, 1);
});

test("checkMinutes: the label exists before the issue is opened with it, so the next check finds the issue", () => {
  const r = check();
  const label = r.repo.writes.findIndex((w) => w.args[0] === "label" && w.args[1] === "create" && w.args[2] === MINUTES_LABEL);
  const issue = r.repo.writes.findIndex((w) => w.method === "POST" && /\/issues$/.test(w.path));
  assert.ok(label >= 0 && label < issue);
});

test("checkMinutes: warn-only (the canary) warns but never sets the pause switch", () => {
  const r = check({ config: { minutesPauseSwitch: true }, warnOnly: true });
  assert.deepEqual(r.switched, []);
  assert.equal(r.repo.comments[900].length, 1);
  assert.doesNotMatch(r.repo.comments[900][0].body, /gh variable delete/);
});

test("checkMinutes: a billing call the token may not make logs one line, holds nothing and doesn't throw", () => {
  const denied = Object.assign(new Error("Command failed: gh api …"), { stderr: "gh: Resource not accessible by integration (HTTP 403)\n" });
  const r = check({ usage: denied });
  assert.equal(r.hold, false);
  assert.deepEqual(r.repo.writes, []);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /^minutes: can't read the account's Actions usage \(gh: Resource not accessible by integration \(HTTP 403\)\); nothing is paused/);
});

test("checkMinutes: nothing that could be a wrong reading holds the factory", () => {
  const quiet = (opts, label, calls = 1) => {
    const r = check(opts);
    assert.equal(r.hold, false, label);
    assert.deepEqual(r.repo.writes, [], label);
    assert.deepEqual(r.switched, [], label);
    assert.equal(r.lines.length, 1, label);
    assert.equal(r.billing.length, calls, label);
  };
  quiet({ usage: new Error("HTTP 500") }, "API error");
  quiet({ usage: { usageItems: [{ product: "Actions", unitType: "minutes" }] } }, "missing field");
  quiet({ usage: {} }, "no usageItems");
  quiet({ usage: null }, "empty answer");
  // No quota set (the default), or one that can't be a quota: the API isn't even asked.
  quiet({ config: { minutesIncluded: 0 } }, "zero included minutes", 0);
  quiet({ config: { minutesIncluded: Infinity } }, "unlimited minutes", 0);
  quiet({ token: "" }, "no billing token", 0);
  // Paid minutes: the owner is told, and nothing is held or paused, even with the switch opted in.
  const paid = check({ usage: fixture("usage-paid.json"), config: { minutesPauseSwitch: true } });
  assert.equal(paid.hold, false);
  assert.deepEqual(paid.switched, []);
  assert.match(paid.repo.comments[900][0].body, /paying for minutes beyond the included ones/);
  assert.doesNotMatch(paid.repo.comments[900][0].body, /not picking new stories/);
});

test("checkMinutes: a warning that can't be posted still holds the picker, with one line", () => {
  const repo = fakeRepo();
  const r = check({ repo: { ...repo, api: () => { throw new Error("HTTP 403"); } } });
  assert.equal(r.hold, true);
  assert.equal(r.lines.length, 2);
  assert.match(r.lines[1], /^minutes: the warning was not posted/);
});

test("checkMinutes: with minutesPauseSwitch the pause switch is set too; a token that can't set it is one line", () => {
  const on = check({ config: { minutesPauseSwitch: true } });
  assert.equal(on.hold, true);
  assert.deepEqual(on.switched, [true]);
  assert.match(on.repo.comments[900][0].body, /gh variable delete FACTORY_PAUSED/);
  const denied = check({ config: { minutesPauseSwitch: true }, setSwitch: () => { throw Object.assign(new Error("x"), { stderr: "HTTP 403: Resource not accessible\n" }); } });
  assert.equal(denied.hold, true);
  assert.ok(denied.lines.some((l) => /^minutes: the pause switch was not set \(HTTP 403: Resource not accessible\)/.test(l)));
  assert.doesNotMatch(denied.repo.comments[900][0].body, /gh variable delete/);
  assert.match(denied.repo.comments[900][0].body, /not picking new stories/);
});

test("renderWarning names the month, the level and when it was checked", () => {
  const body = renderWarning({ used: 2450, included: 3000, percent: 81, warnPercent: 80, hold: true, paid: false, switched: false, now: NOW });
  assert.ok(body.startsWith(`${MINUTES_MARKER}\n`));
  assert.match(body, /in 2026-11/);
  assert.match(body, /`minutesWarnPercent`/);
  assert.match(body, /2026-11-29T12:38:00\.000Z/);
});

test("the label for the Actions minutes issue is one of the factory's labels", () => {
  assert.ok(LABELS[MINUTES_LABEL]);
});

test("the picker never takes the Actions minutes issue for a story, even labeled ready", () => {
  const issue = (number, labels) => ({ number, body: "", labels: labels.map((name) => ({ name })) });
  assert.equal(pickNext([issue(3, ["ready", MINUTES_LABEL])], () => true).issue, null);
  assert.equal(pickNext([issue(3, ["ready", MINUTES_LABEL]), issue(4, ["ready"])], () => true).issue, 4);
});

// ---- the command line and the picker ----

const CLI = new URL("./minutes.mjs", import.meta.url).pathname;

function stubGh(script = "echo '[]'") {
  const dir = mkdtempSync(join(tmpdir(), "minutes-"));
  const log = join(dir, "gh.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\n${script}\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const out = join(dir, "out");
  writeFileSync(out, "");
  return { dir, out, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []) };
}

function cli(env, script, config = JSON.stringify({ minutesIncluded: 3000 })) {
  const gh = stubGh(script);
  writeFileSync(join(gh.dir, "event.json"), JSON.stringify({ repository: { owner: { login: "the-owner", type: "User" } } }));
  // Outside a git repo the config is read from the working tree.
  mkdirSync(join(gh.dir, ".github"));
  writeFileSync(join(gh.dir, ".github/factory.config.json"), config);
  const stdout = execFileSync(process.execPath, [CLI], {
    cwd: gh.dir,
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: BOT, GITHUB_EVENT_PATH: join(gh.dir, "event.json"), GITHUB_OUTPUT: gh.out, ...env },
    encoding: "utf8",
    stdio: "pipe",
  });
  return { stdout, out: readFileSync(gh.out, "utf8"), calls: gh.calls() };
}

test("minutes.mjs: with no billing token it logs one line, calls nothing, and the job goes on", () => {
  const r = cli({});
  assert.deepEqual(r.calls, []);
  assert.match(r.out, /^hold=false$/m);
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.match(r.stdout, /FACTORY_BILLING_TOKEN/);
});

test("minutes.mjs: a billing call refused for lack of permission exits 0 with one line and hold=false", () => {
  const r = cli({ FACTORY_BILLING_TOKEN: "t" }, 'echo "gh: Resource not accessible by personal access token (HTTP 403)" >&2\nexit 1');
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0], /^api .*users\/the-owner\/settings\/billing\/usage\?year=\d{4}&month=\d+$/);
  assert.match(r.out, /^hold=false$/m);
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.match(r.stdout, /can't read the account's Actions usage \(gh: Resource not accessible by personal access token \(HTTP 403\)\)/);
});

test("minutes.mjs: a broken config doesn't fail the step either", () => {
  const gh = stubGh();
  mkdirSync(join(gh.dir, ".github"));
  writeFileSync(join(gh.dir, ".github/factory.config.json"), "{");
  const stdout = execFileSync(process.execPath, [CLI], { cwd: gh.dir, env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_OUTPUT: gh.out, FACTORY_BILLING_TOKEN: "t" }, encoding: "utf8", stdio: "pipe" });
  assert.match(stdout, /^minutes: not checked/);
  assert.match(readFileSync(gh.out, "utf8"), /^hold=false$/m);
  assert.deepEqual(gh.calls(), []);
});

test("minutes.mjs: FACTORY_MINUTES_WARN_ONLY keeps the billing token away from the pause switch", () => {
  const usage = JSON.stringify({ usageItems: [{ product: "Actions", unitType: "minutes", quantity: 2900, netAmount: 0 }] });
  const script = `case "$*" in *settings/billing/usage*) echo '${usage}';; *) echo '[]';; esac`;
  const config = JSON.stringify({ minutesIncluded: 3000, minutesPauseSwitch: true });
  const on = cli({ FACTORY_BILLING_TOKEN: "t" }, script, config);
  assert.ok(on.calls.some((c) => c.startsWith("variable set FACTORY_PAUSED")), on.calls.join("\n"));
  assert.match(on.out, /^hold=true$/m);
  const warnOnly = cli({ FACTORY_BILLING_TOKEN: "t", FACTORY_MINUTES_WARN_ONLY: "true" }, script, config);
  assert.ok(!warnOnly.calls.some((c) => c.startsWith("variable set")), warnOnly.calls.join("\n"));
  assert.ok(warnOnly.calls.some((c) => /settings\/billing\/usage/.test(c)));
});

function route(env = {}) {
  const gh = stubGh();
  const event = join(gh.dir, "event.json");
  writeFileSync(event, JSON.stringify({ inputs: {}, sender: { login: "the-owner" }, repository: { owner: { login: "the-owner" } } }));
  const stdout = execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: BOT, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: gh.out, ...env },
    encoding: "utf8",
    stdio: "pipe",
  });
  return { stdout, out: readFileSync(gh.out, "utf8"), calls: gh.calls() };
}

test("route: while the minutes check holds, the picker picks no story and doesn't read the queue", () => {
  assert.equal(holdsPicker({ FACTORY_MINUTES_HOLD: "true" }), true);
  for (const v of [undefined, "", "false", "1", "yes"]) assert.equal(holdsPicker({ FACTORY_MINUTES_HOLD: v }), false, String(v));
  const held = route({ FACTORY_MINUTES_HOLD: "true" });
  assert.ok(!held.calls.some((c) => c.startsWith("issue list")), held.calls.join("\n"));
  assert.match(held.out, /^issue=$/m);
  assert.match(held.stdout, /Actions minutes/);
  // Without the hold the same event reads the queue.
  const free = route();
  assert.ok(free.calls.some((c) => c.startsWith("issue list")));
});

test("route: a hold doesn't stop a phase of a story already started", () => {
  const gh = stubGh();
  const event = join(gh.dir, "event.json");
  writeFileSync(event, JSON.stringify({ inputs: { issue: "12", phase: "implement", slice: "3", attempt: "2" }, sender: { login: "the-owner" }, repository: { owner: { login: "the-owner" } } }));
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: BOT, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: gh.out, FACTORY_MINUTES_HOLD: "true" },
    stdio: "pipe",
  });
  const out = readFileSync(gh.out, "utf8");
  assert.match(out, /^issue=12$/m);
  assert.match(out, /^slice=3$/m);
  assert.match(out, /^attempt=2$/m);
});

// ---- the workflows ----

const workflow = (f) => readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8");
const steps = (yml, job) => {
  const body = yml.slice(yml.indexOf(`\n  ${job}:\n`));
  return body.split(/\n(?= {2}[a-z][\w-]*:\n)/)[1].split(/\n(?= {6}- )/).slice(1);
};

test("workflows: every route job and the canary check the minutes before the picker or the canaries run", () => {
  for (const [file, job, after] of [["factory.yml", "route", "scripts/route.mjs"], ["canary.yml", "canary", "scripts/canary.mjs"]]) {
    const yml = workflow(file);
    const all = steps(yml, job);
    const at = all.findIndex((s) => s.includes('"$FACTORY_NODE" "$FACTORY_DIR/scripts/minutes.mjs"'));
    const next = all.findIndex((s) => s.includes(`"$FACTORY_DIR/${after}"`));
    assert.ok(at > 0, `${file}: no minutes step`);
    assert.ok(at < next, `${file}: the minutes step comes before ${after}`);
    const step = all[at];
    // It can never fail the job, and the billing token goes to this step only.
    assert.match(step, /\n\s+continue-on-error: true/, file);
    assert.match(step, /\n\s+if: steps\.pause\.outputs\.paused != 'true'/, file);
    assert.match(step, /FACTORY_BILLING_TOKEN: \$\{\{ secrets\.FACTORY_BILLING_TOKEN \}\}/, file);
    assert.match(step, /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/, file);
    assert.equal(yml.match(/secrets\.FACTORY_BILLING_TOKEN/g).length, 1, `${file}: the billing token is used in one step`);
    // The secret is optional: a project that doesn't set it changes nothing.
    assert.match(yml, /\n {6}FACTORY_BILLING_TOKEN:\n(?: {8}#.*\n)* {8}required: false\n/, file);
  }
  // The canary only warns: its step asks for warn-only, and the route job's doesn't.
  const minutesStep = (file, job) => steps(workflow(file), job).find((s) => s.includes("scripts/minutes.mjs"));
  assert.match(minutesStep("canary.yml", "canary"), /\n\s+FACTORY_MINUTES_WARN_ONLY: "true"\n/);
  assert.doesNotMatch(minutesStep("factory.yml", "route"), /FACTORY_MINUTES_WARN_ONLY/);
  const routeSteps = steps(workflow("factory.yml"), "route");
  const picker = routeSteps.find((s) => s.includes('"$FACTORY_DIR/scripts/route.mjs"'));
  assert.match(picker, /FACTORY_MINUTES_HOLD: \$\{\{ steps\.minutes\.outputs\.hold \}\}/);
});

test("workflows: no App token asks for a permission the App didn't already need", () => {
  for (const file of ["factory.yml", "canary.yml", "reconcile.yml"]) {
    const asked = new Set([...workflow(file).matchAll(/permission-([a-z-]+):/g)].map((m) => m[1]));
    for (const p of asked) assert.ok(["actions", "contents", "issues", "pull-requests", "workflows"].includes(p), `${file}: permission-${p}`);
  }
  // The route job reads run timings for the usage summary at merge; the App already has Actions.
  const mint = steps(workflow("factory.yml"), "route").find((s) => s.includes("name: Mint the factory App token"));
  assert.match(mint, /permission-actions: read/);
});

test("docs: the runbook's Jobs aren't starting entry, and the minutes settings in the README and security notes", () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const runbook = read("docs/runbook.md");
  const entry = runbook.slice(runbook.indexOf("## Jobs aren't starting"));
  assert.ok(runbook.includes("## Jobs aren't starting"));
  const section = entry.slice(0, entry.indexOf("\n## ", 5));
  assert.match(section, /The job was not started because recent account payments have failed or your spending limit needs to be increased/);
  assert.match(section, /Billing and licensing/);
  assert.match(section, /gh workflow run factory\.yml -f issue=<n> -f phase=<phase> -f slice=<k> -f attempt=<next attempt>/);
  assert.match(section, /Last phase start/);
  for (const key of ["minutesWarnPercent", "minutesIncluded", "minutesPauseSwitch", "FACTORY_BILLING_TOKEN"]) {
    assert.ok(read("README.md").includes(key), `README: ${key}`);
  }
  for (const doc of ["docs/security.md", "docs/factory.md"]) assert.ok(read(doc).includes("FACTORY_BILLING_TOKEN"), doc);
  assert.match(read("docs/security.md"), /Variables/);
});
