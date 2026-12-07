import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import type { Db } from "mongodb";

import { connectToMongoDb, disconnectFromMongoDB } from "../../src/infrastructure/database/mongodb.js";
import { moveInvoice, moveInvoices, newInvoiceStatus, type InvoiceStatus } from "../../src/invoice/invoice-status.js";
import { WATCH_AFTER_CLOSE_MS } from "../../src/invoice/watch-window.js";
import { sealSecret } from "../../src/security/secret-envelope.js";
import { runWebhookPass } from "../../src/webhooks/webhook-pass.js";

// The one module that changes an invoice's status: what each change writes,
// what it refuses, and that the webhook pass announces each change once.
// Needs a test database: MONGODB_URI=… MONGODB_DATABASE=merchant_test

const NOW = Date.parse("2026-12-08T12:00:00Z");
const EARLIER = NOW - 60_000;

const STATUSES: InvoiceStatus[] = [
  "waiting",
  "underpaid",
  "confirming",
  "confirmed",
  "processing",
  "completed",
  "failed",
  "expired",
  "cancelled",
];

const ALLOWED: [InvoiceStatus, InvoiceStatus][] = [
  ["waiting", "underpaid"],
  ["waiting", "confirming"],
  ["waiting", "confirmed"],
  ["waiting", "expired"],
  ["waiting", "cancelled"],
  ["underpaid", "waiting"],
  ["underpaid", "confirming"],
  ["underpaid", "confirmed"],
  ["underpaid", "expired"],
  ["confirming", "waiting"],
  ["confirming", "underpaid"],
  ["confirming", "confirmed"],
  ["confirmed", "processing"],
  ["confirmed", "completed"],
  ["confirmed", "failed"],
  ["processing", "completed"],
  ["processing", "failed"],
];

const isAllowed = (from: InvoiceStatus, to: InvoiceStatus) => ALLOWED.some(([f, t]) => f === from && t === to);

const TIMESTAMPED = new Set<InvoiceStatus>(["confirming", "confirmed", "processing", "completed", "failed", "expired", "cancelled"]);
const ALWAYS_WATCHED = new Set<InvoiceStatus>(["expired", "cancelled", "completed"]);

let db: Db;
const invoiceIds: string[] = [];
const userIds: string[] = [];

before(async () => {
  db = await connectToMongoDb();
});

after(async () => {
  await db.collection("invoices").deleteMany({ invoice_id: { $in: invoiceIds } });
  await db.collection("users").deleteMany({ user_id: { $in: userIds } });
  await db.collection("webhook_events").deleteMany({ invoiceId: { $in: invoiceIds } });
  await disconnectFromMongoDB();
});

async function invoiceIn(status: InvoiceStatus, extra: Record<string, unknown> = {}, userId = "no-user") {
  const invoiceId = randomUUID();
  invoiceIds.push(invoiceId);
  await db.collection("invoices").insertOne({
    invoice_id: invoiceId,
    user_id: userId,
    status,
    notified_status: status,
    crypto: "btc",
    to_crypto: "btc",
    amount: "100000",
    amount_fiat: "2500",
    paid_amount: "0",
    address: `deposit-${invoiceId}`,
    review_reason: "",
    status_log: [{ from: "", to: status, at: EARLIER }],
    notified_status_log: 1,
    watch_until: null,
    timestamps: { created: EARLIER, waiting: EARLIER },
    ...extra,
  });
  return invoiceId;
}

async function stored(invoiceId: string) {
  const found = await db.collection("invoices").findOne({ invoice_id: invoiceId }, { projection: { _id: 0 } });
  assert.ok(found, `invoice ${invoiceId} is missing`);
  return found;
}

