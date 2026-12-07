import type { AssetId } from "../assets/payout-address.js";
import type {
  ChainAdapter,
  ChainRegistry,
  DepositKey,
  PayoutCheckpoint,
  PayoutResult,
  Transfer,
} from "../chains/adapter.js";
import { User } from "../database/users.model.js";
import { parseFeeRate, payoutSplit } from "../money/payout-split.js";
import { LATE_PAYMENT_NOTE_PREFIX } from "../swap/near.js";
import type { SwapPort, SwapRef } from "../swap/swap-port.js";
import {
  hintSwapStart,
  minAmountOutOf,
  payIntoSwap,
  quoteRef,
  refundToOf,
  seenDelivery,
  swapRecord,
  swapRefOf,
} from "./swap-payout.js";

// What every payout from a deposit needs, whoever receives it: the merchant
// payout (invoice.watcher.ts) or a refund route (closed-watch.ts).

export const STUCK_PAYOUT_MS = 24 * 60 * 60 * 1000;

export const DESTINATION_KINDS = new Set<Transfer["kind"]>(["merchant_payout", "refund_route", "swap_deposit"]);

export type StoredTransfer = {
  kind: Transfer["kind"];
  to: string;
  amount: string;
  txid: string;
  status: "pending" | "confirmed" | "failed";
  payout?: number;
};

/** `payout`: the refund route that made them; omitted for the merchant payout. */
export function storeTransfers(
  transfers: Transfer[],
  status: StoredTransfer["status"],
  payout?: number,
): StoredTransfer[] {
  return transfers.map((t) => ({
    kind: t.kind,
    to: t.to,
    amount: t.amount.toString(),
    txid: t.txid,
    status,
    ...(payout === undefined ? {} : { payout }),
  }));
}

export function destinationAmount(transfers: { kind: Transfer["kind"]; amount: bigint }[]): bigint {
  return transfers
    .filter((t) => t.kind === "merchant_payout" || t.kind === "refund_route")
    .reduce((sum, t) => sum + t.amount, 0n);
}

type SealedKeyFields = {
  keyVersion: number;
  initialisationVector: Uint8Array;
  authenticationTag: Uint8Array;
  ciphertext: Uint8Array;
};

export function depositKeyOf(invoice: {
  subaddress_index?: number | null;
  private?: { private_key?: SealedKeyFields | null } | null;
}): DepositKey | undefined {
  if (invoice.subaddress_index != null) return { kind: "subaddress", index: invoice.subaddress_index };
  const stored = invoice.private?.private_key;
  if (!stored) return undefined;
  return {
    kind: "sealed_key",
    sealed: {
      keyVersion: stored.keyVersion,
      initialisationVector: Buffer.from(stored.initialisationVector),
      authenticationTag: Buffer.from(stored.authenticationTag),
      ciphertext: Buffer.from(stored.ciphertext),
    },
  };
}

/** The invoice's fee rate, or the merchant's current one for invoices made before rates were copied. */
export async function feeRateOf(invoice: { fee_rate?: string | null; user_id: string }): Promise<bigint | string> {
  let text = invoice.fee_rate;
  if (!text) {
    const merchant = await User.findOne({ user_id: invoice.user_id }).select("merchant_fee").lean().exec();
    if (!merchant) return `merchant account ${invoice.user_id} was not found, and the invoice has no fee rate of its own`;
    text = merchant.merchant_fee;
  }
  return parseFeeRate(text) ?? `fee rate "${text}" is not a valid rate below 100%`;
}

/** A review note that keeps an earlier late-payment note (see LATE_PAYMENT_NOTE_PREFIX). */
export function reviewNote(current: string | null | undefined, text: string): string {
  const now = current ?? "";
  const at = now.indexOf(LATE_PAYMENT_NOTE_PREFIX);
  const late = at >= 0 && !text.startsWith(LATE_PAYMENT_NOTE_PREFIX) ? now.slice(at) : "";
  return [text, late].filter(Boolean).join(" ");
}

export type PayoutPorts = { now: () => number; chains: ChainRegistry; swap: SwapPort };

export type StoredSwap = {
  provider?: string | null;
  provider_swap_id?: string | null;
  deposit_address: string;
  status?: string | null;
  deadline?: string | null;
  min_amount_out?: string | null;
  quote_response?: unknown;
};

export type PayoutTarget =
  | { kind: "address"; destination: string; received: bigint }
  | { kind: "swap"; to: AssetId; recipient: string; maxLossBps: number; received: bigint };

export type SwapUpdate = {
  status: string;
  statusChanged: boolean;
  fields: Record<string, unknown>;
};

