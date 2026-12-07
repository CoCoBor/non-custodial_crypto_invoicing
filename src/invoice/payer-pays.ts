import type { AppDeps } from "../app.js";
import type { AssetId } from "../assets/payout-address.js";
import { parseFeeRate, payerPaysAskedAmount } from "../money/payout-split.js";

export async function askedAmountFor(input: {
  coin: AssetId;
  invoiceAmount: bigint;
  feePaidByPayer: boolean;
  merchantFee: string;
  estimateNetworkCost: AppDeps["estimateNetworkCost"];
}): Promise<bigint | "unsupported" | undefined> {
  if (!input.feePaidByPayer) return input.invoiceAmount;

  const feeRate = parseFeeRate(input.merchantFee);
  if (feeRate === undefined) throw new Error("merchant fee rate is invalid");

  const estimate = await input.estimateNetworkCost(input.coin);
  if (estimate === "unsupported" || estimate === undefined) return estimate;

  return payerPaysAskedAmount({
    invoiceAmount: input.invoiceAmount,
    estimatedNetworkCost: estimate,
    feeRate,
  });
}