describe("moving an invoice from one status to another", () => {
  for (const [from, to] of ALLOWED) {
    it(`${from} → ${to} writes the status, its time, one log entry and the watch window in one update`, async () => {
      const invoiceId = await invoiceIn(from);
      const before = await stored(invoiceId);

      const moved = await moveInvoice({ invoiceId, from, to, at: NOW, watchDeposit: true });

      assert.equal(moved, from);
      const after = await stored(invoiceId);
      assert.equal(after.status, to);
      assert.deepEqual(after.status_log, [...before.status_log, { from, to, at: NOW }]);
      if (TIMESTAMPED.has(to)) {
        assert.deepEqual(after.timestamps, { ...before.timestamps, [to]: NOW });
      } else {
        assert.deepEqual(after.timestamps, before.timestamps);
      }
      const watched = ALWAYS_WATCHED.has(to) || to === "failed";
      assert.equal(after.watch_until, watched ? NOW + WATCH_AFTER_CLOSE_MS : null);
    });
  }

  it("watches a failed invoice's deposit only when the caller says its money comes back there", async () => {
    const watchedId = await invoiceIn("processing");
    const unwatchedId = await invoiceIn("processing");

    await moveInvoice({ invoiceId: watchedId, from: "processing", to: "failed", at: NOW, watchDeposit: true });
    await moveInvoice({ invoiceId: unwatchedId, from: "processing", to: "failed", at: NOW, watchDeposit: false });

    assert.equal((await stored(watchedId)).watch_until, NOW + WATCH_AFTER_CLOSE_MS);
    assert.equal((await stored(unwatchedId)).watch_until, null);
    assert.equal((await stored(unwatchedId)).timestamps.failed, NOW);
  });

  it("writes the caller's other fields and counters in the same update", async () => {
    const invoiceId = await invoiceIn("confirmed", { swap: { version: 2 } });

    await moveInvoice({
      invoiceId,
      from: "confirmed",
      to: "processing",
      at: NOW,
      set: { review_reason: "saved", "tx.out": "txid-1" },
      inc: { "swap.version": 1 },
    });

    const after = await stored(invoiceId);
    assert.equal(after.status, "processing");
    assert.equal(after.review_reason, "saved");
    assert.equal(after.tx.out, "txid-1");
    assert.equal(after.swap.version, 3);
  });

  it("writes nothing and logs nothing when the invoice is not in the `from` status", async () => {
    const invoiceId = await invoiceIn("processing");
    const before = await stored(invoiceId);

    const moved = await moveInvoice({ invoiceId, from: "confirmed", to: "failed", at: NOW, watchDeposit: false, set: { review_reason: "x" } });

    assert.equal(moved, undefined);
    assert.deepEqual(await stored(invoiceId), before);
  });

  it("writes nothing when the caller's extra filter does not match", async () => {
    const invoiceId = await invoiceIn("waiting", { paid_amount: "5" });
    const before = await stored(invoiceId);

    const moved = await moveInvoice({ invoiceId, from: "waiting", to: "cancelled", at: NOW, where: { paid_amount: "0" } });

    assert.equal(moved, undefined);
    assert.deepEqual(await stored(invoiceId), before);
  });

  it("tries each `from` status in the order given and logs the one that matched", async () => {
    const invoiceId = await invoiceIn("processing");

    const moved = await moveInvoice({ invoiceId, from: ["confirmed", "processing"], to: "completed", at: NOW });

    assert.equal(moved, "processing");
    const after = await stored(invoiceId);
    assert.equal(after.status, "completed");
    assert.deepEqual(after.status_log.slice(-1), [{ from: "processing", to: "completed", at: NOW }]);
    assert.equal(after.status_log.length, 2);
  });

  it("keeps the status when `to` is the status it is in: only the other fields, no log, no time", async () => {
    const invoiceId = await invoiceIn("processing");
    const before = await stored(invoiceId);

    const moved = await moveInvoice({ invoiceId, from: ["processing", "confirmed"], to: "processing", at: NOW, set: { review_reason: "still paying" } });

    assert.equal(moved, "processing");
    assert.deepEqual(await stored(invoiceId), { ...before, review_reason: "still paying" });
  });

  it("moves every invoice a batch filter matches, each with its log entry", async () => {
    const tag = randomUUID();
    const first = await invoiceIn("waiting", { crypto: "", tag });
    const second = await invoiceIn("waiting", { crypto: "", tag });
    const paid = await invoiceIn("underpaid", { crypto: "", tag });

    const count = await moveInvoices({ where: { tag }, from: "waiting", to: "expired", at: NOW });

    assert.equal(count, 2);
    for (const invoiceId of [first, second]) {
      const after = await stored(invoiceId);
      assert.equal(after.status, "expired");
      assert.equal(after.timestamps.expired, NOW);
      assert.equal(after.watch_until, NOW + WATCH_AFTER_CLOSE_MS);
      assert.deepEqual(after.status_log.slice(1), [{ from: "waiting", to: "expired", at: NOW }]);
    }
    assert.equal((await stored(paid)).status, "underpaid");
  });

  it("gives a new invoice its first status, its time and its first log entry", () => {
    assert.deepEqual(newInvoiceStatus(NOW), {
      status: "waiting",
      timestamps: { created: NOW, waiting: NOW },
      status_log: [{ from: "", to: "waiting", at: NOW }],
    });
  });
});

