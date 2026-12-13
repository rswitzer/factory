#!/usr/bin/env node
// Deterministic QRSPI phase checks (ADR-011).
// Usage: node "$FACTORY_DIR"/scripts/check-phase.mjs <issue> <phase> [--base origin/main]
// Run from the root of the story branch checkout. Prints JSON and exits 1 on failure.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isOpenWorkflow } from "./allow-workflows.mjs";
import { loadConfig } from "./config.mjs";
import {
  BASE_BRANCH,
  PHASES,
  checkpointCommand,
  prOnlyHits,
  ghJson,
  parseCriteria,
  planSlices,
  sh,
  structureSliceNumbers,
} from "./lib.mjs";

export const REQUIRED = {
  questions: { file: "questions.md", headings: ["Research questions", "Questions for the reviewer"] },
  research: { file: "research.md", headings: ["Findings", "Constraints", "Open points"] },
  design: {
    file: "design.md",
    headings: ["Current state", "Desired end state", "Patterns to follow", "Design decisions", "Risks"],
    maxLines: 250,
  },
  structure: {
    file: "structure.md",
    headings: ["Slices", "Files", "Interfaces", "Proving the criteria"],
    maxLines: 150,
  },
  plan: { file: "plan.md", headings: [] },
  implement: { file: "implementation.md", headings: ["What changed", "How to review", "Deviations"] },
  review: { file: "review.md", headings: ["Findings", "Acceptance criteria"] },
};

// S-54: a finding is "- **blocking**" or "- **non-blocking**" (", serious" marks one that stops the
// story at once) followed by a file reference; an AC line is "- AC-n: met|unmet: <evidence>".
// #26: ", needs-owner" marks a blocking finding only the owner can settle (stops the story at once).
export const FINDING = /^\s*[-*]\s+\*\*(?:blocking(?:,\s*(?:serious|needs-owner))?|non-blocking)\*\*/i;
export const AC_LINE = /^\s*[-*]\s+(AC-\d+)\s*(?:\[(?:auto|human)\])?\s*:\s*(met|unmet)\b\s*[:—-]?\s*(.*)$/i;

// Plan and later phases may send the story back to the Design gate.
const CAN_SEND_BACK = new Set(["structure", "plan", "implement"]);

/** Map of "## Heading" -> body text. */
export function h2Sections(md) {
  const map = new Map();
  let current = null;
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && !line.startsWith("###")) {
      current = m[1].trim();
      map.set(current, []);
    } else if (current) {
      map.get(current).push(line);
    }
  }
  return new Map([...map].map(([k, v]) => [k, v.join("\n").trim()]));
}

const isNone = (text) => !text || /^(none|n\/a|-|no questions)\.?$/i.test(text.trim());
// A finding's reference: a code span, a path, a file name, an ADR or an issue. Projects add their own
// file extensions with `fileExtensions` in .github/factory.config.json (#100).
const BASE_EXTENSIONS = ["md", "mdx", "ts", "tsx", "js", "mjs", "cjs", "json", "ya?ml", "css", "scss", "html", "toml", "lock"];
export const refPattern = (extra = []) =>
  new RegExp(`\`[^\`]+\`|\\b[\\w.-]+\\/[\\w./-]+|\\b[\\w-]+\\.(?:${[...BASE_EXTENSIONS, ...extra].join("|")})\\b|ADR-\\d+|#\\d+`);
let REF_CACHE = null;
const REF = { test: (l) => (REF_CACHE ??= refPattern(loadConfig().fileExtensions)).test(l) };

/**
 * `slice` (Implement only, ADR-015) checks one slice instead of the whole phase:
 *   { k, total, commits: subjects of the slice's commits, changed: files the slice changed,
 *     redo: the slice was already done and this is a fix round,
 *     checks: [{ name, ok, output }] for the commands the workflow ran (checkpoint, full gate) }
 */
