import path from "node:path";
import tseslint from "typescript-eslint";
import { forbidImports } from "./forbid-imports.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");

const architectureRules = [
  {
    name: "src-not-import-tests",
    files: ["src/**/*.ts"],
    rule: forbidImports({
      folders: ["tests"],
      message: "App code must not depend on tests. Move what you need into src/ and import it from both.",
    }),
  },
  {
    name: "core-not-import-express",
    files: ["src/transactions/**/*.ts", "src/chains/**/*.ts", "src/money/**/*.ts"],
    rule: forbidImports({
      modules: ["express"],
      message: "Chain, transaction and money code must not know about HTTP. Keep express in the routes and middleware, and pass plain values in.",
    }),
  },
  {
    name: "adapters-not-import-payout-split",
    files: ["src/transactions/**/*.ts", "src/chains/**/*.ts"],
    rule: forbidImports({
      files: ["src/money/payout-split"],
      message: "Chain adapters get the fee split ready-made: use `request.split(received, networkCost)` from the PayoutRequest. Only core code builds it, with payoutSplit.",
    }),
  },
];

export default [
  {
    basePath: repoRoot,
    ignores: ["dist/**", "legacy-tests/**", "**/node_modules/**", "tools/**"],
  },
  {
    basePath: repoRoot,
    files: ["src/**/*.ts", "tests/**/*.ts"],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: {
      architecture: {
        rules: Object.fromEntries(architectureRules.map(({ name, rule }) => [name, rule])),
      },
    },
  },
  ...architectureRules.map(({ name, files }) => ({
    basePath: repoRoot,
    files,
    rules: { [`architecture/${name}`]: "error" },
  })),
];
