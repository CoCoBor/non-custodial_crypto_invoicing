import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import type { Db } from "mongodb";

import type { ChainAdapter, ChainPayment, PayoutRequest, PayoutResult } from "../../src/chains/adapter.js";
import { connectToMongoDb, disconnectFromMongoDB } from "../../src/infrastructure/database/mongodb.js";
import { refundRouteSlot } from "../../src/invoice/closed-watch.js";
import { followSwap, sendPayout, type PayoutPorts, type PayoutSlot, type PayoutTarget } from "../../src/invoice/deposit-payout.js";
import { merchantPayoutSlot } from "../../src/invoice/invoice.watcher.js";
import { fakeSwap } from "../helpers/fake-swap.js";

// The deposit-payout routine run against both of its slots: the merchant
// payout (the invoice's own fields) and a refund route (refund_routes[n]).
// Each case is written once and run for both, so the two flows are shown to
// pay out and follow a swap alike; only what each final step is called
// differs. Chains and the swap provider are faked at their ports.
// Needs a test database: MONGODB_URI=… MONGODB_DATABASE=merchant_test.

const NOW = Date.parse("2026-12-08T12:00:00Z");
const HOUR = 60 * 60_000;
const RECEIVED = 100_000n;
const COST = 1_000n;
// F1 at 5%: 5,000 to the platform, 94,000 to the destination.
const FEE_RATE = 5_000_000n;
const FEE = 5_000n;
const SENT = RECEIVED - FEE - COST;
const PLATFORM = "platform-btc";
const DESTINATION = "merchant-btc";
const RECIPIENT = "0x000000000000000000000000000000000000dEaD";
const LATE = "Late payment: at least 7 sat reached the deposit after the payout was signed and went to the platform wallet.";

let db: Db;
const invoiceIds: string[] = [];

before(async () => {
  db = await connectToMongoDb();
});

after(async () => {
  await db.collection("invoices").deleteMany({ invoice_id: { $in: invoiceIds } });
  await disconnectFromMongoDB();
});

function setUp() {
  let now = NOW;
  let counter = 0;
  let answer: ((request: PayoutRequest) => PayoutResult | undefined) | undefined;
  const deliveries: ChainPayment[] = [];

  async function payout(request: PayoutRequest): Promise<PayoutResult> {
    const scripted = answer?.(request);
    if (scripted) return scripted;
    if (request.checkpoint) return { status: "paid", transfers: request.checkpoint.plan.transfers };
    const split = request.split(RECEIVED, COST);
    if (split === undefined) return { status: "too_small", reason: "fake: too small" };
    counter += 1;
    const txid = `btc-tx-${counter}`;
    const plan = {
      transfers: [
        { kind: request.destinationKind, to: request.destination, amount: split.merchantAmount, txid },
        { kind: "platform_fee" as const, to: PLATFORM, amount: split.platformFee, txid },
      ],
      platformFee: split.platformFee,
      networkCost: COST,
    };
    if (!(await request.saveCheckpoint({ state: `signed-${txid}`, plan }))) return { status: "pending", reason: "not saved" };
    return { status: "pending", reason: "broadcast" };
  }

  const btc: ChainAdapter = {
    asset: "btc",
    requiredConfirmations: 1,
    isValidAddress: (address) => address.startsWith("merchant-") || address.startsWith("swap-deposit-"),
    canPayOutAs: (receive) => receive === "btc",
    newDeposit: async () => {
      throw new Error("not used");
    },
    getPayments: async () => [],
    estimateNetworkCost: async () => COST,
    payout,
  };
  const usdceth: ChainAdapter = {
    ...btc,
    asset: "usdceth",
    isValidAddress: (address) => address.startsWith("0x"),
    canPayOutAs: (receive) => receive === "usdceth",
    getPayments: async () => [...deliveries],
  };
  const swap = fakeSwap({ now: () => now });
  const ports: PayoutPorts = { now: () => now, chains: { btc, usdceth }, swap: swap.port };

  return {
    btc,
    swap,
    ports,
    later(ms: number) {
      now += ms;
    },
    /** The adapter's next answers, instead of saving and sending. */
    answer(next: (request: PayoutRequest) => PayoutResult | undefined) {
      answer = next;
    },
    deliver(txid: string, amount: bigint) {
      deliveries.push({ txid, amount, confirmations: 1 });
    },
  };
}

type Harness = ReturnType<typeof setUp>;

type View = {
  state: string;
  transfers: string[][];
  swap: Record<string, unknown> | undefined;
  review: string;
};

