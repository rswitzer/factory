#!/usr/bin/env node
// Supply chain (S-52f): every action and reusable workflow is pinned to a full commit SHA with a
// version comment, and Docker actions to an image digest. A moved tag can't change what runs.
//   node "$FACTORY_DIR"/scripts/check-pins.mjs [repo-dir]   -> exits 1 and lists each unpinned `uses:`
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SHA = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}\s+#\s*v\d+(?:\.\d+){1,2}\S*\s*$/;
const DOCKER = /^docker:\/\/[\w./:-]+@sha256:[0-9a-f]{64}\s*(?:#.*)?$/;

/** Why a `uses:` value is not pinned, or null. Local actions (`./…`) are fine. */
export function pinProblem(value) {
  const v = value.trim().replace(/^["']|["']$/g, "");
  if (v.startsWith("./")) return null;
  if (v.startsWith("docker://")) return DOCKER.test(v) ? null : "Docker image without an @sha256 digest";
  if (!/@[0-9a-f]{40}\b/.test(v)) return "not a full 40-character commit SHA";
  if (!SHA.test(value.trim())) return "SHA without a `# vX.Y.Z` version comment";
  return null;
}

/** Every unpinned `uses:` in the YAML files under `.github/workflows` and `.github/actions`. */
export function findUnpinned(repo = ".") {
  const files = [];
  for (const sub of [".github/workflows", ".github/actions"]) {
    const walk = (d) => {
      if (!existsSync(d)) return;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.ya?ml$/.test(e.name)) files.push(p);
      }
    };
    walk(join(repo, sub));
  }
  const out = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const m = /^\s*(?:-\s+)?uses:\s*(.+)$/.exec(line);
      if (!m || /^\s*#/.test(line)) return;
      const why = pinProblem(m[1]);
      if (why) out.push(`${f.slice(repo.length).replace(/^\//, "")}:${i + 1}: ${m[1].trim()} (${why})`);
    });
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bad = findUnpinned(process.argv[2] || ".");
  if (bad.length) {
    console.error(`::error::${bad.length} unpinned action reference(s). Pin each to a full commit SHA with a # vX.Y.Z comment (Docker: @sha256 digest):`);
    for (const b of bad) console.error(`  ${b}`);
    process.exit(1);
  }
  console.log("pins: ok (every uses: is a commit SHA or digest)");
}
