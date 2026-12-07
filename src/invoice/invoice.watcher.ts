import { checkPayoutAddress, isAssetId } from "../assets/payout-address.js";
import type {
  ChainAdapter,
  ChainPayment,
  ChainRegistry,
  PayoutCheckpoint,
  Transfer,
} from "../chains/adapter.js";
import { chainAdapters, depositAssets } from "../chains/registry.js";
import { Invoice } from "../database/invoices.model.js";
import { swapProvider } from "../swap/registry.js";
import type { SwapPort } from "../swap/swap-port.js";
import { assetsWithAfterPayout, invoicesAfterPayout, runAfterPayouts } from "./after-payout.js";
import { closedInvoicesToWatch, watchClosedInvoice } from "./closed-watch.js";
import {
  depositKeyOf,
  destinationAmount,
  DESTINATION_KINDS,
  feeRateOf,
  followSwap,
  reviewNote,
  sendPayout,
  storeTransfers,
  type PayoutSlot,
  type PayoutStep,
  type SwapUpdate,
} from "./deposit-payout.js";
import { getPaymentStatus } from "./invoice.function.js";
import { moveInvoice, moveInvoices } from "./invoice-status.js";
import { totalOf } from "./payment-ledger.js";
import { acceptedPaymentAmount } from "./payment-rules.js";
import { maxLossOf } from "./swap-payout.js";
import { watchUntil } from "./watch-window.js";

export type WatcherPorts = {
  now: () => number;
  /** The chain adapters, keyed by deposit asset. */
  chains: ChainRegistry;
  /** The swap provider: swap invoices, and refund routing's swap to the receive coin. */
  swap: SwapPort;
};

/**
 * One look at every open invoice, then at every closed one still watched,
 * then the work adapters do after a proven payout.
 */
export async function runWatcherPass(
  ports: WatcherPorts,
  isStopped: () => boolean = () => false,
): Promise<void> {
  // A merchant's-list or swap invoice has no deposit address until the payer picks
  // a coin, so there is nothing on chain to look at: only the clock.
  const now = ports.now();
  await moveInvoices({
    where: {
      mode: { $in: ["merchant_list", "swap"] },
      crypto: "",
      $expr: {
        $lte: [
          { $add: ["$timestamps.waiting", { $multiply: ["$lifetime", 60_000] }] },
          now,
        ],
      },
    },
    from: "waiting",
    to: "expired",
    at: now,
  });

  // Listed first, so an invoice that closes in this pass is watched from the
  // next one: its deposit was just looked at.
  const closed = await closedInvoicesToWatch(now, depositAssets(ports.chains));

  const invoices = await Invoice.find({
    crypto: { $in: depositAssets(ports.chains) },
    status: {
      $in: ["waiting", "underpaid", "confirming", "confirmed", "processing"],
    },
  })
    .select("invoice_id status crypto -_id")
    .lean()
    .exec();

  for (const invoice of invoices) {
    if (isStopped()) break;
    const adapter = isAssetId(invoice.crypto) ? ports.chains[invoice.crypto] : undefined;
    if (adapter === undefined) continue;

    // One invoice failing must not hold up the others.
    try {
      if (invoice.status === "confirmed" || invoice.status === "processing") {
        await payOut(invoice.invoice_id, adapter, ports);
      } else {
        await checkPayments(invoice.invoice_id, adapter, ports);
      }
    } catch (error) {
      console.error("Invoice watcher failed on", invoice.invoice_id, error);
    }
  }

  for (const invoice of closed) {
    if (isStopped()) break;
    const adapter = isAssetId(invoice.crypto) ? ports.chains[invoice.crypto] : undefined;
    if (adapter === undefined) continue;
    try {
      await watchClosedInvoice(invoice.invoice_id, adapter, ports);
    } catch (error) {
      console.error("Closed-invoice watch failed on", invoice.invoice_id, error);
    }
  }

  // Listed last, so a payout proven in this pass starts its work at once.
  for (const invoice of await invoicesAfterPayout(assetsWithAfterPayout(ports.chains))) {
    if (isStopped()) break;
    try {
      await runAfterPayouts(invoice.invoice_id, ports.chains);
    } catch (error) {
      console.error("Work after a payout failed on", invoice.invoice_id, error);
    }
  }
}

// ---------- Payments ----------

type RecordedPayment = {
  txid: string;
  amount: string;
  first_seen_at: number;
  confirmations: number;
  on_time: boolean;
};

