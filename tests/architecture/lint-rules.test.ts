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
  bad: Array<{ file: string; code: string; exactPath?: boolean }>;
  good: Array<{ file: string; code: string; exactPath?: boolean }>;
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
      { file: "src/transactions/example.ts", code: `import type { splitPayout } from "../money/payout-split";\nexport type { splitPayout };\n` },
      { file: "src/transactions/example.ts", code: `const money = await import("../money/payout-split.ts");\nexport { money };\n` },
    ],
    good: [
      { file: "src/invoice/example.ts", code: `import { parseFeeRate } from "../money/payout-split.js";\nexport { parseFeeRate };\n` },
      { file: "src/transactions/example.ts", code: `import { ceilDivide } from "../money/format.js";\nexport { ceilDivide };\n` },
      { file: "src/transactions/example.ts", code: `import type { PayoutSplit } from "../chains/adapter.js";\nexport type { PayoutSplit };\n` },
      { file: "tests/chains/example.test.ts", code: `import { payoutSplit } from "../../src/money/payout-split.js";\nexport { payoutSplit };\n` },
    ],
  },
  {
    rule: "architecture/invoice-status-via-module",
    bad: [
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { status: "completed" } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { review_reason: "", "timestamps.failed": now } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { watch_until: until } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $push: { status_log: { from: "a", to: "b", at: 1 } } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { [\`timestamps.\${to}\`]: now } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { timestamps: { completed: now } } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $unset: { watch_until: "" } });\n` },
      { file: "src/routes/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { ...fields, status: "processing" } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateMany({}, [{ $set: { status: "expired" } }]);\n` },
      { file: "src/invoice/example.ts", code: `const changes: Record<string, unknown> = {};\nchanges.status = "completed";\nexport { changes };\n` },
      { file: "src/invoice/example.ts", code: `const changes: Record<string, unknown> = {};\nchanges["timestamps.completed"] = 1;\nexport { changes };\n` },
      { file: "src/invoice/example.ts", code: `const changes: Record<string, unknown> = {};\nchanges[\`timestamps.\${to}\`] = 1;\nexport { changes };\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.create({ invoice_id: id, status: "waiting" });\n` },
      { file: "src/scripts/example.ts", code: `const invoice = new Invoice({ invoice_id: id, status_log: [] });\nexport { invoice };\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.insertMany([{ invoice_id: id, watch_until: null }]);\n` },
      { file: "src/invoice/example.ts", code: `const update = { $set: { status: "completed" } };\nawait Invoice.updateOne({ invoice_id: id }, update).exec();\n` },
      { file: "src/invoice/example.ts", code: `const set = { review_reason: "", "timestamps.failed": now };\nexport { set };\n` },
      { file: "src/invoice/example.ts", code: `const set = { status: "completed", watch_until: watchUntil(now) };\nexport { set };\n` },
      { file: "src/invoice/example.ts", code: `await updatePayingOut(invoice, { status: "failed", status_log: [] }, now);\n` },
    ],
    good: [
      { file: "src/invoice/example.ts", code: `export const stopped = (message: string) => ({ status: "failed", message, transfers: [] });\n` },
      { file: "src/chains/example.ts", code: `export function failed(message: string) {\n  return { status: "failed" as const, message, transfers: [] };\n}\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id, status: "confirmed" }, { $set: { swap_quoted_at: now } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.find({ status: { $in: ["expired"] }, watch_until: { $ne: null }, transfers: { $elemMatch: { status: "confirmed" } } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.countDocuments({ "timestamps.completed": { $gte: since }, status_log: { $size: 0 } });\n` },
      { file: "src/routes/example.ts", code: `export const view = (invoice: { status: string; timestamps: object }) => ({ status: invoice.status, timestamps: invoice.timestamps });\n` },
      { file: "src/invoice/example.ts", code: `const { status, watch_until, status_log, "timestamps.completed": done } = invoice;\nexport { status, watch_until, status_log, done };\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { "timestamps.chosen": now, "swap.status": "SUCCESS" } });\n` },
      { file: "src/webhooks/example.ts", code: `await Invoice.updateOne({ invoice_id: id }, { $set: { notified_status: "x", notified_status_log: 2 } });\n` },
      { file: "src/invoice/example.ts", code: `await Invoice.create({ invoice_id: id, ...newInvoiceStatus(now) });\n` },
      { file: "src/webhooks/example.ts", code: `await WebhookEvent.updateOne({ eventId }, { $setOnInsert: { eventId, status: "completed" } }, { upsert: true }).exec();\n` },
      { file: "src/sessions/example.ts", code: `await Session.updateOne({ id }, { $set: { status: "active" } });\nconst reply = { status: 200 };\nexport { reply };\n` },
      { file: "src/invoice/invoice-status.ts", exactPath: true, code: `const $set: Record<string, unknown> = {};\n$set.status = "completed";\nawait Invoice.updateOne({}, { $set: { status: "x" }, $push: { status_log: {} } });\n` },
      { file: "src/database/example.ts", code: `await Invoice.create({ invoice_id: id, status: "waiting", status_log: [] });\n` },
      { file: "tests/invoice/example.test.ts", code: `await db.collection("invoices").updateOne({}, { $set: { status: "completed", watch_until: null } });\n` },
    ],
  },
  {
    rule: "architecture/swap-status-via-deposit-payout",
    bad: [
      { file: "src/invoice/example.ts", code: `export const reply = await ports.swap.status(ref);\n` },
      { file: "src/invoice/example.ts", code: `export const reply = await watch.ports.swap!.status(ref);\n` },
      { file: "src/routes/example.ts", code: `export const reply = await swap.status(ref);\n` },
      { file: "src/invoice/example.ts", code: `export const reply = await ports.swap["status"](ref);\n` },
    ],
    good: [
      { file: "src/invoice/deposit-payout.ts", exactPath: true, code: `export const reply = await ports.swap.status(ref);\n` },
      { file: "src/swap/example.ts", code: `export const status = async (swap: Ref) => await owner(swap).status(swap);\n` },
      { file: "src/invoice/example.ts", code: `export const quote = await ports.swap.quote(request);\nexport const code = order.status(ref);\n` },
      { file: "tests/invoice/example.test.ts", code: `export const reply = await swap.port.status(ref);\nexport const other = await t.swap.status(ref);\n` },
    ],
  },
  {
    rule: "architecture/late-note-via-deposit-payout",
    bad: [
      { file: "src/invoice/example.ts", code: `import { LATE_PAYMENT_NOTE_PREFIX } from "../swap/near.js";\nexport const late = LATE_PAYMENT_NOTE_PREFIX;\n` },
      { file: "src/invoice/example.ts", code: `import { LATE_PAYMENT_NOTE_PREFIX as LATE } from "../swap/near.js";\nexport const late = LATE;\n` },
      { file: "src/invoice/example.ts", code: `import * as near from "../swap/near.js";\nexport const late = near.LATE_PAYMENT_NOTE_PREFIX;\n` },
      { file: "src/invoice/example.ts", code: `export { LATE_PAYMENT_NOTE_PREFIX } from "../swap/near.js";\n` },
      { file: "src/invoice/example.ts", code: `export const isLate = (note: string) => note.indexOf("Late payment:") >= 0;\n` },
      { file: "src/chains/example.ts", code: `export const note = (extra: bigint) => \`Late payment: \${extra} more\`;\n` },
    ],
    good: [
      { file: "src/invoice/deposit-payout.ts", exactPath: true, code: `import { LATE_PAYMENT_NOTE_PREFIX } from "../swap/near.js";\nexport const late = LATE_PAYMENT_NOTE_PREFIX;\n` },
      { file: "src/transactions/ton.ts", exactPath: true, code: `import { LATE_PAYMENT_NOTE_PREFIX } from "../swap/near.js";\nexport const note = \`\${LATE_PAYMENT_NOTE_PREFIX} at least 5 nanoton\`;\n` },
      { file: "src/swap/near.ts", exactPath: true, code: `export const LATE_PAYMENT_NOTE_PREFIX = "Late payment:";\n` },
      { file: "src/invoice/example.ts", code: `import { reviewNote } from "./deposit-payout.js";\nexport const note = reviewNote(current, "A late fee was charged.");\n` },
      { file: "tests/invoice/example.test.ts", code: `export const LATE = "Late payment: at least 7 sat";\n` },
    ],
  },
  {
    rule: "architecture/payout-via-deposit-payout",
    bad: [
      { file: "src/invoice/example.ts", code: `export const result = await adapter.payout(request);\n` },
      { file: "src/invoice/example.ts", code: `export const result = await watch.adapter!.payout(request);\n` },
      { file: "src/scripts/example.ts", code: `export const result = await chains.btc?.payout(request);\n` },
      { file: "src/invoice/example.ts", code: `import { payoutSplit } from "../money/payout-split.js";\nexport const split = payoutSplit({ feeRate });\n` },
      { file: "src/invoice/example.ts", code: `import * as money from "../money/payout-split.js";\nexport const split = money.payoutSplit({ feeRate });\n` },
      { file: "src/invoice/example.ts", code: `import { payIntoSwap } from "./swap-payout.js";\nexport { payIntoSwap };\n` },
      { file: "src/invoice/example.ts", code: `import { seenDelivery as seen } from "./swap-payout.js";\nexport { seen };\n` },
      { file: "src/invoice/example.ts", code: `export { hintSwapStart } from "./swap-payout.js";\n` },
    ],
    good: [
      { file: "src/invoice/deposit-payout.ts", exactPath: true, code: `import { payoutSplit } from "../money/payout-split.js";\nexport const split = payoutSplit({ feeRate });\nexport const result = await adapter.payout(request);\n` },
      { file: "src/invoice/swap-payout.ts", exactPath: true, code: `export async function payIntoSwap() {\n  return await adapter.payout(request);\n}\n` },
      { file: "src/invoice/example.ts", code: `import { sendPayout } from "./deposit-payout.js";\nawait sendPayout(input);\nawait adapter.afterPayout(request);\n` },
      { file: "src/invoice/example.ts", code: `import { maxLossOf, refundToOf } from "./swap-payout.js";\nexport { maxLossOf, refundToOf };\n` },
      { file: "src/invoice/example.ts", code: `import { parseFeeRate, payerPaysAskedAmount } from "../money/payout-split.js";\nexport { parseFeeRate, payerPaysAskedAmount };\n` },
      { file: "tests/chains/example.test.ts", code: `import { payoutSplit } from "../../src/money/payout-split.js";\nexport const result = await adapter.payout({ split: payoutSplit({ feeRate }) });\n` },
    ],
  },
  {
    rule: "architecture/invoice-without-http",
    bad: [
      { file: "src/invoice/example.ts", code: `import type { Response } from "express";\nexport type { Response };\n` },
      { file: "src/invoice/nested/example.ts", code: `import { Router } from "express";\nexport { Router };\n` },
      { file: "src/invoice/example.ts", code: `import { answerCancel } from "../routes/cancel-response.js";\nexport { answerCancel };\n` },
      { file: "src/invoice/example.ts", code: `export { publicRateLimit } from "../middleware/public-rate-limit.js";\n` },
      { file: "src/invoice/example.ts", code: `export function refuse(res: Response) {\n  return res;\n}\n` },
      { file: "src/invoice/example.ts", code: `export function refuse(res: any) {\n  return res.status(503).json({ error: "no price" });\n}\n` },
      { file: "src/invoice/example.ts", code: `export function refuse(res: any) {\n  return res.sendStatus(409);\n}\n` },
    ],
    good: [
      { file: "src/invoice/example.ts", code: `export const state = await order.status("ref");\n` },
      { file: "src/invoice/example.ts", code: `const response = await fetch("https://example.com");\nexport const ok = response.status === 200 && (await response.json());\n` },
      { file: "src/invoice/example.ts", code: `import { quoteInvoice } from "./coin-quote.js";\nexport const quoted = await quoteInvoice(input);\n` },
      { file: "src/routes/example.ts", code: `import type { Response } from "express";\nexport function refuse(res: Response) {\n  return res.status(503).json({});\n}\n` },
    ],
  },
  {
    rule: "architecture/routes-quote-via-coin-quote",
    bad: [
      { file: "src/routes/example.ts", code: `import { askedAmountFor } from "../invoice/payer-pays.js";\nexport { askedAmountFor };\n` },
      { file: "src/routes/pay/example.ts", code: `import { minInvoiceAmount } from "../../invoice/minimum-amount.js";\nexport { minInvoiceAmount };\n` },
      { file: "src/routes/example.ts", code: `import { newDepositOrUnavailable } from "../invoice/new-deposit.js";\nexport { newDepositOrUnavailable };\n` },
      { file: "src/routes/example.ts", code: `import { estimatePayoutNetworkCost } from "../invoice/network-cost.js";\nexport { estimatePayoutNetworkCost };\n` },
      { file: "src/routes/example.ts", code: `export { getPrice } from "../invoice/price.function.js";\n` },
      { file: "src/routes/invoice/example.ts", code: `import type { FxRate } from "../../invoice/fx-rates.js";\nexport type { FxRate };\n` },
      { file: "src/routes/invoice/example.ts", code: `import { lockPrice } from "../../invoice/pricing.js";\nexport { lockPrice };\n` },
      { file: "src/routes/invoice/example.ts", code: `import * as pricing from "../../invoice/pricing.js";\nexport const lock = pricing.lockPrice;\n` },
      { file: "src/routes/example.ts", code: `export { lockPrice as lock } from "../invoice/pricing.js";\n` },
    ],
    good: [
      { file: "src/routes/invoice/example.ts", code: `import { coinsAtLeastMinimum, quoteInvoice } from "../../invoice/coin-quote.js";\nexport { coinsAtLeastMinimum, quoteInvoice };\n` },
      { file: "src/routes/pay/example.ts", code: `import { lockedRateView, parsePriceUnit, priceView } from "../../invoice/pricing.js";\nexport { lockedRateView, parsePriceUnit, priceView };\n` },
      { file: "src/invoice/example.ts", code: `import { askedAmountFor } from "./payer-pays.js";\nimport { lockPrice } from "./pricing.js";\nexport { askedAmountFor, lockPrice };\n` },
      { file: "src/example.ts", code: `import { estimatePayoutNetworkCost } from "./invoice/network-cost.js";\nexport { estimatePayoutNetworkCost };\n` },
    ],
  },
  {
    rule: "architecture/saved-tx-lookup-via-port",
    bad: [
      { file: "src/transactions/example.ts", code: `export const receipt = await rpc.call("eth_getTransactionReceipt", [txid]);\n` },
      { file: "src/transactions/example.ts", code: `export const known = await rpc.call("eth_getTransactionByHash", [txid]);\n` },
      { file: "src/chains/example.ts", code: `export const info = await api.post(solid ? "/walletsolidity/gettransactioninfobyid" : "/wallet/gettransactioninfobyid", { value: txid });\n` },
      { file: "src/transactions/example.ts", code: `export const status = await rpc.call(\`getSignatureStatuses\`, [[signature], { searchTransactionHistory: true }]);\n` },
      { file: "src/transactions/evm.ts", exactPath: true, code: `export const receipt = await rpc.call("eth_getTransactionReceipt", [txid]);\n` },
    ],
    good: [
      { file: "src/transactions/evm-saved-tx.ts", exactPath: true, code: `export const receipt = await rpc.call("eth_getTransactionReceipt", [txid]);\nexport const known = await rpc.call("eth_getTransactionByHash", [txid]);\n` },
      { file: "src/transactions/tron-saved-tx.ts", exactPath: true, code: `export const info = await api.post("/walletsolidity/gettransactioninfobyid", { value: txid });\n` },
      { file: "src/transactions/sol-saved-tx.ts", exactPath: true, code: `export const status = await rpc.call("getSignatureStatuses", [[signature]]);\n` },
      { file: "src/transactions/example.ts", code: `export const info = await api.post("/wallet/gettransactioninfobyid", { value: txid });\n` },
      { file: "src/transactions/example.ts", code: `import { evmSavedTxFate } from "./evm-saved-tx.js";\nexport const found = await evmSavedTxFate(rpc, chain, tx, sender);\n` },
      { file: "tests/chains/example.test.ts", code: `export const reply = method === "eth_getTransactionReceipt" ? null : undefined;\n` },
    ],
  },
  {
    rule: "architecture/comment-policy",
    bad: [
      { file: "src/invoice/example.ts", code: `/** The platform's share of a deposit. */\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// The platform's share of a deposit.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `export const fee = 1n; // in satoshi\n` },
      { file: "src/invoice/example.ts", code: `/* WHY: a block comment, even with the prefix. */\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// DECISION: fee charged once.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// why: lower case is not the prefix.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// WHY: a reason may take two lines,\n// this is the second,\n// and a third is too many.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `export const fee = 1n; // WHY: a trailing reason\n// does not carry on to the next line.\n` },
      { file: "src/invoice/example.ts", code: `// TODO: remove after the migration.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// export const old = 0n;\nexport const fee = 1n;\n` },
      { file: "tests/invoice/example.test.ts", code: `// Calls the payout twice.\nexport const calls = 2;\n` },
      { file: "tests/invoice/example.test.ts", code: `/** A deposit holding 1,000 sat. */\nexport const funded = 1_000n;\n` },
      { file: "lint/example.js", code: `// Resolves paths from the repo root.\nexport const root = ".";\n` },
    ],
    good: [
      { file: "src/invoice/example.ts", code: `// WHY: the provider must get exactly the quoted amount.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `// WHY: a reason may take two lines:\n// this is the second.\nexport const fee = 1n;\n` },
      { file: "src/invoice/example.ts", code: `export const fee = 1n; // WHY: a trailing reason.\n` },
      { file: "src/invoice/example.ts", code: `// @ts-expect-error the old field is gone\nexport const fee: bigint = invoice.old_fee;\n` },
      { file: "src/chains/example.ts", code: `// oxlint-disable-next-line architecture/core-not-import-express\nimport express from "express";\nexport { express };\n` },
      { file: "src/types/example.ts", code: `/// <reference types="node" />\nexport const fee = 1n;\n` },
      { file: "src/scripts/example.ts", code: `#!/usr/bin/env node\nexport const fee = 1n;\n` },
      { file: "src/database/example.ts", code: `/** A plain description of the model. */\n// And a plain line comment.\nexport const schema = {};\n` },
      { file: "tests/invoice/example.test.ts", code: `// DECISION: fee charged once (owner, 2026-11-19).\nexport const fee = 0n;\n` },
      { file: "tests/invoice/example.test.ts", code: `// WHY: each pass looks at every open invoice.\nexport const passes = 1;\n` },
      { file: "tests/invoice/example.test.ts", code: `// @ts-expect-error\nexport const fee: bigint = "1";\n` },
      { file: "lint/example.js", code: `// WHY: paths resolve from the plugin's own folder.\nexport const root = ".";\n` },
      { file: "src/invoice/example.ts", code: `export const note = "// not a comment";\nexport const url = "https://example.com/*";\n` },
    ],
  },
];

interface Snippet {
  rule: string;
  expectBad: boolean;
  file: string;
  code: string;
  exactPath?: boolean;
  lintedAs: string;
}

const snippets: Snippet[] = cases.flatMap(({ rule, bad, good }): Omit<Snippet, "lintedAs">[] => [
  ...bad.map(({ file, code, exactPath }) => ({ rule, expectBad: true, file, code, exactPath })),
  ...good.map(({ file, code, exactPath }) => ({ rule, expectBad: false, file, code, exactPath })),
]).map((snippet, index) => {
  if (snippet.exactPath) return { ...snippet, lintedAs: snippet.file };
  const extension = snippet.file.endsWith(".test.ts") ? ".test.ts" : path.extname(snippet.file);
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