type Flow = {
  name: string;
  destinationKind: string;
  /** What the flow calls each point the routine reaches. */
  states: { unsaved: string; saved: string; paid: string; inSwap: string; delivered: string; refunded: string; failed: string };
  /** An invoice whose deposit holds RECEIVED, due a new payout of this flow. */
  arrange(fields: { swap: boolean; review?: string }): Promise<{ invoiceId: string; address: string }>;
  slot(t: Harness, invoiceId: string, swap: boolean): Promise<PayoutSlot>;
  view(invoiceId: string): Promise<View>;
};

function sealedKey() {
  return { keyVersion: 1, initialisationVector: randomBytes(12), authenticationTag: randomBytes(16), ciphertext: randomBytes(32) };
}

async function insertInvoice(fields: Record<string, unknown>, swap: boolean) {
  const invoiceId = randomUUID();
  invoiceIds.push(invoiceId);
  const address = `deposit-${invoiceId}`;
  await db.collection("invoices").insertOne({
    invoice_id: invoiceId,
    user_id: randomUUID(),
    mode: swap ? "swap" : "fixed",
    crypto: "btc",
    to_crypto: swap ? "usdceth" : "btc",
    to_address: swap ? RECIPIENT : DESTINATION,
    amount: RECEIVED.toString(),
    asked_amount: RECEIVED.toString(),
    amount_fiat: "6500",
    paid_amount: RECEIVED.toString(),
    address,
    lifetime: 30,
    fee_rate: "0.05",
    private: { private_key: sealedKey() },
    ...fields,
  });
  return { invoiceId, address };
}

const asRows = (transfers: unknown) =>
  ((transfers as { kind: string; to: string; amount: string; status: string }[] | undefined) ?? []).map((t) => [
    t.kind,
    t.to,
    t.amount,
    t.status,
  ]);

const merchantPayout: Flow = {
  name: "merchant payout",
  destinationKind: "merchant_payout",
  states: { unsaved: "confirmed", saved: "processing", paid: "completed", inSwap: "processing", delivered: "completed", refunded: "failed", failed: "failed" },
  async arrange({ swap, review }) {
    return await insertInvoice(
      {
        status: "confirmed",
        review_reason: review ?? "",
        payments: [{ txid: "pay-1", amount: RECEIVED.toString(), first_seen_at: NOW - HOUR, confirmations: 1, on_time: true }],
        timestamps: { created: NOW - 2 * HOUR, waiting: NOW - 2 * HOUR, confirmed: NOW - HOUR },
      },
      swap,
    );
  },
  async slot(t, invoiceId) {
    const slot = await merchantPayoutSlot(invoiceId, t.ports);
    assert.ok(slot, "the invoice is paying out");
    return slot;
  },
  async view(invoiceId) {
    const invoice = await db.collection("invoices").findOne({ invoice_id: invoiceId });
    return {
      state: invoice?.status,
      transfers: asRows(invoice?.transfers),
      swap: invoice?.swap ?? undefined,
      review: invoice?.review_reason ?? "",
    };
  },
};

const refundRoute: Flow = {
  name: "refund route",
  destinationKind: "refund_route",
  states: { unsaved: "(no route)", saved: "processing", paid: "paid", inSwap: "swapping", delivered: "paid", refunded: "refunded", failed: "failed" },
  async arrange({ swap, review }) {
    return await insertInvoice(
      {
        status: "expired",
        outcome: "",
        review_reason: review ?? "",
        watch_until: NOW + 7 * 24 * HOUR,
        watch_version: 0,
        payments: [{ txid: "late-1", amount: RECEIVED.toString(), first_seen_at: NOW - HOUR, confirmations: 1, on_time: false }],
        transfers: [],
        refund_routes: [],
        timestamps: { created: NOW - 3 * HOUR, waiting: NOW - 3 * HOUR, expired: NOW - 2 * HOUR },
      },
      swap,
    );
  },
  async slot(t, invoiceId, swap) {
    const slot = await refundRouteSlot(invoiceId, t.btc, t.ports, swap ? "swap_to_receive_coin" : "refund_address");
    assert.ok(slot, "the invoice is watched");
    return slot;
  },
  async view(invoiceId) {
    const invoice = await db.collection("invoices").findOne({ invoice_id: invoiceId });
    const route = invoice?.refund_routes?.[0];
    return {
      state: route?.state ?? "(no route)",
      transfers: asRows((invoice?.transfers ?? []).filter((t: { payout?: number }) => t.payout === 1)),
      swap: route?.swap ?? undefined,
      review: invoice?.review_reason ?? "",
    };
  },
};

const DEPOSIT_KEY = { kind: "subaddress", index: 0 } as const;