export function checkPhase({ phase, issueNumber, criteria, read, changedFiles, protectedFiles = changedFiles, slice = null, allowWorkflows = process.env.ALLOW_WORKFLOWS === "1", prOnlyChecks = null }) {
  const errors = [];
  const result = { phase, ok: false, errors, questionsForReviewer: "" };
  const dir = `docs/qrspi/${issueNumber}`;
  if (!PHASES.includes(phase)) {
    errors.push(`unknown phase "${phase}"`);
    return result;
  }

  const prOnly = () => prOnlyChecks ?? loadConfig().prOnlyChecks;
  const prOnlyError = (where, cmd) =>
    `${where} runs \`${cmd}\` whole, but it is a PR-only check (\`prOnlyChecks\`): ci runs it once on the PR. Run only what the slice touches (\`${cmd} -- <files>\`) or leave it out`;

  // Guardrails on what each phase may change (relative to the base branch).
  // S-56: an allow:workflows story's Implement may change the project's own workflows.
  // #51: `protectedFiles` is the branch's whole list (the rule before #51), so this rule didn't change
  // when the scope rule below narrowed to the phase's own run.
  const workflowEdits = protectedFiles.filter((f) => f.startsWith(".github/") && !(allowWorkflows && phase === "implement" && isOpenWorkflow(f)));
  if (workflowEdits.length) errors.push(`the factory must not change .github/: ${workflowEdits.join(", ")}`);
  if (phase !== "implement") {
    const outside = changedFiles.filter((f) => !f.startsWith(`${dir}/`));
    if (outside.length) errors.push(`phase ${phase} may only change ${dir}/, but changed: ${outside.join(", ")}`);
  }

  // A later phase that finds the design wrong stops before writing its own artifact, so a
  // needs-revision.md excuses that one missing file (S-31). Earlier artifacts are still required.
  const revision = read(`${dir}/needs-revision.md`);
  const sendingBack = revision != null && CAN_SEND_BACK.has(phase);

  // Every phase up to this one must have its artifact (implement needs plan.md).
  const upTo = PHASES.slice(0, PHASES.indexOf(phase) + 1).filter((p) => REQUIRED[p]);
  const docs = {};
  for (const p of upTo) {
    if (sendingBack && p === phase) continue;
    const path = `${dir}/${REQUIRED[p].file}`;
    const text = read(path);
    if (text == null) {
      errors.push(`missing ${path}`);
      continue;
    }
    docs[p] = text;
    const sections = h2Sections(text);
    for (const h of REQUIRED[p].headings) {
      if (!sections.has(h)) errors.push(`${path} is missing "## ${h}"`);
    }
    const lines = text.split("\n").length;
    if (p === phase && REQUIRED[p].maxLines && lines > REQUIRED[p].maxLines) {
      errors.push(`${path} is ${lines} lines; keep it under ${REQUIRED[p].maxLines}`);
    }
  }
  if (errors.length) return result;

  if (revision != null) {
    if (sendingBack) {
      result.ok = true;
      result.needsRevision = revision.trim();
      return result;
    }
    errors.push(`${dir}/needs-revision.md must be resolved and deleted in the Design phase`);
  }

  const auto = criteria.filter((c) => c.kind === "auto");
  if (criteria.length === 0) errors.push("the issue has no acceptance criteria tagged [auto] or [human]");

  if (phase === "questions") {
    const q = h2Sections(docs.questions).get("Questions for the reviewer");
    result.questionsForReviewer = isNone(q) ? "" : q;
    const rq = h2Sections(docs.questions).get("Research questions");
    if (!rq.split("\n").some((l) => /^\s*[-*\d]/.test(l))) errors.push("questions.md: ## Research questions has no items");
  }

  if (phase === "review" && docs.review) {
    const s = h2Sections(docs.review);
    const findings = s.get("Findings");
    if (!isNone(findings)) {
      const items = findings.split("\n").filter((l) => /^\s*[-*]\s+/.test(l));
      if (!items.length) errors.push("review.md: ## Findings has no list items (write None if there are none)");
      for (const l of items) {
        if (!FINDING.test(l)) errors.push(`review.md: finding isn't tagged **blocking** or **non-blocking**: "${l.trim().slice(0, 80)}"`);
        else if (!REF.test(l.replace(FINDING, ""))) errors.push(`review.md: finding has no file reference: "${l.trim().slice(0, 80)}"`);
      }
    }
    const acs = new Map();
    for (const l of (s.get("Acceptance criteria") || "").split("\n")) {
      const m = AC_LINE.exec(l);
      if (m) acs.set(m[1].toUpperCase(), { verdict: m[2].toLowerCase(), evidence: m[3].trim() });
    }
    for (const c of criteria) {
      const a = acs.get(c.id);
      if (!a) errors.push(`review.md: ${c.id} isn't marked met or unmet under ## Acceptance criteria`);
      else if (a.evidence.length < 8) errors.push(`review.md: ${c.id} needs evidence after its verdict`);
    }
  }

  if (phase === "research") {
    const findings = h2Sections(docs.research).get("Findings");
    const items = findings.split("\n").filter((l) => /^\s*[-*]\s+/.test(l));
    if (items.length === 0) errors.push("research.md: ## Findings has no list items");
    items.forEach((l) => {
      if (!REF.test(l)) errors.push(`research.md: finding has no file path or doc reference: "${l.trim().slice(0, 80)}"`);
    });
  }

  if (phase === "design") {
    const decisions = h2Sections(docs.design).get("Design decisions");
    if (!/^\s*([-*]|\d+\.)\s+/m.test(decisions)) errors.push("design.md: ## Design decisions has no items");
  }

  if (phase === "structure") {
    const slices = parseSteps(h2Sections(docs.structure).get("Slices"));
    if (slices.length === 0) errors.push("structure.md: ## Slices has no numbered slices");
    slices.forEach((s) => {
      if (!/Checkpoint:/i.test(s.text)) errors.push(`structure.md: slice ${s.n} has no "Checkpoint:" command`);
    });
    slices.forEach((s) => {
      if (/Checkpoint:/i.test(s.text) && !checkpointCommand(docs.structure, s.n)) {
        errors.push(`structure.md: slice ${s.n}'s checkpoint must be one command in backticks`);
      }
    });
    // A PR-only check runs once, in ci on the PR; a checkpoint that runs it whole would run it every slice.
    slices.forEach((s) => {
      for (const hit of prOnlyHits(checkpointCommand(docs.structure, s.n), prOnly())) errors.push(prOnlyError(`structure.md: slice ${s.n}'s checkpoint`, hit));
    });
    const proving = h2Sections(docs.structure).get("Proving the criteria");
    for (const c of auto) {
      if (!new RegExp(`\\b${c.id}\\b`).test(proving)) {
        errors.push(`structure.md: ## Proving the criteria has no line for ${c.id} (${c.text.slice(0, 60)})`);
      }
    }
    // S-63: every numeric [auto] AC needs its arithmetic worked out, and the check re-does the sums.
    const arithmetic = checkArithmetic(proving, criteria);
    errors.push(...arithmetic.errors);
    if (arithmetic.contradictions.length) result.contradictions = arithmetic.contradictions;
  }

  if (phase === "plan" || phase === "implement") {
    const steps = parseSteps(docs.plan);
    if (steps.length === 0) errors.push("plan.md has no numbered steps");
    steps.forEach((s) => {
      if (!/Verify:/i.test(s.text)) errors.push(`plan.md step ${s.n} has no "Verify:" command`);
    });
    for (const c of criteria) {
      if (!steps.some((s) => new RegExp(`\\b${c.id}\\b`).test(s.text))) {
        errors.push(`plan.md: no step references ${c.id} (${c.text.slice(0, 60)})`);
      }
    }
    // Checked when the plan is written, not during Implement, so a story planned before the project
    // set `prOnlyChecks` still finishes.
    if (phase === "plan") {
      steps.forEach((s) => {
        for (const m of s.text.matchAll(/Verify:\s*`([^`]+)`/gi)) {
          for (const hit of prOnlyHits(m[1], prOnly())) errors.push(prOnlyError(`plan.md step ${s.n}'s Verify`, hit));
        }
      });
    }
    const last = steps[steps.length - 1];
    const build = loadConfig().gates.build.replace(/\s+--if-present\b/, "");
    if (last && !last.text.includes(build)) errors.push(`plan.md: the last step must run the full gate (including \`${build}\`)`);
    // Implement runs one slice per session, so every step must sit under the slice it belongs to.
    const grouped = planSlices(docs.plan);
    const planNums = grouped.slices.map((s) => s.n);
    const structNums = structureSliceNumbers(docs.structure ?? "");
    if (grouped.loose.length) errors.push(`plan.md: steps ${grouped.loose.join(", ")} are not under a "### Slice n" (or "### Final") heading`);
    if (planNums.join() !== structNums.join()) {
      errors.push(`plan.md: slice headings (${planNums.join(", ") || "none"}) must match structure.md's slices (${structNums.join(", ") || "none"})`);
    }
    grouped.slices.forEach((s) => {
      if (s.steps.length === 0) errors.push(`plan.md: slice ${s.n} has no steps`);
    });
  }

  if (phase === "implement" && slice) checkSlice({ slice, issueNumber, dir, docs, errors });

  // The last slice (or a whole-phase check) must leave no acceptance criterion unaccounted for or unfinished.
  if (phase === "implement" && (!slice || slice.k === slice.total)) {
    for (const u of unmetCriteria(docs.implement, criteria)) errors.push(`${dir}/implementation.md: ${u.id} ${u.reason}`);
  }

  result.ok = errors.length === 0;
  return result;
}