export type PayoutStep =
  | { kind: "pending"; reason: string; note?: string }
  | { kind: "too_small"; reason: string; note?: string }
  | { kind: "paid"; transfers: Transfer[]; intoSwap: boolean; note?: string }
  | { kind: "failed"; message: string; planned: Transfer[]; landed: Transfer[]; saved: boolean; destination: string }
  | { kind: "suspect"; note: string }
  | { kind: "swap_unknown" }
  | { kind: "swap_open"; swap: SwapUpdate; note?: string }
  | { kind: "swap_delivered"; swap: SwapUpdate; amount: bigint; note?: string }
  | { kind: "swap_refunded"; swap: SwapUpdate; refunded: bigint | undefined; reason: string; refundTo: string }
  | { kind: "swap_failed"; swap: SwapUpdate; reason: string; refundTo: string };

export type PayoutSlot = {
  name: string;
  depositAddress: string;
  destinationKind: "merchant_payout" | "refund_route";
  feeExempt: bigint;
  minimumAmount: bigint;
  checkEstimateFirst: boolean;
  savedAt: number | undefined;
  saved: { checkpoint: PayoutCheckpoint; destination: string; intoSwap: boolean } | undefined;
  swap: { record: StoredSwap; recipient: string; receiveAsset: string } | undefined;
  save(
    next: PayoutCheckpoint,
    at: { previous: string | undefined; destination: string; swap?: Record<string, unknown> },
  ): Promise<boolean>;
  record(step: PayoutStep): Promise<boolean>;
};

export async function sendPayout(input: {
  slot: PayoutSlot;
  adapter: ChainAdapter;
  depositKey: DepositKey;
  feeRate: bigint;
  target?: PayoutTarget;
  ports: PayoutPorts;
}): Promise<void> {
  const { slot, adapter, ports } = input;
  const saved = slot.saved;
  const target = input.target;
  if (saved === undefined && target === undefined) throw new Error(`${slot.name} has no saved payout and no target`);

  const split = payoutSplit({ feeRate: input.feeRate, feeExempt: slot.feeExempt });
  const run = {
    saved: saved !== undefined,
    previous: saved?.checkpoint.state,
    plan: saved?.checkpoint.plan.transfers ?? [],
    destination: saved?.destination ?? (target!.kind === "swap" ? target!.recipient : target!.destination),
    swapRef: slot.swap ? swapRefOf(slot.swap.record) : undefined,
  };
  const save = async (next: PayoutCheckpoint, destination: string, swap?: Record<string, unknown>) => {
    const ok = await slot.save(next, { previous: run.saved ? run.previous : undefined, destination, ...(swap && { swap }) });
    if (ok) {
      run.saved = true;
      run.previous = next.state;
      run.plan = next.plan.transfers;
      run.destination = destination;
    }
    return ok;
  };
  const request = { depositAddress: slot.depositAddress, depositKey: input.depositKey, split, minimumAmount: slot.minimumAmount };

  let result: PayoutResult;
  let intoSwap: boolean;
  if (saved === undefined && target!.kind === "swap") {
    const swapTarget = target!;
    intoSwap = true;
    const answer = await payIntoSwap({
      adapter,
      swap: ports.swap,
      to: swapTarget.to,
      recipient: swapTarget.recipient,
      maxLossBps: swapTarget.maxLossBps,
      received: swapTarget.received,
      request,
      save: async (next, quote) => await save(next, quote.depositAddress, swapRecord(quote, swapTarget.to, swapTarget.recipient)),
    });
    if (answer.kind === "too_small") {
      await slot.record({ kind: "too_small", reason: answer.reason });
      return;
    }
    if (answer.kind === "wait") {
      await slot.record({ kind: "pending", reason: answer.reason, ...(answer.review !== undefined && { note: answer.review }) });
      return;
    }
    if (answer.quote) run.swapRef = quoteRef(answer.quote);
    result = answer.result;
  } else {
    intoSwap = saved?.intoSwap ?? false;
    if (saved === undefined && slot.checkEstimateFirst && target!.kind === "address") {
      const estimate = await adapter.estimateNetworkCost();
      if (typeof estimate === "bigint" && split(target!.received, estimate) === undefined) {
        await slot.record({ kind: "too_small", reason: "fees and network cost would take it all" });
        return;
      }
    }
    const destination = run.destination;
    result = await adapter.payout({
      ...request,
      destination,
      destinationKind: intoSwap ? "swap_deposit" : slot.destinationKind,
      receiveAsset: adapter.asset,
      checkpoint: saved?.checkpoint,
      saveCheckpoint: async (next) => await save(next, destination),
    });
  }

  const stuckNote = (reason: string) =>
    slot.savedAt !== undefined && ports.now() - slot.savedAt >= STUCK_PAYOUT_MS
      ? `${slot.name} not finished 24 hours after it was saved (${reason}). The funds stay at deposit address ${slot.depositAddress} until it lands. Do not send them from another wallet: the saved payout can still land.`
      : undefined;

  switch (result.status) {
    case "pending": {
      const note = result.review || stuckNote(result.reason);
      await slot.record({ kind: "pending", reason: result.reason, ...(note !== undefined && { note }) });
      return;
    }
    case "too_small": {
      const note = stuckNote(result.reason);
      await slot.record({ kind: "too_small", reason: result.reason, ...(note !== undefined && { note }) });
      return;
    }
    case "paid": {
      if (!run.saved) {
        console.error(`${slot.name} reported paid without a saved checkpoint:`, slot.depositAddress);
        await slot.record({
          kind: "suspect",
          note: `${slot.name} reported paid without a saved checkpoint (an adapter bug). Check deposit address ${slot.depositAddress} on an explorer.`,
        });
        return;
      }
      const recorded = await slot.record({
        kind: "paid",
        transfers: result.transfers,
        intoSwap,
        ...(result.note !== undefined && { note: result.note }),
      });
      const deposit = result.transfers.find((t) => t.kind === "swap_deposit");
      if (recorded && intoSwap && deposit && run.swapRef?.depositAddress === deposit.to) {
        await hintSwapStart(ports.swap, run.swapRef, deposit.txid);
      }
      return;
    }
    case "failed":
      await slot.record({
        kind: "failed",
        message: result.message,
        planned: run.plan,
        landed: result.transfers,
        saved: run.saved,
        destination: run.destination,
      });
      return;
  }
}

