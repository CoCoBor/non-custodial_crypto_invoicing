export type LedgerPayment = {
  txid: string;
  amount: string;
  first_seen_at: number;
  confirmations: number;
  on_time: boolean;
  payout?: number | null;
};

export type Sweep = { payout: number; swept: bigint };

const isAtDeposit = (p: LedgerPayment) => p.payout === undefined || p.payout === null;

export function assignPayments<T extends LedgerPayment>(payments: T[], sweeps: Sweep[]): T[] {
  const result = payments.map((p) => ({ ...p }));
  const candidates = result
    .filter((p) => isAtDeposit(p) && p.confirmations >= 1)
    .sort((a, b) => b.confirmations - a.confirmations || a.first_seen_at - b.first_seen_at);

  let next = 0;
  for (const sweep of [...sweeps].sort((a, b) => a.payout - b.payout)) {
    let used = result
      .filter((p) => p.payout === sweep.payout)
      .reduce((sum, p) => sum + BigInt(p.amount), 0n);
    while (next < candidates.length && used < sweep.swept) {
      const payment = candidates[next]!;
      payment.payout = sweep.payout;
      used += BigInt(payment.amount);
      next += 1;
    }
  }
  return result;
}

export function readyToRoute<T extends LedgerPayment>(payments: T[], confirmations: number): T[] {
  return payments.filter((p) => isAtDeposit(p) && p.confirmations >= confirmations);
}

export function stillAtDeposit<T extends LedgerPayment>(payments: T[]): T[] {
  return payments.filter(isAtDeposit);
}

export function totalOf(payments: { amount: string }[]): bigint {
  return payments.reduce((sum, p) => sum + BigInt(p.amount), 0n);
}