/**
 * Words that mean an acceptance criterion isn't finished (S-31). The one list both Implement's check
 * and the autopilot merge use. A false hit blocks a merge, which is the safe direction.
 */
export const UNMET_PHRASES = [
  /\bnot\s+(?:yet\s+)?(?:done|met|proved|proven|implemented|covered|verified|tested|finished|complete)\b/i,
  /\bskipped\b/i,
  /\bpartial(?:ly)?\b/i,
  /\bpartly\b/i,
  /\bunmet\b/i,
  /\bincomplete\b/i,
  /\bTODO\b/,
];

/** Paragraphs and list items of a section, each as one string (continuation lines joined). */
function items(text) {
  const out = [];
  let open = false;
  for (const line of (text || "").split("\n")) {
    if (!line.trim()) {
      open = false;
    } else if (!open || /^\s*(?:[-*]|\d+\.)\s+/.test(line) || /^#/.test(line)) {
      out.push(line.trim());
      open = true;
    } else {
      out[out.length - 1] += ` ${line.trim()}`;
    }
  }
  return out;
}

/**
 * Criteria that implementation.md doesn't account for: every AC-n must appear in "## How to review",
 * and no [auto] AC may be described there, or in "## Deviations", with one of UNMET_PHRASES.
 * [human] ACs only need a mention: they are proved by a person, after the PR.
 * @returns {{ id: string, reason: string }[]}
 */
