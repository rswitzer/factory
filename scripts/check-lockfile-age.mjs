#!/usr/bin/env node
// Supply chain (S-52f): every dependency is an exact version, every package in the lockfile comes from
// the npm registry, and every version was published at least 7 days ago (matching `.npmrc`'s
// min-release-age=7). The only bypass: a Dependabot PR the owner labeled `allow-fresh`.
//   node "$FACTORY_DIR"/scripts/check-lockfile-age.mjs [project-dir]
//   env: PR_AUTHOR, PR_LABELS (comma-separated) to apply the bypass on a PR
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const MIN_DAYS = 7;
const DAY = 86400000;
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.]+)?(?:\+[\w.]+)?$/;

/** Dependencies in package.json that aren't exact versions (`^`, `~`, ranges, tags, git, files). */
export function inexactDeps(pkg) {
  const out = [];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[field] || {})) if (!EXACT.test(spec)) out.push(`${field}.${name}: "${spec}" is not an exact version`);
  }
  return out;
}

/** The registry packages in a v2/v3 lockfile: [{ name, version, resolved }], plus non-registry sources. */
export function lockedPackages(lock) {
  const pkgs = [];
  const problems = [];
  for (const [key, v] of Object.entries(lock.packages || {})) {
    if (!key || v.link) continue;
    const name = v.name || key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    if (v.resolved && !/^https:\/\/registry\.npmjs\.org\//.test(v.resolved)) problems.push(`${name}@${v.version}: resolved from ${v.resolved}, not the npm registry`);
    else if (v.version) pkgs.push({ name, version: v.version });
  }
  return { pkgs, problems };
}

/** Whether this run may accept fresh versions: a Dependabot PR labeled `allow-fresh`. */
export const allowFresh = ({ author = "", labels = "" } = {}) => author === "dependabot[bot]" && labels.split(",").map((l) => l.trim()).includes("allow-fresh");

/**
 * All problems for a project. `publishedAt(name, version)` returns a Date (or null if unknown);
 * it's injected so tests don't touch the network.
 */
export async function checkProject({ pkg, lock, publishedAt, now = Date.now(), fresh = false }) {
  const problems = inexactDeps(pkg);
  if (!lock) return problems;
  const { pkgs, problems: sources } = lockedPackages(lock);
  problems.push(...sources);
  const seen = new Set();
  for (const p of pkgs) {
    const id = `${p.name}@${p.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const at = await publishedAt(p.name, p.version);
    if (!at) {
      problems.push(`${id}: no publish time in the registry`);
      continue;
    }
    const days = (now - at.getTime()) / DAY;
    if (days < MIN_DAYS && !fresh) problems.push(`${id}: published ${days.toFixed(1)} days ago (minimum ${MIN_DAYS})`);
  }
  return problems;
}

/** Publish times from the registry, one request per package name. */
export function registryLookup(fetchJson = async (url) => (await fetch(url)).json()) {
  const cache = new Map();
  return async (name, version) => {
    if (!cache.has(name)) cache.set(name, fetchJson(`https://registry.npmjs.org/${name.replace("/", "%2F")}`).then((d) => d.time || {}));
    const t = (await cache.get(name))[version];
    return t ? new Date(t) : null;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || ".";
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) {
    console.log("lockfile age: no package.json; nothing to check");
    process.exit(0);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const lockPath = join(dir, "package-lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : null;
  const fresh = allowFresh({ author: process.env.PR_AUTHOR, labels: process.env.PR_LABELS });
  if (fresh) console.log("lockfile age: Dependabot PR labeled allow-fresh; versions younger than 7 days are allowed");
  const problems = await checkProject({ pkg, lock, publishedAt: registryLookup(), fresh });
  if (problems.length) {
    console.error(`::error::${problems.length} supply-chain problem(s):`);
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`lockfile age: ok (${lock ? Object.keys(lock.packages || {}).length - 1 : 0} locked packages, all exact and at least ${MIN_DAYS} days old)`);
}
