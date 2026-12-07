import { percentToBasisPoints } from "../money/percent.js";

export const MAX_UNDERPAID_PERCENT = 5;

export function toleranceBasisPoints(percent: number): bigint | undefined {
  return percentToBasisPoints(percent, 0, MAX_UNDERPAID_PERCENT);
}

export function minimumAcceptedAmount(amount: bigint, toleranceBps: bigint): bigint {
  return amount - (amount * toleranceBps) / 10_000n;
}

export function askedAmount(invoice: {
  amount: string;
  asked_amount?: string | null;
}): bigint {
  return BigInt(invoice.asked_amount || invoice.amount);
}

export function acceptedPaymentAmount(invoice: {
  amount: string;
  asked_amount?: string | null;
  underpaid?: number | null;
}): bigint {
  return minimumAcceptedAmount(
    askedAmount(invoice),
    toleranceBasisPoints(invoice.underpaid ?? 0) ?? 0n,
  );
}
