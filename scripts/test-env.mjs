// Imported first by every test file: neutral stand-ins for what the workflow sets in a real run
// (the repo owner and the factory App's bot login), so no project name is built into the scripts.
import process from "node:process";

process.env.GITHUB_REPOSITORY_OWNER ||= "the-owner";
process.env.FACTORY_BOT ||= "test-factory[bot]";