export function unmetCriteria(implementationMd, criteria) {
  const s = h2Sections(implementationMd || "");
  const review = items(s.get("How to review"));
  const deviations = items(s.get("Deviations"));
  const out = [];
  for (const c of criteria) {
    const re = new RegExp(`\\b${c.id}\\b`);
    const mentions = review.filter((i) => re.test(i));
    if (mentions.length === 0) {
      out.push({ id: c.id, reason: `is not accounted for in "## How to review" (${c.text.slice(0, 60)})` });
      continue;
    }
    if (c.kind !== "auto") continue;
    // Quoted test names and code spans ("rejects NOT DONE", `skipped`) are citations, not verdicts.
    const prose = (i) => i.replace(/`[^`]*`/g, "").replace(/"[^"]*"/g, "").replace(/“[^”]*”/g, "");
    const hit = [...mentions, ...deviations.filter((i) => re.test(i))].find((i) => UNMET_PHRASES.some((p) => p.test(prose(i))));
    if (hit) {
      const excerpt = hit.length > 120 ? `${hit.slice(0, 117)}...` : hit;
      out.push({ id: c.id, reason: `is marked unfinished: "${excerpt}". Finish it, or leave it marked: never reword it to pass this check` });
    }
  }
  return out;
}

export function checkSlice({ slice, issueNumber, dir, docs, errors }) {
  const { k, total, commits = [], changed = [], checks = [], redo = false } = slice;
  const s = planSlices(docs.plan).slices.find((x) => x.n === k);
  if (!s) {
    errors.push(`plan.md has no "### Slice ${k}"`);
    return;
  }
  const label = `slice ${k} of ${total}`;
  if (redo) {
    // A fix round: the slice's steps were committed when it first ran, so only the fixes are new.
    // Asking for every step again would fail the round or fill the branch with empty commits.
    if (!commits.some((c) => new RegExp(`^#${issueNumber} step \\d+:`).test(c))) errors.push(`${label}: no fix commit "#${issueNumber} step <k>: fix …" in this fix round`);
  } else {
    for (const step of s.steps) {
      const re = new RegExp(`^#${issueNumber} step ${step.n}:`);
      if (!commits.some((c) => re.test(c))) errors.push(`${label}: no commit "#${issueNumber} step ${step.n}: …" for plan step ${step.n}`);
    }
  }
  if (!new RegExp(`^###\\s+Slice\\s+${k}\\b`, "mi").test(docs.implement)) {
    errors.push(`${label}: ${dir}/implementation.md has no "### Slice ${k}" entry`);
  }
  for (const f of ["progress.json", "verify.json"]) {
    if (changed.includes(`${dir}/${f}`)) errors.push(`${label}: ${dir}/${f} is written by the workflow; don't edit it`);
  }
  for (const c of checks) {
    if (!c.ok) errors.push(`${label}: ${c.name} failed${c.output ? `:\n${c.output}` : ""}`);
  }
}

