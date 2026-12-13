// Which files count against a phase's "may only change docs/qrspi/<n>/" rule.
//
// #51: for every phase except Implement, only the commits made since the phase's run started count
// (`runCommits`). The owner fixes things on the story branch by hand between runs (the Review stop
// comment asks for it), and those commits are not the phase's. A commit's subject no longer decides
// anything there, so a planning phase can't hide a change by naming it like a step commit. The
// start is kept across the phase's automatic retries (`phaseStart`), so a retry can't drop the
// first attempt's commits from the rule. A `/revise` or a hand-started run begins a new window.
//
// When the start isn't known (a retry whose dispatch record is missing), the older rule applies:
// A story sent back from Implement (needs-revision.md) re-runs Design on a branch that already
// carries Implement's code commits. Diffing the whole branch against the base would blame those
// files on Design and fail it three times. So for every phase except Implement, only commits that
// are not Implement's own count: step commits ("#<n> step <k>: ...") and the workflow's slice
// bookkeeping ("qrspi(#<n>): implement slice k of N" / "qrspi(#<n>): slice k of N done"), plus
// the reset commit Design's prepare makes before a redesign ("qrspi(#<n>): reset code for redesign").

export const RESET_SUBJECT = (n) => `qrspi(#${n}): reset code for redesign`;

/** True for commits that Implement (or the workflow on its behalf) made. */
export function isImplementCommit(subject, n) {
  if (new RegExp(`^#${n} step \\d+\\b`).test(subject)) return true;
  if (new RegExp(`^qrspi\\(#${n}\\): (implement )?slice \\d+ of \\d+`).test(subject)) return true;
  if (subject === RESET_SUBJECT(n)) return true;
  return false;
}

/**
 * `commits`: [{ subject, files: [path] }] for the non-merge commits on the story branch since the base.
 * `runCommits`: the same for the commits since this phase's run started, or null when the start
 * isn't known (#51). Returns the files the phase's checks should see.
 */
export function phaseScopedFiles({ phase, n, commits, runCommits = null }) {
  const keep = phase === "implement" ? commits : (runCommits ?? commits.filter((c) => !isImplementCommit(c.subject, n)));
  return [...new Set(keep.flatMap((c) => c.files))].sort();
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * #51: the commit a phase's scope window starts at, or "" for the older rule.
 * `head`: the story branch's head once prepare has synced it (and reset it for a redesign).
 * `record`: the story's dispatch record (lib.mjs), which carries the first attempt's start to its retries.
 *   attempt 1 (a new phase, `/revise`, a run started by hand): the window starts here, at `head`.
 *   a retry: the start its dispatch recorded, so the earlier attempts' commits still count.
 *   a retry with no such record: "" (the older rule sees every commit that isn't Implement's).
 */
export function phaseStart({ phase, attempt = 1, head = "", record = null }) {
  if (phase === "implement") return "";
  if (Number(attempt) <= 1) return SHA.test(head) ? head : "";
  const ok = record && record.phase === phase && Number(record.attempt) === Number(attempt) && SHA.test(record.start || "");
  return ok ? record.start : "";
}

/** Parse `git log --no-merges --name-only --format=%x00%s <range>` output. */
export function parseNameOnlyLog(out) {
  return out
    .split("\0")
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [subject, ...rest] = chunk.split("\n");
      return { subject: subject.trim(), files: rest.map((l) => l.trim()).filter(Boolean) };
    });
}

/**
 * What to undo before Design re-runs on a branch that already has Implement's work (a send-back,
 * or /revise after Implement started). The revised design gets a new structure and plan, so the
 * old code and slice bookkeeping would only mislead Implement: it would find its steps already
 * done, make no step commits, and fail the slice checks.
 *
 * `changed`: files that differ between the base and the branch. `inBase(path)`: whether the base
 * has that file. Returns files to restore from the base and files to delete. The QRSPI docs are
 * kept, except Implement's own progress.json and implementation.md.
 */
export function redesignReset({ dir, changed, inBase }) {
  const implementDocs = new Set([`${dir}/progress.json`, `${dir}/implementation.md`]);
  const undo = changed.filter((f) => implementDocs.has(f) || (!f.startsWith(`${dir}/`) && !f.startsWith(".github/")));
  const code = undo.filter((f) => !implementDocs.has(f));
  if (!code.length) return { restore: [], remove: [] }; // nothing was built yet: leave the branch alone
  return { restore: undo.filter(inBase).sort(), remove: undo.filter((f) => !inBase(f)).sort() };
}
