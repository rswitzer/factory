#!/usr/bin/env node
// Egress block mode (S-58), prepared: the allow list and the audit check. The switch to
// `egress-policy: block` waits for at least 7 days of audit-mode runs and the owner's approval.
//   node scripts/egress.mjs check <audit-report.json>   -> lists endpoints the allow list misses
//   node scripts/egress.mjs endpoints                   -> the list for Harden-Runner's allowed-endpoints
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const allowList = (path = new URL("../egress-allowlist.json", import.meta.url)) => JSON.parse(readFileSync(path, "utf8")).endpoints;

/** "host:port" for every outbound call in an audit report (Harden-Runner insights: [{ domain|host, port }]). */
export function reportEndpoints(report) {
  const items = Array.isArray(report) ? report : report.endpoints || report.outbound || [];
  return [...new Set(items.map((e) => (typeof e === "string" ? e : `${e.domain || e.host}:${e.port || 443}`)))].sort();
}

/** Endpoints the report saw that the allow list doesn't cover (wildcards like *.example.com allowed). */
export function uncovered(report, list = allowList()) {
  const covers = (ep) => list.some((a) => a === ep || (a.startsWith("*.") && ep.split(":")[0].endsWith(a.slice(1).split(":")[0]) && ep.split(":")[1] === (a.split(":")[1] || "443")));
  return reportEndpoints(report).filter((ep) => !covers(ep));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === "endpoints") console.log(allowList().join(" "));
  else if (cmd === "check") {
    const missing = uncovered(JSON.parse(readFileSync(file, "utf8")));
    if (missing.length) {
      console.error(`Not on the allow list (add them, with the owner's approval, before block mode):\n${missing.map((m) => `  ${m}`).join("\n")}`);
      process.exit(1);
    }
    console.log("egress: every audited endpoint is on the allow list");
  } else {
    console.error("usage: egress.mjs check <report.json> | endpoints");
    process.exit(2);
  }
}
