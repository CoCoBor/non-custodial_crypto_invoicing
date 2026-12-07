import type { PayoutSplit } from "../chains/adapter.js";
import { decimalStrToBigInt } from "../invoice/money.function.js";
import { ceilDivide } from "./format.js";

export const FEE_RATE_DECIMALS = 8;
export const FEE_RATE_SCALE = 10n ** BigInt(FEE_RATE_DECIMALS);

export function parseFeeRate(text: string): bigint | undefined {
  const rate = decimalStrToBigInt(text, FEE_RATE_DECIMALS);
  return rate === undefined || rate >= FEE_RATE_SCALE ? undefined : rate;
}

export function splitPayout(input: {
  received: bigint;
  networkCost: bigint;
  feeRate: bigint;
  feeExempt?: bigint;
}): { platformFee: bigint; merchantAmount: bigint } | undefined {
  const { received, networkCost, feeRate } = input;
  const feeExempt = input.feeExempt ?? 0n;
  if (received < 0n || networkCost < 0n || feeRate < 0n || feeRate >= FEE_RATE_SCALE || feeExempt < 0n) {
    throw new RangeError("invalid payout split input");
  }

  const charged = received > feeExempt ? received - feeExempt : 0n;
  const platformFee = ceilDivide(charged * feeRate, FEE_RATE_SCALE);
  const merchantAmount = received - platformFee - networkCost;
  if (merchantAmount <= 0n) return undefined;
  return { platformFee, merchantAmount };
}

export function payoutSplit(input: { feeRate: bigint; feeExempt?: bigint }): PayoutSplit {
  const { feeRate } = input;
  const feeExempt = input.feeExempt ?? 0n;
  if (feeRate < 0n || feeRate >= FEE_RATE_SCALE || feeExempt < 0n) {
    throw new RangeError("invalid payout split input");
  }
  return (received, networkCost) => splitPayout({ received, networkCost, feeRate, feeExempt });
}

export function payerPaysAskedAmount(input: {
  invoiceAmount: bigint;
  estimatedNetworkCost: bigint;
  feeRate: bigint;
}): bigint {
  const { invoiceAmount, estimatedNetworkCost, feeRate } = input;
  if (invoiceAmount <= 0n || estimatedNetworkCost < 0n || feeRate < 0n || feeRate >= FEE_RATE_SCALE) {
    throw new RangeError("invalid payer-pays input");
  }
  return ceilDivide((invoiceAmount + estimatedNetworkCost) * FEE_RATE_SCALE, FEE_RATE_SCALE - feeRate);
}
