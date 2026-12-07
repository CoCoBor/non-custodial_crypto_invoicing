import type { AssetId } from "../assets/payout-address.js";
import type {
  ChainAdapter,
  ChainRegistry,
  PayoutCheckpoint,
  PayoutRequest,
  PayoutResult,
} from "../chains/adapter.js";
import { User } from "../database/users.model.js";
import type { SwapPort, SwapQuote, SwapRef } from "../swap/swap-port.js";

export const DEFAULT_SWAP_MAX_LOSS_BPS = 50;

// WHY: the provider (EXACT_INPUT) must get exactly the quoted amount: a plan that sends another
// amount is refused before its save, and that amount is quoted again.
const QUOTE_ATTEMPTS = 3;

export type SwapPayout =
  | { kind: "payout"; result: PayoutResult; quote: SwapQuote | undefined }
  | { kind: "too_small"; reason: string }
  | { kind: "wait"; reason: string; review?: string };

function swapDepositOf(plan: PayoutCheckpoint["plan"]): bigint | undefined {
  const deposits = plan.transfers.filter((t) => t.kind === "swap_deposit");
  return deposits.length === 1 ? deposits[0]!.amount : undefined;
}

export async function payIntoSwap(input: {
  adapter: ChainAdapter;
  swap: SwapPort;
  to: AssetId;
  recipient: string;
  maxLossBps: number;
  received: bigint;
  request: Pick<PayoutRequest, "depositAddress" | "depositKey" | "split" | "minimumAmount">;
  save: (next: PayoutCheckpoint, quote: SwapQuote) => Promise<boolean>;
}): Promise<SwapPayout> {
  const { adapter, request } = input;

  const estimate = await adapter.estimateNetworkCost();
  if (estimate === undefined) return { kind: "wait", reason: "network cost estimate unavailable" };
  const split = request.split(input.received, typeof estimate === "bigint" ? estimate : 0n);
  if (split === undefined) return { kind: "too_small", reason: "fees and network cost would take it all" };

  let amountIn = split.merchantAmount;
  for (let attempt = 0; attempt < QUOTE_ATTEMPTS; attempt += 1) {
    const answer = await input.swap.quote({
      from: adapter.asset,
      to: input.to,
      amountIn,
      recipient: input.recipient,
      refundTo: request.depositAddress,
      maxLossBps: input.maxLossBps,
    });
    if (answer.kind === "too_small") {
      return { kind: "too_small", reason: `below the swap's minimum (${answer.reason})` };
    }
    if (answer.kind === "unavailable") return { kind: "wait", reason: `swap quote: ${answer.reason}` };
    const quote = answer.quote;
    if (!adapter.isValidAddress(quote.depositAddress) || quote.depositAddress === request.depositAddress) {
      return {
        kind: "wait",
        reason: "unusable swap deposit address",
        review: `The swap provider gave deposit address "${quote.depositAddress}", which is not a usable ${adapter.asset} address. Nothing was sent: the funds are still at deposit address ${request.depositAddress}. The watcher asks for a new quote each pass.`,
      };
    }

    const gate: { planned: bigint | undefined | "none"; saved: boolean } = { planned: "none", saved: false };
    const result = await adapter.payout({
      ...request,
      destination: quote.depositAddress,
      destinationKind: "swap_deposit",
      receiveAsset: adapter.asset,
      checkpoint: undefined,
      saveCheckpoint: async (next) => {
        gate.planned = swapDepositOf(next.plan);
        if (gate.planned !== quote.amountIn) return false;
        gate.saved = await input.save(next, quote);
        return gate.saved;
      },
    });

    const planned = gate.planned;
    if (planned === "none" || planned === quote.amountIn) {
      return { kind: "payout", result, quote: gate.saved ? quote : undefined };
    }
    if (planned === undefined) {
      return {
        kind: "wait",
        reason: "the payout plan has no single swap deposit",
        review: `The ${adapter.asset} adapter planned a swap payout without exactly one swap_deposit transfer, so nothing was sent. The funds are still at deposit address ${request.depositAddress}. This is an adapter bug.`,
      };
    }
    if (planned <= 0n) return { kind: "too_small", reason: "nothing left for the swap" };
    amountIn = planned;
  }
  return { kind: "wait", reason: "the payout amount kept changing between quotes; nothing was sent" };
}

const isHex = (txid: string) => /^(0x)?[0-9a-fA-F]+$/.test(txid);
const sameTxid = (a: string, b: string) =>
  isHex(a) && isHex(b) ? a.toLowerCase().replace(/^0x/, "") === b.toLowerCase().replace(/^0x/, "") : a === b;

