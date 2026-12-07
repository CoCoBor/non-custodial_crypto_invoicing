import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const lintTools = path.join(repoRoot, "tools", "lint");

interface LintMessage {
  ruleId: string | null;
  severity: number;
  message: string;
}

interface Linter {
  lintText(code: string, options: { filePath: string }): Promise<Array<{ messages: LintMessage[] }>>;
}

async function loadLinter(): Promise<Linter> {
  if (!existsSync(path.join(lintTools, "node_modules", "eslint", "package.json"))) {
    assert.fail("ESLint is not installed in tools/lint. Run `npm run lint:install`, then run this test again.");
  }
  const requireFromTools = createRequire(path.join(lintTools, "package.json"));
  const { ESLint } = await import(pathToFileURL(requireFromTools.resolve("eslint")).href);
  return new ESLint({ cwd: repoRoot, overrideConfigFile: path.join(lintTools, "eslint.config.js") });
}

interface RuleCase {
  rule: string;
  bad: Array<{ file: string; code: string }>;
  good: Array<{ file: string; code: string }>;
}

const cases: RuleCase[] = [
  {
    rule: "architecture/src-not-import-tests",
    bad: [
      { file: "src/invoice/example.ts", code: `import { fakeAppEnv } from "../../tests/helpers/fake-env.js";\n` },
      { file: "src/example.ts", code: `export { fakeAppEnv } from "../tests/helpers/fake-env.js";\n` },
      { file: "src/chains/evm/example.ts", code: `export * from "../../../tests/helpers/http-app.js";\n` },
      { file: "src/invoice/example.ts", code: `const helpers = await import("../../tests/helpers/fake-env.js");\nexport { helpers };\n` },
      { file: "src/invoice/example.ts", code: `import type { Server } from "../../tests/helpers/http-app.js";\nexport type { Server };\n` },
    ],
    good: [
      { file: "tests/invoice/example.test.ts", code: `import { fakeAppEnv } from "../helpers/fake-env.js";\nfakeAppEnv();\n` },
      { file: "src/invoice/example.ts", code: `import { toDecimal } from "../money/decimal.js";\nexport { toDecimal };\n` },
      { file: "src/invoice/example.ts", code: `import { fixture } from "./tests/fixture.js";\nexport { fixture };\n` },
    ],
  },
  {
    rule: "architecture/core-not-import-express",
    bad: [
      { file: "src/chains/example.ts", code: `import express from "express";\nexport { express };\n` },
      { file: "src/transactions/example.ts", code: `import type { Request } from "express";\nexport type { Request };\n` },
      { file: "src/money/nested/example.ts", code: `import { Router } from "express";\nexport { Router };\n` },
      { file: "src/chains/example.ts", code: `export * from "express/lib/router.js";\n` },
    ],
    good: [
      { file: "src/routes/example.ts", code: `import express from "express";\nexport { express };\n` },
      { file: "src/middleware/example.ts", code: `import type { Request } from "express";\nexport type { Request };\n` },
      { file: "src/chains/example.ts", code: `import { rateLimit } from "express-rate-limit";\nexport { rateLimit };\n` },
    ],
  },
];

describe("architecture lint rules", () => {
  let linter: Linter;

  before(async () => {
    linter = await loadLinter();
  });

  async function problems(file: string, code: string): Promise<LintMessage[]> {
    const [result] = await linter.lintText(code, { filePath: path.join(repoRoot, file) });
    assert.ok(result, `no lint result for ${file}`);
    return result.messages;
  }

  for (const { rule, bad, good } of cases) {
    for (const { file, code } of bad) {
      it(`${rule} reports ${JSON.stringify(code.split("\n")[0])} in ${file}`, async () => {
        const found = await problems(file, code);
        assert.deepEqual(
          found.map(({ ruleId, severity }) => ({ ruleId, severity })),
          [{ ruleId: rule, severity: 2 }],
          JSON.stringify(found),
        );
      });
    }

    for (const { file, code } of good) {
      it(`${rule} allows ${JSON.stringify(code.split("\n")[0])} in ${file}`, async () => {
        assert.deepEqual(await problems(file, code), []);
      });
    }
  }
});
