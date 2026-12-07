// Lint rules for the factory's own code (scripts/ and hooks/). `npm run lint` and ci run them.
import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["node_modules/", "scripts/fixtures/"] },
  js.configs.recommended,
  {
    files: ["**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
    },
  },
];
