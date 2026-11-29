// Imported first by every test file: neutral stand-ins for what the workflow sets in a real run
// (the repo owner and the factory App's bot login), so no project name is built into the scripts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

process.env.GITHUB_REPOSITORY_OWNER ||= "the-owner";
process.env.FACTORY_BOT ||= "test-factory[bot]";
// The lint judge caches by story body; a fresh folder per test process keeps one test's answers out of another's.
process.env.LINT_CACHE_DIR ||= mkdtempSync(join(tmpdir(), "lint-cache-"));