// ---- S-63: numeric acceptance criteria are proved in Structure ----

/** A number with a unit or a breakpoint: 150px, 1.5rem, 40%, 300ms, 2s, 5 columns. */
export const NUMERIC_AC = /\b\d+(?:\.\d+)?\s*(?:px|rem|ms|s|columns?)\b|\b\d+(?:\.\d+)?\s*%/i;

/** The [auto] criteria whose text has a number with a unit. */
export function numericCriteria(criteria) {
  return criteria.filter((c) => c.kind === "auto" && NUMERIC_AC.test(c.text));
}

/**
 * Evaluate an arithmetic expression: numbers (a trailing px/rem/%/ms/s unit is ignored), + - * / ( ),
 * and floor, ceil, round, min, max. No variables and no eval. Throws on anything else.
 */
export function evalArithmetic(expr) {
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)(?:px|rem|ms|s|%)?|(floor|ceil|round|min|max)|([-+*/(),]))/y;
  let i = 0;
  while (i < expr.length) {
    if (/^\s*$/.test(expr.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(expr);
    if (!m) throw new Error(`can't read "${expr.slice(i).trim().slice(0, 20)}"`);
    tokens.push(m[1] != null ? { n: Number(m[1]) } : { t: m[2] || m[3] });
    i = re.lastIndex;
  }
  let k = 0;
  const peek = () => tokens[k]?.t;
  const take = (t) => {
    if (peek() !== t) throw new Error(`expected "${t}"`);
    k++;
  };
  const FNS = { floor: Math.floor, ceil: Math.ceil, round: Math.round, min: Math.min, max: Math.max };
  function primary() {
    const tok = tokens[k];
    if (!tok) throw new Error("unexpected end");
    if (tok.n != null) return k++, tok.n;
    if (tok.t === "-") return k++, -primary();
    if (tok.t === "(") {
      k++;
      const v = sum();
      take(")");
      return v;
    }
    if (FNS[tok.t]) {
      k++;
      take("(");
      const args = [sum()];
      while (peek() === ",") k++, args.push(sum());
      take(")");
      return FNS[tok.t](...args);
    }
    throw new Error(`unexpected "${tok.t}"`);
  }
  function product() {
    let v = primary();
    while (peek() === "*" || peek() === "/") v = tokens[k++].t === "*" ? v * primary() : v / primary();
    return v;
  }
  function sum() {
    let v = product();
    while (peek() === "+" || peek() === "-") v = tokens[k++].t === "+" ? v + product() : v - product();
    return v;
  }
  const v = sum();
  if (k !== tokens.length) throw new Error(`unexpected "${peek()}"`);
  if (!Number.isFinite(v)) throw new Error("the result isn't a finite number");
  return v;
}

const ARITH_LINE = /\b(AC-\d+) arithmetic:\s*(.+?)\s*=\s*(-?\d+(?:\.\d+)?)\s*;\s*AC says\s*(<=|>=|<|>|=)?\s*(-?\d+(?:\.\d+)?)\s*;\s*verdict:\s*(holds|contradicts)\b/i;
const CMP = { "=": (a, b) => Math.abs(a - b) < 1e-9, "<=": (a, b) => a <= b + 1e-9, ">=": (a, b) => a >= b - 1e-9, "<": (a, b) => a < b, ">": (a, b) => a > b };

/** The `AC-n arithmetic: … = …; AC says …; verdict: …` lines in a Proving the criteria section. */
export function parseArithmeticLines(md) {
  return (md || "")
    .split("\n")
    .filter((l) => /\bAC-\d+ arithmetic:/i.test(l))
    .map((l) => {
      const m = ARITH_LINE.exec(l);
      if (!m) return { id: (/\b(AC-\d+)/.exec(l) || [])[1], raw: l.trim(), malformed: true };
      return { id: m[1].toUpperCase(), expr: m[2], stated: Number(m[3]), op: m[4] || "=", claim: Number(m[5]), verdict: m[6].toLowerCase(), raw: l.trim() };
    });
}

/**
 * Errors (missing, malformed or miscalculated lines, a verdict that doesn't follow from the numbers)
 * and contradictions (correctly worked lines whose verdict is `contradicts`), for the numeric [auto] ACs.
 */
export function checkArithmetic(provingMd, criteria) {
  const errors = [];
  const contradictions = [];
  const lines = parseArithmeticLines(provingMd);
  const FORMAT = "`AC-n arithmetic: <expression> = <result>; AC says <number>; verdict: holds|contradicts`";
  for (const c of numericCriteria(criteria)) {
    const mine = lines.filter((l) => l.id === c.id);
    if (!mine.length) {
      errors.push(`structure.md: ${c.id} has a number with a unit, so ## Proving the criteria needs a line ${FORMAT} (${c.text.slice(0, 60)})`);
      continue;
    }
    for (const l of mine) {
      if (l.malformed) {
        errors.push(`structure.md: "${l.raw.slice(0, 80)}" doesn't match ${FORMAT}`);
        continue;
      }
      let value;
      try {
        value = evalArithmetic(l.expr);
      } catch (e) {
        errors.push(`structure.md: ${l.id} arithmetic "${l.expr}" can't be evaluated: ${e.message}`);
        continue;
      }
      if (Math.abs(value - l.stated) > 1e-6) {
        errors.push(`structure.md: ${l.id} arithmetic: ${l.expr} is ${+value.toFixed(6)}, not ${l.stated}`);
        continue;
      }
      const holds = CMP[l.op](value, l.claim);
      if ((holds ? "holds" : "contradicts") !== l.verdict) {
        errors.push(`structure.md: ${l.id}: ${value} vs the AC's ${l.op === "=" ? "" : l.op}${l.claim} ${holds ? "holds" : "contradicts"}, but the line says "${l.verdict}"`);
        continue;
      }
      if (!holds) contradictions.push({ id: l.id, expr: l.expr, value, op: l.op, claim: l.claim, text: c.text });
    }
  }
  for (const l of lines) {
    if (l.id && !criteria.some((c) => c.id === l.id)) errors.push(`structure.md: "${l.raw.slice(0, 60)}" names ${l.id}, which the issue doesn't have`);
  }
  return { errors, contradictions };
}

/** The `Action needed:` comment when Structure proves an AC can't hold (S-63). */
export function contradictionComment(contradictions) {
  return [
    "**Action needed:** Structure worked out the numbers, and these acceptance criteria can't all hold as written, so the story is `blocked` before Plan:",
    "",
    ...contradictions.map((c) => `- ${c.id}: \`${c.expr}\` = ${+c.value.toFixed(6)}, but the AC says ${c.op === "=" ? "" : c.op}${c.claim}. (${c.text.slice(0, 120)})`),
    "",
    "Fix the AC in the issue (or tell the design what to change), then comment `/revise <notes>` to rerun Structure.",
  ].join("\n");
}

/** Top-level numbered steps ("1. ...") with their continuation lines. */
export function parseSteps(md) {
  const steps = [];
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^(\d+)\.\s+(.*)$/.exec(line);
    if (m) steps.push({ n: Number(m[1]), text: m[2] });
    else if (steps.length && !/^#/.test(line)) steps[steps.length - 1].text += `\n${line}`;
  }
  return steps;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [issueArg, phase] = process.argv.slice(2);
  const baseIdx = process.argv.indexOf("--base");
  const base = baseIdx > 0 ? process.argv[baseIdx + 1] : `origin/${BASE_BRANCH}`;
  const issue = ghJson(["issue", "view", issueArg, "--json", "body"]);
  const changedFiles = sh("git", ["diff", "--name-only", `${base}...HEAD`]).split("\n").filter(Boolean);
  const result = checkPhase({
    phase,
    issueNumber: issueArg,
    criteria: parseCriteria(issue.body),
    read: (p) => (existsSync(join(process.cwd(), p)) ? readFileSync(join(process.cwd(), p), "utf8") : null),
    changedFiles,
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
