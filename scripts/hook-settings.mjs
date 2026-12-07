// Writes the Claude settings for a factory run from hooks/hooks.json (the plugin's own hooks):
// ${CLAUDE_PLUGIN_ROOT} becomes the factory checkout, and `node` becomes the Node running this
// script. The phase job runs it with FACTORY_NODE, so the hooks stay on the factory's Node even
// after a project's .nvmrc puts another one on PATH. The commands the hooks start themselves
// (the project's formatter, linter and gates) still use the project's Node from PATH.
//   node scripts/hook-settings.mjs <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function hookSettings(hooks, root = ROOT, nodePath = process.execPath) {
  const command = (c) => c.replaceAll('node "${CLAUDE_PLUGIN_ROOT}', `"${nodePath}" "${root}`).replaceAll("${CLAUDE_PLUGIN_ROOT}", root);
  const out = structuredClone(hooks);
  for (const groups of Object.values(out.hooks)) for (const g of groups) for (const h of g.hooks) if (h.command) h.command = command(h.command);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node scripts/hook-settings.mjs <out.json>");
    process.exit(2);
  }
  const hooks = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8"));
  writeFileSync(out, JSON.stringify(hookSettings(hooks), null, 2) + "\n");
  console.log(`hook settings: ${out} (node ${process.version})`);
}
