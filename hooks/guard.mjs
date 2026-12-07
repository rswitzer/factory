#!/usr/bin/env node
// Factory hooks 1 to 6 (S-53, decisions #11): one PreToolUse guard. In factory runs
// (FACTORY_RUN=1) a match is denied; in the owner's own sessions it asks instead.
// Input: the hook JSON on stdin ({ tool_name, tool_input }). Env: FACTORY_RUN, PHASE, ISSUE,
// STORY_BRANCH, FACTORY_DIR. Every rule also has a ci check; no rule depends on the hook alone.
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const FILE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const READ_TOOLS = ["Read", "Grep", "Glob"];
const PLANNING = ["questions", "research", "design", "structure", "plan"];
const PROTECTED = [/^\.github\//, /^\.claude\//, /^\.npmrc$/, /(^|\/)hooks\/hooks\.json$/];
const SECRET_PATH = /(^|[\s/"'=:])(\.env(\.[\w-]+)?|[\w.-]+\.pem|[\w.-]+\.key|id_(rsa|ed25519|ecdsa)[\w.]*|hosts\.yml|\.git-credentials|credentials\.json)(\b|$)|~\/\.ssh\b|\/\.ssh\/|~\/\.npmrc\b|\/\.npmrc\b|\.config\/gh\b|\/proc\/self\/environ|\/home\/runner\/work\/_temp\/[\w-]*token/;
const TOKEN = /\b(ghp_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const WRITE_VERB = /(^|[\s;&|(])(rm|mv|cp|tee|truncate|chmod|chown|ln|touch|install|git\s+(rm|mv|checkout\s+--)|sed\s+-i|perl\s+-[a-z]*i)\b|>>?|\bdd\b.*\bof=/;

const rel = (p, cwd) => {
  if (!p) return "";
  const r = relative(cwd, resolve(cwd, p.replace(/^~(?=\/)/, process.env.HOME || "~")));
  return r.startsWith("..") ? resolve(cwd, p) : r;
};
const isProtected = (path, env) => PROTECTED.some((re) => re.test(path)) || (env.FACTORY_DIR && resolve(path).startsWith(resolve(env.FACTORY_DIR)));
/**
 * Whether a `gh api` call writes. `gh api` sends POST as soon as a field or a body is given, so
 * `-f`, `-F`, `--field`, `--raw-field` and `--input` count like `-X POST`, unless the call says GET
 * or is a GraphQL query (reads go through POST there; a `mutation` is a write).
 */
export function ghApiWrites(cmd) {
  const m = /\bgh\s+api\b([^;&|]*)/.exec(cmd);
  if (!m) return false;
  const args = m[1];
  if (/(?:-X\s*|--method[=\s]+)(?:POST|PATCH|PUT|DELETE)\b/i.test(args)) return true;
  if (/(?:-X\s*|--method[=\s]+)GET\b/i.test(args)) return false;
  if (!/\s(?:-[fF]|--field|--raw-field|--input)(?:[\s=]|$)/.test(args)) return false;
  return !/\sgraphql\b/.test(args) || /\bmutation\b/i.test(cmd);
}
const deps = (cmd) => cmd.match(/\bnpm\s+(?:i|install|add)\b([^;&|]*)/)?.[1] ?? null;

/** Every rule's verdict for one tool call: { rule, reason } or null. */
export function check({ tool, input = {}, env = {}, cwd = process.cwd(), lockfileNames = null }) {
  const phase = env.PHASE || "";
  const cmd = tool === "Bash" ? String(input.command || "") : "";
  const path = rel(input.file_path || input.notebook_path || input.path || "", cwd);
  // Phase rules apply wherever a phase is set (factory runs set PHASE; the owner's sessions don't).
  const inPhase = Boolean(phase);

  // 1. Protected paths
  // S-56: an allow:workflows story (the workflow checked the owner added the label) may change the
  // project's own workflows; the factory's callers, hook config and everything else stay protected.
  const openWorkflow = env.ALLOW_WORKFLOWS === "1" && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && !/^\.github\/workflows\/(factory|reconcile|canary)\.ya?ml$/.test(path);
  if (FILE_TOOLS.includes(tool) && isProtected(path, env) && !openWorkflow) return { rule: "protected-paths", reason: `${path} is a protected path (.github/, .claude/, .npmrc, the factory and its hooks). Stories labeled manual change these in a session.` };
  if (cmd && WRITE_VERB.test(cmd) && /(^|[\s"'=/])(\.github\/|\.claude\/|\.npmrc\b|hooks\/hooks\.json)/.test(cmd)) return { rule: "protected-paths", reason: "this shell command writes to a protected path (.github/, .claude/, .npmrc or the hook config)." };

  // 2. Phase scope (when a phase is set)
  if (inPhase && FILE_TOOLS.includes(tool)) {
    const dir = `docs/qrspi/${env.ISSUE}/`;
    if (PLANNING.includes(phase) && !path.startsWith(dir)) return { rule: "phase-scope", reason: `the ${phase} phase writes only under ${dir}.` };
    if (phase === "review" && path !== `${dir}review.md`) return { rule: "phase-scope", reason: `the review phase writes only ${dir}review.md.` };
  }
  if (inPhase && cmd && PLANNING.includes(phase) && />>?\s*(?!\/dev\/null)(?!\/tmp\/)(?!docs\/qrspi\/)[\w./-]+/.test(cmd.replace(/2>&1|2>\/dev\/null/g, ""))) {
    return { rule: "phase-scope", reason: `the ${phase} phase writes only under docs/qrspi/${env.ISSUE}/, including through shell redirects.` };
  }

  // 3. Git safety
  if (cmd) {
    if (/\bgit\s+push\b[^;&|]*(\s--force(-with-lease)?\b|\s-f\b|\s\+[\w/.-]+)/.test(cmd)) return { rule: "git-safety", reason: "force-push rewrites published history." };
    if (/\bgit\s+push\b[^;&|]*(\s--delete\b|\s-d\b|\s:[\w/.-]+)/.test(cmd) || /\bgit\s+(branch\s+-[dD]|tag\s+-d)\b/.test(cmd)) return { rule: "git-safety", reason: "deleting branches or tags is the owner's job." };
    const push = /\bgit\s+push\b([^;&|]*)/.exec(cmd);
    if (push) {
      const target = push[1].trim().split(/\s+/).filter((a) => !a.startsWith("-")).slice(1).join(" ");
      const branch = env.STORY_BRANCH;
      if (branch ? target !== branch && target !== `HEAD:${branch}` : /\b(main|master)\b/.test(target) || target === "") {
        return { rule: "git-safety", reason: branch ? `push only the story branch: git push origin ${branch}.` : "pushing to main goes through a PR." };
      }
    }
    if (/\bgh\s+pr\s+merge\b/.test(cmd) || /\bgh\s+api\b[^;&|]*\/merges?\b/.test(cmd)) return { rule: "git-safety", reason: "merges are done by the workflow (or the owner), never by the agent." };
    // S-54: Review's bug pass comments on the PR (and only that).
    const reviewComment = phase === "review" && (/\bgh\s+pr\s+comment\b/.test(cmd) || /\bgh\s+api\b[^;&|]*\/pulls\/\d+\/(comments|reviews)\b/.test(cmd));
    if (inPhase && !reviewComment && (/\bgh\s+(issue|pr)\s+(edit|comment|close|reopen|ready|review)\b/.test(cmd) || /\bgh\s+label\b/.test(cmd) || ghApiWrites(cmd))) {
      return { rule: "git-safety", reason: "labels, comments and PR state are the workflow's job in factory runs." };
    }
    if (/\bgit\s+(rebase|reset\s+--hard|commit\s+--amend)\b/.test(cmd) && /\bpush\b/.test(cmd)) return { rule: "git-safety", reason: "rewriting pushed history isn't allowed." };
  }

  // 4. Supply chain
  if (cmd) {
    if (/--min-release-age(=|\s+)0\b|--before[=\s]|min-release-age\s*=?\s*0\b/.test(cmd)) return { rule: "supply-chain", reason: "the 7-day release cooldown can't be overridden." };
    const d = deps(cmd);
    if (d !== null) {
      const specs = d.split(/\s+/).filter((a) => a && !a.startsWith("-"));
      for (const s of specs) {
        if (/^(git\+|github:|https?:|file:|\.\.?\/)|\.tgz$/.test(s)) return { rule: "supply-chain", reason: `${s}: git, tarball and path dependencies aren't allowed; use the registry.` };
        const version = s.startsWith("@") ? s.split("@")[2] : s.split("@")[1];
        if (version === undefined || /[\^~*]|^latest$|^next$|^x$|\|\||\s-\s|^[<>]/.test(version)) return { rule: "supply-chain", reason: `${s}: install exact versions (name@x.y.z).` };
      }
    }
    const npx = /\bnpx\s+(?:-[\w-]+\s+)*([@\w./-]+)/.exec(cmd);
    if (npx) {
      const parts = npx[1].split("@");
      const name = npx[1].startsWith("@") ? `@${parts[1]}` : parts[0];
      const names = lockfileNames ?? lockNames(cwd);
      if (names && !names.has(name)) return { rule: "supply-chain", reason: `npx ${name}: only packages already in package-lock.json may run.` };
    }
  }
  if (FILE_TOOLS.includes(tool) && /(^|\/)package\.json$/.test(path)) {
    const text = String(input.content ?? input.new_string ?? (input.edits || []).map((e) => e.new_string).join("\n"));
    if (/"[@\w./-]+"\s*:\s*"(\^|~|\*|latest|>|<|git\+|github:|https?:|file:)/.test(text)) return { rule: "supply-chain", reason: "package.json takes exact versions from the registry only." };
  }

  // 5. Secrets
  if ((READ_TOOLS.includes(tool) || FILE_TOOLS.includes(tool)) && SECRET_PATH.test(` ${input.file_path || input.path || ""} ${input.pattern || ""} ${input.glob || ""}`)) return { rule: "secrets", reason: "secret files (.env, keys, ~/.ssh, ~/.npmrc, token files) stay unread." };
  if (cmd && SECRET_PATH.test(` ${cmd}`)) return { rule: "secrets", reason: "secret files (.env, keys, ~/.ssh, ~/.npmrc, token files) stay unread." };
  if (cmd && (/(^|[;&|]\s*)(env|printenv|set|export\s+-p|declare\s+-x)\s*($|[;&|>])/.test(cmd) || /\$\{?\w*(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)\w*\}?/.test(cmd))) return { rule: "secrets", reason: "don't dump the environment or print token-like variables." };
  if (FILE_TOOLS.includes(tool) && TOKEN.test(String(input.content ?? input.new_string ?? JSON.stringify(input.edits || "")))) return { rule: "secrets", reason: "the content looks like a token or private key." };

  // 6. Risky shell and network
  if (cmd) {
    if (/\b(curl|wget)\b[^|;&]*\|\s*(ba|z|da)?sh\b|\|\s*(sudo\s+)?(ba)?sh\s*$|\bbase64\s+(-d|--decode)\b[^|]*\|\s*(ba)?sh\b/.test(cmd)) return { rule: "risky-shell", reason: "downloading and running code in one step isn't allowed." };
    if (/\beval\b[^;&|]*\$\((curl|wget)\b|\bsource\s+<\((curl|wget)\b|\bbash\s+<\((curl|wget)\b/.test(cmd)) return { rule: "risky-shell", reason: "eval of fetched content isn't allowed." };
    if (/(^|[\s;&|])sudo\b/.test(cmd)) return { rule: "risky-shell", reason: "no sudo or system changes." };
    if (/\b(nohup|setsid|disown)\b|(^|[^&])&\s*$/.test(cmd.trim())) return { rule: "risky-shell", reason: "background processes that outlive the run aren't allowed." };
    if (/\bgit\s+config\b[^;&|]*(core\.hooksPath|alias\.|--global)|>>?\s*~\/\.(bashrc|profile|zshrc|gitconfig)/.test(cmd)) return { rule: "risky-shell", reason: "shell and git config stay as they are." };
    if (inPhase && /\b(curl|wget|nc|ssh|scp)\b/.test(cmd)) {
      const hosts = [...cmd.matchAll(/https?:\/\/([\w.-]+)/g)].map((m) => m[1]);
      const allowed = phase === "implement" ? ["registry.npmjs.org", "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com"] : [];
      if (!hosts.length || hosts.some((h) => !allowed.includes(h))) return { rule: "network", reason: phase === "implement" ? "Implement reaches only the npm registry and GitHub from the shell." : `the ${phase || "current"} phase has no shell network access.` };
    }
  }
  if (inPhase && (tool === "WebFetch" || tool === "WebSearch") && !["research", "design"].includes(phase)) return { rule: "network", reason: `web search and fetch are for Research and Design; the ${phase} phase doesn't use them.` };
  return null;
}

/** Package names in the project's lockfile (for the npx rule), or null when there's no lockfile. */
export function lockNames(cwd) {
  const p = resolve(cwd, "package-lock.json");
  if (!existsSync(p)) return null;
  const lock = JSON.parse(readFileSync(p, "utf8"));
  return new Set(Object.keys(lock.packages || {}).filter(Boolean).map((k) => k.slice(k.lastIndexOf("node_modules/") + 13)));
}

/** The hook's answer: deny in factory runs, ask in the owner's sessions, nothing when allowed. */
export function decide(hookInput, env = process.env, cwd = process.cwd()) {
  const hit = check({ tool: hookInput.tool_name, input: hookInput.tool_input || {}, env, cwd });
  if (!hit) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: env.FACTORY_RUN === "1" ? "deny" : "ask",
      permissionDecisionReason: `Factory guard (${hit.rule}): ${hit.reason}`,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = "";
  process.stdin.on("data", (d) => (raw += d));
  process.stdin.on("end", () => {
    try {
      const out = decide(JSON.parse(raw || "{}"));
      if (out) process.stdout.write(JSON.stringify(out));
    } catch (e) {
      // A broken guard must not trap the session; ci's checks are the backstop.
      process.stderr.write(`factory guard error: ${e.message}\n`);
    }
  });
}