export async function followSwap(input: { slot: PayoutSlot; ports: PayoutPorts }): Promise<void> {
  const { slot, ports } = input;
  const swap = slot.swap;
  if (swap === undefined) return;
  const { record, recipient, receiveAsset } = swap;
  const depositAddress = record.deposit_address;

  const reply = await ports.swap.status(swapRefOf(record));
  if (reply === undefined) {
    await slot.record({ kind: "swap_unknown" });
    return;
  }
  const now = ports.now();
  const stuck = slot.savedAt !== undefined && now - slot.savedAt >= STUCK_PAYOUT_MS;
  const update = (fields: Record<string, unknown> = {}): SwapUpdate => ({
    status: reply.status,
    statusChanged: reply.status !== record.status,
    fields: { status: reply.status, ...fields },
  });
  const reason = reply.refundReason ?? "no reason given";
  const refundTo = refundToOf(record.quote_response) ?? slot.depositAddress;

  switch (reply.status) {
    case "SUCCESS": {
      const delivery = await seenDelivery({ chains: ports.chains, receiveAsset, recipient, deliveryTxids: reply.deliveryTxids });
      if (delivery.kind === "unverifiable") {
        await slot.record({
          kind: "swap_open",
          swap: update({ destination_txids: reply.deliveryTxids }),
          note: `${slot.name}: the swap provider reports the swap delivered. ${delivery.reason}.`,
        });
        return;
      }
      if (delivery.kind !== "seen") {
        await slot.record({
          kind: "swap_open",
          swap: update({ destination_txids: reply.deliveryTxids }),
          ...(stuck && {
            note: `${slot.name}: the swap provider reports the swap delivered (${reply.deliveryTxids.join(", ") || "no txid"}), but ${delivery.reason}. Check ${recipient} on a ${receiveAsset} explorer; the payout is done once the delivery is seen.`,
          }),
        });
        return;
      }
      const minimum = minAmountOutOf(record);
      await slot.record({
        kind: "swap_delivered",
        swap: update({
          amount_delivered: delivery.amount.toString(),
          destination_txids: delivery.txids,
          amount_refunded: (reply.refundedAmount ?? 0n).toString(),
        }),
        amount: delivery.amount,
        ...(minimum !== undefined &&
          delivery.amount < minimum && {
            note: `${slot.name}: ${recipient} received ${delivery.amount} (smallest ${receiveAsset} units), below the quote's minimum of ${minimum}. Ask the swap provider (deposit address ${depositAddress}).`,
          }),
      });
      return;
    }
    case "REFUNDED":
      await slot.record({
        kind: "swap_refunded",
        swap: update({
          amount_refunded: (reply.refundedAmount ?? 0n).toString(),
          refund_reason: reply.refundReason ?? "",
        }),
        refunded: reply.refundedAmount,
        reason,
        refundTo,
      });
      return;
    case "FAILED":
      await slot.record({ kind: "swap_failed", swap: update(), reason, refundTo });
      return;
    case "INCOMPLETE_DEPOSIT":
      await slot.record({
        kind: "swap_open",
        swap: update(),
        note: `${slot.name}: the swap provider received less than quoted at ${depositAddress}; it refunds by the deadline (${record.deadline}). Investigate.`,
      });
      return;
    default:
      await slot.record({
        kind: "swap_open",
        swap: update(),
        ...(stuck && {
          note: `${slot.name}: swap not finished 24 hours after it was saved (provider status ${reply.status}, deposit address ${depositAddress}). Ask the swap provider before sending anything.`,
        }),
      });
  }
}