/**
 * The chain's current list, each payment with the earliest time anyone saw
 * it: an earlier pass, this pass, or the provider. A payment the chain no
 * longer shows (replaced before it confirmed) is dropped.
 */
function recordPayments(
  stored: { txid: string; first_seen_at: number }[],
  payments: ChainPayment[],
  now: number,
  expiresAt: number,
): RecordedPayment[] {
  const seenBefore = new Map(stored.map((p) => [p.txid, p.first_seen_at]));
  return payments
    .filter((p) => p.amount > 0n)
    .map((p) => {
      const firstSeenAt = Math.min(
        seenBefore.get(p.txid) ?? now,
        now,
        Number.isFinite(p.seenAt) ? p.seenAt! : now,
      );
      return {
        txid: p.txid,
        amount: p.amount.toString(),
        first_seen_at: firstSeenAt,
        confirmations: p.confirmations,
        on_time: firstSeenAt < expiresAt,
      };
    })
    .sort((a, b) => a.first_seen_at - b.first_seen_at);
}

async function checkPayments(invoiceId: string, adapter: ChainAdapter, ports: WatcherPorts) {
  const invoice = await Invoice.findOne({ invoice_id: invoiceId }).lean().exec();
  if (!invoice) return;

  const currentStatus = invoice.status;
  if (
    currentStatus !== "waiting" &&
    currentStatus !== "underpaid" &&
    currentStatus !== "confirming"
  )
    return;

  const waitingSince = invoice.timestamps?.waiting;
  if (waitingSince == null) {
    console.error("Invoice waiting timestamp is missing", invoiceId);
    return;
  }
  const expiresAt = waitingSince + invoice.lifetime * 60 * 1000;

  // Look before deciding expiry: a payment already there at the expiry
  // check is on time, and a failed lookup must never expire an invoice.
  const listed = await adapter.getPayments(invoice.address);
  if (listed === undefined) return;

  const now = ports.now();
  const payments = recordPayments(invoice.payments ?? [], listed, now, expiresAt);
  const onTime = payments.filter((p) => p.on_time);
  const receivedAmount = onTime.reduce((sum, p) => sum + BigInt(p.amount), 0n);
  const confirmedAmount = onTime
    .filter((p) => p.confirmations >= adapter.requiredConfirmations)
    .reduce((sum, p) => sum + BigInt(p.amount), 0n);

  const paymentStatus = getPaymentStatus({
    requiredAmount: acceptedPaymentAmount(invoice),
    receivedAmount,
    confirmedAmount,
  });

  let newStatus: typeof paymentStatus | "expired" = paymentStatus;
  let outcome: "partially_paid" | undefined;
  if (
    currentStatus !== "confirming" &&
    (paymentStatus === "waiting" || paymentStatus === "underpaid") &&
    now >= expiresAt
  ) {
    //if expired keep the paid_amount
    newStatus = "expired";
    if (receivedAmount > 0n) outcome = "partially_paid";
  }

  const moved = await moveInvoice({
    invoiceId,
    from: currentStatus,
    to: newStatus,
    at: now,
    where: { crypto: invoice.crypto },
    set: {
      payments,
      paid_amount: receivedAmount.toString(),
      "tx.in": payments[0]?.txid ?? "",
      ...(outcome && { outcome }),
    },
  });
  if (moved !== undefined && newStatus !== currentStatus) {
    console.log("Invoice status changed:", invoiceId, newStatus);
  }
}

// ---------- Payout ----------

/** What the invoice records when a checkpoint is saved; the old fields too, for the webhook and old readers. */
function checkpointFields(next: PayoutCheckpoint, isSwap: boolean): Record<string, unknown> {
  const { transfers, platformFee, networkCost } = next.plan;
  return {
    "tx.raw": next.state,
    "tx.out": transfers.find((t) => DESTINATION_KINDS.has(t.kind))?.txid ?? "",
    "tx.platform_out": transfers.find((t) => t.kind === "platform_fee")?.txid ?? "",
    transfers: storeTransfers(transfers, "pending"),
    platform_fee: platformFee.toString(),
    network_fee: networkCost.toString(),
    // Swap: what the merchant gets is known only once the delivery is seen.
    received_amount: isSwap ? "0" : destinationAmount(transfers).toString(),
  };
}

type PayoutInvoice = NonNullable<Awaited<ReturnType<typeof findPayoutInvoice>>>;

