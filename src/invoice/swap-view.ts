export type StoredSwapRecord = {
  provider?: string | null;
  deposit_address?: string | null;
  recipient?: string | null;
  receive_crypto?: string | null;
  status?: string | null;
  deadline?: string | null;
  amount_in?: string | null;
  min_amount_out?: string | null;
  amount_delivered?: string | null;
  amount_refunded?: string | null;
  refund_reason?: string | null;
  destination_txids?: string[] | null;
};

export function swapView(swap: StoredSwapRecord | null | undefined) {
  if (!swap?.deposit_address) return null;
  return {
    provider: swap.provider || "near_intents",
    depositAddress: swap.deposit_address,
    receiveCrypto: swap.receive_crypto ?? "",
    recipient: swap.recipient ?? "",
    status: swap.status ?? "",
    deadline: swap.deadline ?? "",
    amountIn: swap.amount_in ?? "0",
    minAmountOut: swap.min_amount_out ?? "",
    amountDelivered: swap.amount_delivered ?? "0",
    amountRefunded: swap.amount_refunded ?? "0",
    refundReason: swap.refund_reason ?? "",
    deliveryTxids: swap.destination_txids ?? [],
  };
}