export type Delivery =
  | { kind: "seen"; amount: bigint; txids: string[] }
  | { kind: "not_seen"; reason: string }
  | { kind: "unknown"; reason: string }
  | { kind: "unverifiable"; reason: string };

export async function seenDelivery(input: {
  chains: ChainRegistry;
  receiveAsset: string;
  recipient: string;
  deliveryTxids: string[];
}): Promise<Delivery> {
  if (input.deliveryTxids.length === 0) return { kind: "not_seen", reason: "the provider names no delivery transaction" };
  if (input.receiveAsset === "xmr") {
    return {
      kind: "unverifiable",
      reason: `Monero does not show who received a transaction, so the delivery can't be checked on chain: ask the merchant to confirm that XMR transaction ${input.deliveryTxids.join(", ")} reached ${input.recipient}, then complete the invoice by hand`,
    };
  }
  const adapter = (input.chains as Record<string, ChainAdapter | undefined>)[input.receiveAsset];
  if (adapter === undefined) return { kind: "unknown", reason: `no ${input.receiveAsset} chain adapter to check the delivery` };

  const payments = await adapter.getPayments(input.recipient);
  if (payments === undefined) return { kind: "unknown", reason: `the ${input.receiveAsset} lookup of ${input.recipient} failed or is incomplete` };

  const delivered = payments.filter((p) => input.deliveryTxids.some((txid) => sameTxid(txid, p.txid)));
  if (delivered.length === 0) return { kind: "not_seen", reason: "the delivery is not on the receive chain yet" };
  if (delivered.some((p) => p.confirmations < adapter.requiredConfirmations)) {
    return { kind: "not_seen", reason: "the delivery is waiting for confirmations" };
  }
  return {
    kind: "seen",
    amount: delivered.reduce((sum, p) => sum + p.amount, 0n),
    txids: delivered.map((p) => p.txid),
  };
}

export function swapRecord(quote: SwapQuote, receiveAsset: string, recipient: string): Record<string, unknown> {
  return {
    provider: quote.provider,
    provider_swap_id: quote.swapId ?? "",
    deposit_address: quote.depositAddress,
    recipient,
    receive_crypto: receiveAsset,
    status: "PENDING_DEPOSIT",
    deadline: quote.deadline === undefined ? "" : new Date(quote.deadline).toISOString(),
    amount_in: quote.amountIn.toString(),
    min_amount_out: quote.minAmountOut.toString(),
    amount_delivered: "0",
    amount_refunded: "0",
    quote_response: quote.record,
  };
}

export async function maxLossOf(invoice: { swap_max_loss_bps?: number | null; user_id: string }): Promise<number> {
  const valid = (bps: number | null | undefined): bps is number => Number.isInteger(bps) && bps! >= 50 && bps! <= 500;
  if (valid(invoice.swap_max_loss_bps)) return invoice.swap_max_loss_bps;
  const merchant = await User.findOne({ user_id: invoice.user_id }).select("swap_max_loss_bps").lean().exec();
  return valid(merchant?.swap_max_loss_bps) ? merchant.swap_max_loss_bps : DEFAULT_SWAP_MAX_LOSS_BPS;
}

export function swapRefOf(swap: { provider?: string | null; deposit_address: string; provider_swap_id?: string | null }): SwapRef {
  return {
    provider: swap.provider ?? "",
    depositAddress: swap.deposit_address,
    ...(swap.provider_swap_id ? { swapId: swap.provider_swap_id } : {}),
  };
}

export function quoteRef(quote: SwapQuote): SwapRef {
  return { provider: quote.provider, depositAddress: quote.depositAddress, ...(quote.swapId !== undefined ? { swapId: quote.swapId } : {}) };
}

export async function hintSwapStart(swap: SwapPort, ref: SwapRef, txid: string): Promise<void> {
  try {
    if (!(await swap.start({ ...ref, txid }))) console.warn("Swap provider did not take the deposit hint:", ref.depositAddress);
  } catch (error) {
    console.warn("Swap deposit hint failed:", ref.depositAddress, error instanceof Error ? error.message : error);
  }
}

export function refundToOf(savedQuote: unknown): string | undefined {
  const request = (savedQuote as { quoteRequest?: { refundTo?: unknown } } | null)?.quoteRequest;
  return typeof request?.refundTo === "string" && request.refundTo ? request.refundTo : undefined;
}

export function minAmountOutOf(swap: { min_amount_out?: string | null; quote_response?: unknown }): bigint | undefined {
  const text = swap.min_amount_out || (swap.quote_response as { quote?: { minAmountOut?: unknown } } | null)?.quote?.minAmountOut;
  return typeof text === "string" && /^[0-9]+$/.test(text) ? BigInt(text) : undefined;
}
