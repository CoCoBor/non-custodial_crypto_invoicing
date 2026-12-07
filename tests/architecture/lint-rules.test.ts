import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const oxlintBin = path.join(repoRoot, "node_modules", "oxlint", "bin", "oxlint");

interface Diagnostic {
  code: string;
  severity: string;
  message: string;
  filename: string;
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
      { file: "src/invoice/example.ts", code: `import helpers = require("../../tests/helpers/fake-env.js");\nexport { helpers };\n` },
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
  {
    rule: "architecture/adapters-not-import-payout-split",
    bad: [
      { file: "src/transactions/example.ts", code: `import { splitPayout } from "../money/payout-split.js";\nexport { splitPayout };\n` },
      { file: "src/chains/example.ts", code: `import { FEE_RATE_SCALE } from "../money/payout-split.js";\nexport { FEE_RATE_SCALE };\n` },
      { file: "src/chains/evm/example.ts", code: `export * from "../../money/payout-split.js";\n` },
      { file: "src/transactions/example.ts", code: `import type { payoutSplit } from "../money/payout-split";\nexport type { payoutSplit };\n` },
      { file: "src/transactions/example.ts", code: `const money = await import("../money/payout-split.ts");\nexport { money };\n` },
    ],
    good: [
      { file: "src/invoice/example.ts", code: `import { payoutSplit } from "../money/payout-split.js";\nexport { payoutSplit };\n` },
      { file: "src/transactions/example.ts", code: `import { ceilDivide } from "../money/format.js";\nexport { ceilDivide };\n` },
      { file: "src/transactions/example.ts", code: `import type { PayoutSplit } from "../chains/adapter.js";\nexport type { PayoutSplit };\n` },
      { file: "tests/chains/example.test.ts", code: `import { payoutSplit } from "../../src/money/payout-split.js";\nexport { payoutSplit };\n` },
    ],
  },
];

interface Snippet {
  rule: string;
  expectBad: boolean;
  file: string;
  code: string;
  lintedAs: string;
}

const snippets: Snippet[] = cases.flatMap(({ rule, bad, good }) => [
  ...bad.map(({ file, code }) => ({ rule, expectBad: true, file, code })),
  ...good.map(({ file, code }) => ({ rule, expectBad: false, file, code })),
]).map((snippet, index) => {
  const extension = snippet.file.endsWith(".test.ts") ? ".test.ts" : ".ts";
  const lintedAs = path.join(path.dirname(snippet.file), `case-${index}${extension}`);
  return { ...snippet, lintedAs };
});

function lintSnippets(): Map<string, Diagnostic[]> {
  if (!existsSync(oxlintBin)) {
    assert.fail("oxlint is not installed. Run `npm ci`, then run this test again.");
  }
  const sandbox = mkdtempSync(path.join(tmpdir(), "merchant-lint-rules-"));
  try {
    cpSync(path.join(repoRoot, ".oxlintrc.json"), path.join(sandbox, ".oxlintrc.json"));
    cpSync(path.join(repoRoot, "lint"), path.join(sandbox, "lint"), { recursive: true });
    for (const { lintedAs, code } of snippets) {
      mkdirSync(path.join(sandbox, path.dirname(lintedAs)), { recursive: true });
      writeFileSync(path.join(sandbox, lintedAs), code);
    }

    const run = spawnSync(process.execPath, [oxlintBin, "--format", "json", ...snippets.map(({ lintedAs }) => lintedAs)], {
      cwd: sandbox,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.ok(run.status === 0 || run.status === 1, `oxlint exited with ${run.status} (${run.signal ?? "no signal"}): ${run.stderr}${run.stdout}`);

    const output = JSON.parse(run.stdout) as { diagnostics: Diagnostic[]; number_of_files: number };
    assert.equal(output.number_of_files, snippets.length, run.stdout);
    const byFile = new Map<string, Diagnostic[]>(snippets.map(({ lintedAs }) => [lintedAs, []]));
    for (const diagnostic of output.diagnostics) {
      const found = byFile.get(path.normalize(diagnostic.filename));
      assert.ok(found, `diagnostic for an unexpected file: ${JSON.stringify(diagnostic)}`);
      found.push(diagnostic);
    }
    return byFile;
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function ruleIdOf(diagnostic: Diagnostic): string {
  const match = /^([\w-]+)\(([\w-]+)\)$/.exec(diagnostic.code);
  return match ? `${match[1]}/${match[2]}` : diagnostic.code;
}

describe("architecture lint rules (oxlint)", () => {
  let results: Map<string, Diagnostic[]>;

  before(() => {
    results = lintSnippets();
  });

  for (const { rule, expectBad, file, code, lintedAs } of snippets) {
    const firstLine = JSON.stringify(code.split("\n")[0]);
    if (expectBad) {
      it(`${rule} reports ${firstLine} in ${file}`, () => {
        const found = results.get(lintedAs) ?? [];
        assert.deepEqual(
          found.map((diagnostic) => ({ rule: ruleIdOf(diagnostic), severity: diagnostic.severity })),
          [{ rule, severity: "error" }],
          JSON.stringify(found),
        );
      });
    } else {
      it(`${rule} allows ${firstLine} in ${file}`, () => {
        assert.deepEqual(results.get(lintedAs), []);
      });
    }
  }
});
