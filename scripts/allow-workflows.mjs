// `allow:workflows` stories (S-56, decisions #10): a story may change the project's own pipeline
// (.github/workflows/) through the factory, but only when the owner added the label, never on
// autopilot, and never the factory's own callers, hook config or scripts.
export const LABEL = "allow:workflows";
// The factory's callers in a project stay manual-only, even with the label.
export const FACTORY_WORKFLOWS = [".github/workflows/factory.yml", ".github/workflows/reconcile.yml", ".github/workflows/canary.yml"];

/** True when `path` is a workflow an allow:workflows story may change. */
export const isOpenWorkflow = (path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && !FACTORY_WORKFLOWS.includes(path);

/**
 * Whether the label counts: its most recent `labeled` event was by the owner, and it wasn't removed
 * since. `events` is the issue's events API list (oldest first).
 */
export function labelGrantedByOwner(events, owner) {
  let granted = false;
  for (const e of events || []) {
    if (e.label?.name !== LABEL) continue;
    if (e.event === "labeled") granted = (e.actor?.login || "").toLowerCase() === String(owner).toLowerCase();
    if (e.event === "unlabeled") granted = false;
  }
  return granted;
}

/** Why a story can't run with the label, or null. Always guided: never with autopilot. */
export function refuseReason(labels) {
  return labels.includes(LABEL) && labels.includes("autopilot") ? "`allow:workflows` stories are always guided; remove `autopilot` (or the label)" : null;
}