const PAYING_OUT = { $in: ["confirmed" as const, "processing" as const] };

async function findPayoutInvoice(invoiceId: string) {
  return await Invoice.findOne({ invoice_id: invoiceId, status: PAYING_OUT })
    .select("+private.private_key +tx.raw +swap.quote_response")
    .exec();
}

/** Paid in one coin, received in another: the money goes through a swap. */
function isSwapInvoice(invoice: { crypto?: string | null; to_crypto?: string | null }): boolean {
  return Boolean(invoice.to_crypto) && invoice.to_crypto !== invoice.crypto;
}

function savedCheckpoint(invoice: PayoutInvoice): PayoutCheckpoint | undefined {
  if (invoice.status !== "processing" || !invoice.tx?.raw) return undefined;
  return {
    state: invoice.tx.raw,
    plan: {
      transfers: (invoice.transfers ?? []).map((t) => ({
        kind: t.kind,
        to: t.to,
        amount: BigInt(t.amount),
        txid: t.txid,
      })),
      platformFee: BigInt(invoice.platform_fee || "0"),
      networkCost: BigInt(invoice.network_fee || "0"),
    },
  };
}

async function payOut(invoiceId: string, adapter: ChainAdapter, ports: WatcherPorts) {
  const invoice = await findPayoutInvoice(invoiceId);
  if (!invoice) return;

  const isSwap = isSwapInvoice(invoice);
  const transfers = invoice.transfers ?? [];
  const proven =
    invoice.status === "processing" &&
    transfers.length > 0 &&
    transfers.every((t) => t.status === "confirmed");

  if (!proven) {
    const slot = merchantSlot(invoice, ports);
    if (isSwap && slot.saved === undefined) {
      await startSwap(invoice, slot, adapter, ports);
    } else {
      await requestPayout(invoice, slot, adapter, ports);
    }
  }

  if (isSwap) await followMerchantSwap(invoiceId, ports);
}

export async function merchantPayoutSlot(invoiceId: string, ports: WatcherPorts): Promise<PayoutSlot | undefined> {
  const invoice = await findPayoutInvoice(invoiceId);
  return invoice ? merchantSlot(invoice, ports) : undefined;
}

function merchantSlot(invoice: PayoutInvoice, ports: WatcherPorts): PayoutSlot {
  const invoiceId = invoice.invoice_id;
  const isSwap = isSwapInvoice(invoice);
  const checkpoint = savedCheckpoint(invoice);
  const swap = invoice.swap?.deposit_address ? invoice.swap : undefined;
  return {
    name: "Payout",
    depositAddress: invoice.address,
    destinationKind: "merchant_payout",
    feeExempt: 0n,
    minimumAmount: acceptedPaymentAmount(invoice),
    checkEstimateFirst: false,
    savedAt: invoice.status === "processing" ? (invoice.timestamps?.processing ?? undefined) : undefined,
    // A swap invoice's saved payout goes to the swap's deposit address, fixed
    // when the quote was saved.
    saved: checkpoint && {
      checkpoint,
      destination: isSwap ? (swap?.deposit_address ?? "") : invoice.to_address,
      intoSwap: isSwap,
    },
    swap: swap && {
      record: {
        provider: swap.provider,
        provider_swap_id: swap.provider_swap_id,
        deposit_address: swap.deposit_address,
        status: swap.status,
        deadline: swap.deadline,
        min_amount_out: swap.min_amount_out,
        quote_response: swap.quote_response,
      },
      recipient: invoice.to_address,
      receiveAsset: invoice.to_crypto,
    },
    save: async (next, at) => {
      const fields = { ...checkpointFields(next, isSwap), ...(at.swap && prefixed("swap.", at.swap)) };
      const saved =
        at.previous !== undefined
          ? (await Invoice.updateOne(
              { invoice_id: invoiceId, status: "processing", "tx.raw": at.previous },
              { $set: fields },
            ).exec()).matchedCount === 1
          : (await moveInvoice({
              invoiceId,
              from: "confirmed",
              to: "processing",
              at: ports.now(),
              set: fields,
              ...(at.swap && { inc: { "swap.version": 1 } }),
            })) !== undefined;
      if (!saved) console.warn(at.swap ? "Another run saved this swap payout first:" : "Another run saved this payout first:", invoiceId);
      return saved;
    },
    record: async (step) => await recordPayoutStep(invoice, step, ports),
  };
}