describe("refusing a status change the module does not allow", () => {
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      if (from === to || isAllowed(from, to)) continue;
      it(`refuses ${from} → ${to} and writes nothing`, async () => {
        const invoiceId = await invoiceIn(from);
        const before = await stored(invoiceId);

        await assert.rejects(
          moveInvoice({ invoiceId, from, to: to as never, at: NOW, watchDeposit: true }),
          new RegExp(`${from} → ${to} is not an allowed invoice status change`),
        );

        assert.deepEqual(await stored(invoiceId), before);
      });
    }
  }

  it("refuses an unlisted change at compile time when both statuses are known", async () => {
    const invoiceId = await invoiceIn("completed");
    await assert.rejects(
      // @ts-expect-error completed is final
      moveInvoice({ invoiceId, from: "completed", to: "failed", at: NOW, watchDeposit: false }),
      /not an allowed invoice status change/,
    );
  });

  it("refuses a failed status without being told whether to watch the deposit", async () => {
    const invoiceId = await invoiceIn("confirmed");
    await assert.rejects(
      // @ts-expect-error watchDeposit is required for "failed"
      moveInvoice({ invoiceId, from: "confirmed", to: "failed", at: NOW }),
      /say whether to watch the deposit/,
    );
    assert.equal((await stored(invoiceId)).status, "confirmed");
  });

  for (const field of ["status", "status_log", "watch_until", "timestamps", "timestamps.completed"]) {
    it(`refuses other fields that would write "${field}" itself`, async () => {
      const invoiceId = await invoiceIn("confirmed");
      const before = await stored(invoiceId);

      await assert.rejects(
        moveInvoice({ invoiceId, from: "confirmed", to: "processing", at: NOW, set: { [field]: "x" } as never }),
        new RegExp(`"${field}" is written by the status change itself`),
      );
      await assert.rejects(
        moveInvoice({ invoiceId, from: "confirmed", to: "processing", at: NOW, inc: { [field]: 1 } as never }),
        new RegExp(`"${field}" is written by the status change itself`),
      );

      assert.deepEqual(await stored(invoiceId), before);
    });
  }
});

describe("announcing changes made through the module", () => {
  it("announces each change once, in order, with no duplicates on the next pass", async () => {
    const userId = randomUUID();
    userIds.push(userId);
    await db.collection("users").insertOne({
      user_id: userId,
      webhook_url: "https://shop.example/hook",
      webhook_secret: sealSecret("webhook-secret", "whsec_status_module_test"),
    });
    const invoiceId = await invoiceIn("waiting", {}, userId);
    const posts: string[] = [];
    const ports = {
      now: () => NOW,
      isAllowedDestination: async () => true,
      post: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if (body.invoiceId === invoiceId) posts.push(body.status);
        return new Response(null, { status: 200 });
      },
    };

    await moveInvoice({ invoiceId, from: "waiting", to: "underpaid", at: NOW });
    await moveInvoice({ invoiceId, from: "underpaid", to: "confirming", at: NOW + 1 });
    await moveInvoice({ invoiceId, from: "confirming", to: "confirmed", at: NOW + 2 });
    await moveInvoice({ invoiceId, from: ["processing", "confirmed"], to: "processing", at: NOW + 3 });
    await moveInvoice({ invoiceId, from: "processing", to: "completed", at: NOW + 4 });
    await runWebhookPass(ports);
    await runWebhookPass(ports);

    const events = await db.collection("webhook_events").find({ invoiceId }).sort({ eventId: 1 }).toArray();
    assert.deepEqual(
      events.map((e) => e.status),
      ["underpaid", "confirming", "confirmed", "processing", "completed"],
    );
    assert.deepEqual(posts, ["underpaid", "confirming", "confirmed", "processing", "completed"]);
  });
});