async function send(t: Harness, flow: Flow, invoiceId: string, swap: boolean, target?: PayoutTarget) {
  await sendPayout({ slot: await flow.slot(t, invoiceId, swap), adapter: t.btc, depositKey: DEPOSIT_KEY, feeRate: FEE_RATE, ...(target && { target }), ports: t.ports });
}

const direct: PayoutTarget = { kind: "address", destination: DESTINATION, received: RECEIVED };
const intoUsdc: PayoutTarget = { kind: "swap", to: "usdceth", recipient: RECIPIENT, maxLossBps: 250, received: RECEIVED };

/** A new swap payout, saved and then proven: the deposit reached the provider. */
async function reachSwap(t: Harness, flow: Flow, review?: string) {
  const { invoiceId, address } = await flow.arrange({ swap: true, ...(review !== undefined && { review }) });
  await send(t, flow, invoiceId, true, intoUsdc);
  await send(t, flow, invoiceId, true);
  return { invoiceId, address };
}

async function follow(t: Harness, flow: Flow, invoiceId: string) {
  await followSwap({ slot: await flow.slot(t, invoiceId, true), ports: t.ports });
}

const lateNotes = (review: string) => review.split("Late payment:").length - 1;

for (const flow of [merchantPayout, refundRoute]) {
  describe(`the deposit payout, as the ${flow.name}`, () => {
    it("sends directly: saves the plan before sending, then records the transfers once they landed", async () => {
      const t = setUp();
      const { invoiceId } = await flow.arrange({ swap: false });

      await send(t, flow, invoiceId, false, direct);

      let view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.saved);
      assert.deepEqual(view.transfers, [
        [flow.destinationKind, DESTINATION, SENT.toString(), "pending"],
        ["platform_fee", PLATFORM, FEE.toString(), "pending"],
      ]);

      await send(t, flow, invoiceId, false);

      view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.paid);
      assert.deepEqual(view.transfers, [
        [flow.destinationKind, DESTINATION, SENT.toString(), "confirmed"],
        ["platform_fee", PLATFORM, FEE.toString(), "confirmed"],
      ]);
    });

    it("sends into a swap: quotes what the plan sends, refunding to the deposit, and tells the provider once it landed", async () => {
      const t = setUp();
      const { invoiceId, address } = await flow.arrange({ swap: true });

      await send(t, flow, invoiceId, true, intoUsdc);

      assert.deepEqual(t.swap.quotes, [
        { from: "btc", to: "usdceth", amountIn: SENT, recipient: RECIPIENT, refundTo: address, maxLossBps: 250 },
      ]);
      let view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.saved);
      assert.deepEqual(view.transfers, [
        ["swap_deposit", "swap-deposit-1", SENT.toString(), "pending"],
        ["platform_fee", PLATFORM, FEE.toString(), "pending"],
      ]);
      assert.equal(view.swap?.deposit_address, "swap-deposit-1");
      assert.equal(view.swap?.status, "PENDING_DEPOSIT");
      assert.equal(view.swap?.amount_in, SENT.toString());
      assert.equal(view.swap?.recipient, RECIPIENT);

      await send(t, flow, invoiceId, true);

      view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.inSwap);
      assert.deepEqual(t.swap.starts, [{ provider: "near_intents", depositAddress: "swap-deposit-1", txid: "btc-tx-1" }]);
    });

    it("finishes a swap once the provider reports success and the delivery is seen at the recipient", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow);
      t.swap.setStatus("swap-deposit-1", { status: "SUCCESS", deliveryTxids: ["0xD1"] });
      t.deliver("0xd1", 650_000n);

      await follow(t, flow, invoiceId);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.delivered);
      assert.equal(view.swap?.status, "SUCCESS");
      assert.equal(view.swap?.amount_delivered, "650000");
      assert.deepEqual(view.swap?.destination_txids, ["0xd1"]);
      assert.equal(view.swap?.version, 2, "PENDING_DEPOSIT, then SUCCESS");
    });

    it("records a refunded swap, with the amount and the provider's reason", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow);
      t.swap.setStatus("swap-deposit-1", { status: "REFUNDED", refundedAmount: 92_000n, refundReason: "slippage" });

      await follow(t, flow, invoiceId);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.refunded);
      assert.equal(view.swap?.status, "REFUNDED");
      assert.equal(view.swap?.amount_refunded, "92000");
      assert.equal(view.swap?.refund_reason, "slippage");
    });

    it("notes a swap still open 24 hours after it was saved, and keeps following it", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow);
      t.swap.setStatus("swap-deposit-1", { status: "PROCESSING" });

      await follow(t, flow, invoiceId);
      assert.equal((await flow.view(invoiceId)).review, "", "no note before 24 hours");

      t.later(25 * HOUR);
      await follow(t, flow, invoiceId);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.inSwap);
      assert.equal(view.swap?.status, "PROCESSING");
      assert.match(view.review, /swap not finished 24 hours after it was saved \(provider status PROCESSING, deposit address swap-deposit-1\)/);
    });

    it("records a transfer that can never land: the saved plan failed, and where the money is", async () => {
      const t = setUp();
      const { invoiceId, address } = await flow.arrange({ swap: false });
      await send(t, flow, invoiceId, false, direct);
      const message = `The saved transfer can never land. The funds are still at deposit address ${address}.`;
      t.answer(() => ({ status: "failed", message, transfers: [] }));

      await send(t, flow, invoiceId, false);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.failed);
      assert.equal(view.review, message);
      assert.deepEqual(view.transfers, [
        [flow.destinationKind, DESTINATION, SENT.toString(), "failed"],
        ["platform_fee", PLATFORM, FEE.toString(), "failed"],
      ]);
    });

    it("finishes a delivery below the quote's minimum, with a note to ask the provider", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow);
      t.swap.setStatus("swap-deposit-1", { status: "SUCCESS", deliveryTxids: ["0xd2"] });
      // The fake quote's minimum is 6 × the amount in: 564,000.
      t.deliver("0xd2", 500_000n);

      await follow(t, flow, invoiceId);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.delivered);
      assert.equal(view.swap?.amount_delivered, "500000");
      assert.match(view.review, new RegExp(`${RECIPIENT} received 500000 \\(smallest usdceth units\\), below the quote's minimum of 564000`));
    });

    it("notes at once a swap the provider says received less than quoted", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow);
      t.swap.setStatus("swap-deposit-1", { status: "INCOMPLETE_DEPOSIT" });

      await follow(t, flow, invoiceId);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.inSwap);
      assert.equal(view.swap?.status, "INCOMPLETE_DEPOSIT");
      assert.match(view.review, /the swap provider received less than quoted at swap-deposit-1/);
    });

    it("notes a saved payout that the adapter calls too small 24 hours after it was saved", async () => {
      const t = setUp();
      const { invoiceId } = await flow.arrange({ swap: false });
      await send(t, flow, invoiceId, false, direct);
      t.answer(() => ({ status: "too_small", reason: "the rebuilt payout is below the dust limit" }));
      t.later(25 * HOUR);

      await send(t, flow, invoiceId, false);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.saved, "the saved payout can still land");
      assert.match(view.review, /not finished 24 hours after it was saved \(the rebuilt payout is below the dust limit\)/);
    });

    it("records nothing but a note when the adapter says paid without a saved checkpoint", async () => {
      const t = setUp();
      const { invoiceId } = await flow.arrange({ swap: false });
      const landed = { kind: "platform_fee" as const, to: PLATFORM, amount: FEE, txid: "unsaved-tx" };
      t.answer(() => ({ status: "paid", transfers: [landed] }));

      await send(t, flow, invoiceId, false, direct);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.unsaved);
      assert.deepEqual(view.transfers, []);
      assert.match(view.review, /reported paid without a saved checkpoint \(an adapter bug\)/);
    });

    it("keeps an earlier late-payment note once beside a new note", async () => {
      const t = setUp();
      const { invoiceId } = await reachSwap(t, flow, `An earlier note. ${LATE}`);
      t.swap.setStatus("swap-deposit-1", { status: "PROCESSING" });
      t.later(25 * HOUR);

      await follow(t, flow, invoiceId);

      const { review } = await flow.view(invoiceId);
      assert.match(review, /^Payout: swap not finished|^Refund route 1: swap not finished/);
      assert.ok(review.endsWith(` ${LATE}`), review);
      assert.equal(lateNotes(review), 1, review);
    });

    it("keeps one late-payment note when the new note is itself one", async () => {
      const t = setUp();
      const { invoiceId } = await flow.arrange({ swap: false, review: LATE });
      await send(t, flow, invoiceId, false, direct);
      const newer = "Late payment: at least 9 sat reached the deposit after this payout was signed.";
      t.answer((request) => (request.checkpoint ? { status: "paid", transfers: request.checkpoint.plan.transfers, note: newer } : undefined));

      await send(t, flow, invoiceId, false);

      const view = await flow.view(invoiceId);
      assert.equal(view.state, flow.states.paid);
      assert.equal(view.review, newer);
    });
  });
}