function prefixed(prefix: string, fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [`${prefix}${field}`, value]));
}

/** Why a payout can't start, or what it needs: the deposit key and the fee rate. */
async function payoutBasics(invoice: PayoutInvoice) {
  const nothingSent = `Nothing was sent: all funds are still at deposit address ${invoice.address}.`;
  const depositKey = depositKeyOf(invoice);
  if (!depositKey) {
    return `the deposit key is missing from the database. ${nothingSent} Restore the key from backup; without it the funds cannot be moved.`;
  }
  const feeRate = await feeRateOf(invoice);
  if (typeof feeRate === "string") {
    return `${feeRate}. ${nothingSent} Fix the rate, then set the invoice back to "confirmed" to retry.`;
  }
  return { depositKey, feeRate };
}

const stopped = (message: string, planned: Transfer[], saved: boolean): PayoutStep => ({
  kind: "failed",
  message: `Payout stopped: ${message}`,
  planned,
  landed: [],
  saved,
  destination: "",
});

async function requestPayout(invoice: PayoutInvoice, slot: PayoutSlot, adapter: ChainAdapter, ports: WatcherPorts): Promise<void> {
  const nothingSent = `Nothing was sent: all funds are still at deposit address ${invoice.address}.`;
  const saved = slot.saved !== undefined;
  const stop = async (message: string) => {
    await slot.record(stopped(message, slot.saved?.checkpoint.plan.transfers ?? [], saved));
  };

  const destination = invoice.to_address;
  const receiveAsset = invoice.to_crypto;
  if (!saved && (receiveAsset !== adapter.asset || !adapter.isValidAddress(destination))) {
    return await stop(`payout address "${destination}" is not a valid ${receiveAsset} address for a ${adapter.asset} deposit. ${nothingSent} Fix to_address, then set the invoice back to "confirmed" to retry.`);
  }

  const basics = await payoutBasics(invoice);
  if (typeof basics === "string") return await stop(basics);

  await sendPayout({
    slot,
    adapter,
    depositKey: basics.depositKey,
    feeRate: basics.feeRate,
    target: { kind: "address", destination, received: totalOf(invoice.payments ?? []) },
    ports,
  });
}

// Each quote opens a deposit address at the provider; a payout that keeps
// waiting (fee API down, gas wallet empty) must not open one every pass.
const QUOTE_EVERY_MS = 5 * 60_000;

/** A swap invoice's first payout: quote, then pay exactly the quoted amount into the swap. */
async function startSwap(invoice: PayoutInvoice, slot: PayoutSlot, adapter: ChainAdapter, ports: WatcherPorts): Promise<void> {
  const now = ports.now();
  if (invoice.swap_quoted_at != null && now - invoice.swap_quoted_at < QUOTE_EVERY_MS) return;
  const claimed = await Invoice.updateOne(
    { invoice_id: invoice.invoice_id, status: "confirmed", swap_quoted_at: invoice.swap_quoted_at ?? null },
    { $set: { swap_quoted_at: now } },
  ).exec();
  if (claimed.matchedCount !== 1) return;

  const nothingSent = `Nothing was sent: all funds are still at deposit address ${invoice.address}.`;
  const stop = async (message: string) => {
    await slot.record(stopped(message, [], false));
  };

  const receiveAsset = invoice.to_crypto;
  if (!isAssetId(receiveAsset) || !ports.swap.supports(adapter.asset, receiveAsset)) {
    return await stop(`${adapter.asset} can't be swapped into "${receiveAsset}" by any swap provider. ${nothingSent} Fix to_crypto, then set the invoice back to "confirmed" to retry.`);
  }
  const recipient = invoice.to_address;
  if (checkPayoutAddress(receiveAsset, recipient) !== "valid") {
    return await stop(`payout address "${recipient}" is not a valid ${receiveAsset} address. ${nothingSent} Fix to_address, then set the invoice back to "confirmed" to retry.`);
  }
  const basics = await payoutBasics(invoice);
  if (typeof basics === "string") return await stop(basics);

  await sendPayout({
    slot,
    adapter,
    depositKey: basics.depositKey,
    feeRate: basics.feeRate,
    target: {
      kind: "swap",
      to: receiveAsset,
      recipient,
      maxLossBps: await maxLossOf(invoice),
      received: totalOf(invoice.payments ?? []),
    },
    ports,
  });
}

