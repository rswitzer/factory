#!/usr/bin/env node
// Which model each QRSPI phase runs on (S-41, #90). The config is scripts/models.json in the
// factory repo, at the version the project pins, so a story can't change its own model.
//   node "$FACTORY_DIR"/scripts/phase-model.mjs <phase> [--json] [--config <path>]
// Prints the model alias (or the resolved object with --json). Never fails: a missing or malformed
// config falls back to the built-in default with a warning on stderr.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PHASES } from "./lib.mjs";

// `lint` is not a phase: it is the story linter's judge (#25), read with resolveModel(models, "lint").
export const MODEL_KEYS = ["default", ...PHASES, "research_subagent", "lint"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const BUILT_IN = Object.freeze({ default: Object.freeze({ model: "sonnet" }) });
export const DEFAULT_PATH = join(dirname(fileURLToPath(import.meta.url)), "models.json");

/** Problems with a parsed models.json; empty when it is valid. */
export function validateModels(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return ["models.json must be a JSON object"];
  const errors = [];
  if (!("default" in obj)) errors.push('models.json needs a "default" entry');
  for (const [key, value] of Object.entries(obj)) {
    if (!MODEL_KEYS.includes(key)) {
      errors.push(`unknown key "${key}" (allowed: ${MODEL_KEYS.join(", ")})`);
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`"${key}" must be an object like { "model": "sonnet" }`);
      continue;
    }
    if (typeof value.model !== "string" || !value.model.trim()) errors.push(`"${key}".model must be a non-empty string`);
    if ("effort" in value && !EFFORTS.includes(value.effort)) errors.push(`"${key}".effort must be one of ${EFFORTS.join(", ")}`);
    const extra = Object.keys(value).filter((k) => !["model", "effort"].includes(k));
    if (extra.length) errors.push(`"${key}" has unknown fields: ${extra.join(", ")}`);
  }
  return errors;
}

/** Read and validate the config. Never throws. */
export function loadModels(path = DEFAULT_PATH) {
  try {
    if (!existsSync(path)) return { models: BUILT_IN, warning: `${path} not found; using the built-in default (${BUILT_IN.default.model})` };
    const obj = JSON.parse(readFileSync(path, "utf8"));
    const errors = validateModels(obj);
    if (errors.length) return { models: BUILT_IN, warning: `${path} is invalid (${errors.join("; ")}); using the built-in default (${BUILT_IN.default.model})` };
    return { models: obj, warning: "" };
  } catch (e) {
    return { models: BUILT_IN, warning: `${path} could not be read (${e.message}); using the built-in default (${BUILT_IN.default.model})` };
  }
}

/** The model, effort and (Research only) sub-agent model for a phase. Unknown phases get `default`. */
export function resolveModel(models, phase) {
  const fallback = models.default || BUILT_IN.default;
  const entry = (MODEL_KEYS.includes(phase) && phase !== "research_subagent" && models[phase]) || fallback;
  const subagent = phase === "research" ? models.research_subagent : null;
  return { model: entry.model, effort: entry.effort || "", subagentModel: subagent?.model || "", defaultModel: fallback.model };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--config");
  const { models, warning } = loadModels(at >= 0 ? args[at + 1] : DEFAULT_PATH);
  if (warning) process.stderr.write(`warning: ${warning}\n`);
  const phase = args.find((a, i) => !a.startsWith("--") && !(at >= 0 && i === at + 1)) || "";
  const resolved = resolveModel(models, phase);
  process.stdout.write(`${args.includes("--json") ? JSON.stringify(resolved) : resolved.model}\n`);
}