async function recordPayoutStep(invoice: PayoutInvoice, step: PayoutStep, ports: WatcherPorts): Promise<boolean> {
  const invoiceId = invoice.invoice_id;
  const now = ports.now();
  const open = { invoice_id: invoiceId, status: PAYING_OUT };
  const note = (text: string) => reviewNote(invoice.review_reason, text);
  const writeNote = async (text: string | undefined) => {
    if (text === undefined) return;
    const review = note(text);
    await Invoice.updateOne({ ...open, review_reason: { $ne: review } }, { $set: { review_reason: review } }).exec();
  };

  switch (step.kind) {
    case "pending":
    case "too_small": {
      if (step.kind === "too_small" && invoice.status === "confirmed") {
        await closeTooSmall(invoice, step.reason, now);
        return true;
      }
      // Nothing was sent: the money stays at the deposit, marked, and the
      // payout is tried again each pass (more money may arrive).
      if (step.kind === "too_small") {
        await Invoice.updateOne(
          { ...open, outcome: { $ne: "too_small_to_forward" } },
          { $set: { outcome: "too_small_to_forward" }, $inc: { outcome_version: 1 } },
        ).exec();
      }
      await writeNote(step.note);
      console.warn(`Payout ${step.kind} (${step.reason}):`, invoiceId);
      return true;
    }

    case "suspect":
      await writeNote(step.note);
      return true;

    case "paid": {
      const changes: Record<string, unknown> = {
        transfers: storeTransfers(step.transfers, "confirmed"),
        "tx.out": step.transfers.find((t) => DESTINATION_KINDS.has(t.kind))?.txid ?? invoice.tx?.out ?? "",
        "tx.platform_out": step.transfers.find((t) => t.kind === "platform_fee")?.txid ?? "",
        review_reason: note(step.note ?? ""),
      };
      if (isAssetId(invoice.crypto) && ports.chains[invoice.crypto]?.afterPayout !== undefined) {
        changes.after_payout_pending = true;
      }
      if (!step.intoSwap) changes.received_amount = destinationAmount(step.transfers).toString();
      if (invoice.outcome === "too_small_to_forward") changes.outcome = "";
      // The coins reached the swap; its delivery completes the invoice.
      const to = step.intoSwap ? "processing" : "completed";
      const updated = await updatePayingOut(invoice, to, changes, now);
      if (updated) {
        console.log(step.intoSwap ? "Payout reached the swap:" : "Payout completed:", invoiceId);
        if (step.note) console.warn("Payout note needs review:", invoiceId);
      }
      return updated;
    }

    case "failed": {
      const updated = await updatePayingOut(
        invoice,
        "failed",
        {
          review_reason: note(step.message),
          transfers: [
            ...storeTransfers(step.planned, "failed"),
            ...storeTransfers(step.landed, "confirmed"),
          ],
        },
        now,
      );
      if (!updated) {
        console.warn("Payout failed, but the invoice is no longer open:", invoiceId, step.message);
        return false;
      }
      console.error("Payout failed:", invoiceId, step.message);
      return true;
    }

    case "swap_unknown":
      return false;

    default:
      return await recordSwapStep(invoice, step, now);
  }
}

/**
 * Ends an invoice whose money is too small to forward (spec story 58): it
 * stays at the deposit, marked, and the invoice is handed to the 7-day
 * closed-invoice watch, which forwards it together with any money that
 * arrives in time. Retrying it as a merchant payout every pass never ended.
 * The outcome rides on the status event, as with "expired, partially paid".
 */
async function closeTooSmall(invoice: PayoutInvoice, reason: string, now: number): Promise<void> {
  const until = watchUntil(now);
  const received = totalOf(invoice.payments ?? []);
  const moved = await moveInvoice({
    invoiceId: invoice.invoice_id,
    from: "confirmed",
    to: "failed",
    at: now,
    watchDeposit: true,
    set: {
      outcome: "too_small_to_forward",
      review_reason: `Too small to forward (${reason}): ${received} (smallest ${invoice.crypto} units) stays at deposit address ${invoice.address}. Until ${new Date(until).toISOString()} the watcher forwards it together with any money that arrives; after that, only a person with the deposit key can move it.`,
    },
  });
  if (moved !== undefined) console.warn("Too small to forward; invoice closed:", invoice.invoice_id);
}

/**
 * Applies `set` to a paying-out invoice and moves it to `to`. The status
 * read earlier may be stale (saving a checkpoint moves it to processing), so
 * each paying-out status is tried, the one read first.
 */
async function updatePayingOut(
  invoice: PayoutInvoice,
  to: "processing" | "completed" | "failed",
  set: Record<string, unknown>,
  now: number,
): Promise<boolean> {
  const from = invoice.status === "processing" ? (["processing", "confirmed"] as const) : (["confirmed", "processing"] as const);
  const moved = await moveInvoice({ invoiceId: invoice.invoice_id, from, to, at: now, watchDeposit: false, set });
  return moved !== undefined;
}

// ---------- Following a swap ----------

/**
 * Moves a swap invoice on from the provider's status, once the deposit
 * reached the swap. Completed only when the provider reports success and the
 * receive coin's chain shows the delivery at the merchant's address.
 */
async function followMerchantSwap(invoiceId: string, ports: WatcherPorts): Promise<void> {
  const invoice = await Invoice.findOne({ invoice_id: invoiceId, status: "processing", "swap.deposit_address": { $gt: "" } })
    .select("+tx.raw +swap.quote_response")
    .exec();
  if (!invoice?.swap) return;
  const transfers = invoice.transfers ?? [];
  if (transfers.length === 0 || !transfers.every((t) => t.status === "confirmed")) return;

  await followSwap({ slot: merchantSlot(invoice, ports), ports });
}

async function recordSwapStep(
  invoice: PayoutInvoice,
  step: Extract<PayoutStep, { swap: SwapUpdate }>,
  now: number,
): Promise<boolean> {
  const invoiceId = invoice.invoice_id;
  const swap = invoice.swap!;
  const depositAddress = swap.deposit_address;
  const coin = invoice.crypto.toUpperCase();
  const note = (text: string) => reviewNote(invoice.review_reason, text);
  const set = prefixed("swap.", step.swap.fields);
  let closes: "completed" | "failed" | undefined;

  switch (step.kind) {
    case "swap_open":
      if (step.note !== undefined) set.review_reason = note(step.note);
      break;

    case "swap_delivered":
      set.received_amount = step.amount.toString();
      set.review_reason = note(step.note ?? "");
      if (invoice.outcome === "too_small_to_forward") set.outcome = "";
      closes = "completed";
      break;

    case "swap_refunded":
      // The coins go back to refundTo. If that is the deposit, the 7-day
      // watch sees them as new money and refund routing forwards them.
      set.review_reason = note(
        step.refundTo === invoice.address
          ? `Swap refunded: the provider sent ${step.refunded ?? "the"} ${coin} back to deposit address ${step.refundTo}. Refund routing forwards it (refund address, payout address, a swap to the receive coin, else held). Provider says: ${step.reason}`
          : `Swap refunded: the provider sent the ${coin} back to ${step.refundTo}, not to the deposit address (a swap saved before ticket 15). Pay the merchant by hand from there. Provider says: ${step.reason}`,
      );
      closes = "failed";
      break;

    case "swap_failed":
      set.review_reason = note(`Swap failed: ask the swap provider about deposit address ${depositAddress}. Refunds go to ${step.refundTo}; money that comes back to the deposit within 7 days is routed. Provider says: ${step.reason}`);
      closes = "failed";
      break;
  }

  const moved = await moveInvoice({
    invoiceId,
    from: "processing",
    to: closes ?? "processing",
    at: now,
    watchDeposit: true,
    where: { "swap.deposit_address": depositAddress, "swap.status": swap.status ?? "" },
    set,
    ...(step.swap.statusChanged && { inc: { "swap.version": 1 } }),
  });
  if (moved !== undefined && closes !== undefined) {
    console.log("Swap finished:", invoiceId, step.swap.status);
  }
  return moved !== undefined;
}

export function startInvoiceWatcher() {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let currentRun: Promise<void> = Promise.resolve();

  const ports: WatcherPorts = {
    now: Date.now,
    chains: chainAdapters,
    swap: swapProvider,
  };

  async function checkInvoices(): Promise<void> {
    try {
      await runWatcherPass(ports, () => stopped);
    } catch (error) {
      console.error("Invoice watcher failed:", error);
    } finally {
      if (!stopped) {
        timer = setTimeout(() => {
          currentRun = checkInvoices();
        }, 15_000);
      }
    }
  }

  currentRun = checkInvoices();

  return async function stopInvoiceWatcher(): Promise<void> {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }

    await currentRun;
  };
}
