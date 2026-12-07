import type { AppDeps } from "../app.js";
import type { AssetId } from "../assets/payout-address.js";
import { DepositUnavailableError, type ChainAdapter, type NewDeposit } from "../chains/adapter.js";
import { isBelowMinimum, minInvoiceAmount } from "./minimum-amount.js";
import { newDepositOrUnavailable } from "./new-deposit.js";
import { askedAmountFor } from "./payer-pays.js";
import { lockPrice, type LockedRate, type PriceUnit } from "./pricing.js";

export type QuoteRefusal =
  | { kind: "no_price" }
  | { kind: "no_fx_rate" }
  | { kind: "payer_pays_unsupported"; coin: AssetId }
  | { kind: "no_network_fee_estimate"; coin: AssetId }
  | { kind: "below_minimum"; coin: AssetId; asked: bigint; minimum: bigint }
  | { kind: "deposit_unavailable"; coin: AssetId };

export type CoinQuote = {
  coin: AssetId;
  invoiceAmount: bigint;
  askedAmount: bigint;
  lockedRate: LockedRate;
  deposit: NewDeposit;
};

export type QuoteResult = { ok: true; quote: CoinQuote } | Refused;

type Refused = { ok: false; refusal: QuoteRefusal };

type PricingInput = {
  price: { unit: PriceUnit; units: bigint };
  feePaidByPayer: boolean;
  feeRate: string;
  deps: Pick<AppDeps, "getPrice" | "getUsdToFiat" | "estimateNetworkCost">;
  now: number;
};

export async function quoteInvoice(input: PricingInput & { chain: Pick<ChainAdapter, "asset" | "newDeposit"> }): Promise<QuoteResult> {
  const coin = input.chain.asset;
  const payment = await lockedAmount(coin, input);
  if ("refusal" in payment) return payment;

  const asked = await askedAmount(coin, payment.amount, input);
  if (typeof asked !== "bigint") return asked;
  if (isBelowMinimum(coin, asked)) return refused({ kind: "below_minimum", coin, asked, minimum: minInvoiceAmount(coin) });

  const deposit = await newDepositOrUnavailable(input.chain);
  if (deposit instanceof DepositUnavailableError) return refused({ kind: "deposit_unavailable", coin: deposit.asset });

  return { ok: true, quote: { coin, invoiceAmount: payment.amount, askedAmount: asked, lockedRate: payment.rate, deposit } };
}

export function unknownRefusal(refusal: never): never {
  throw new Error(`no answer for the quote refusal ${(refusal as QuoteRefusal).kind}`);
}

/**
 * The coins whose asked amount for this price is at least their minimum. A
 * coin with no price or fee estimate now stays: the payer's choice locks the
 * price and checks again.
 */
export async function coinsAtLeastMinimum(input: PricingInput & { coins: AssetId[] }): Promise<AssetId[]> {
  const keep = await Promise.all(
    input.coins.map((coin) =>
      reachesMinimum(coin, input).catch((error: unknown) => {
        console.warn(`Minimum check for ${coin} failed; offering it, the choice checks again:`, error);
        return true;
      }),
    ),
  );
  return input.coins.filter((_, i) => keep[i]);
}

async function reachesMinimum(coin: AssetId, input: PricingInput): Promise<boolean> {
  const payment = await lockedAmount(coin, input);
  if ("refusal" in payment) return true;
  if (!isBelowMinimum(coin, payment.amount)) return true;
  if (!input.feePaidByPayer) return false;
  const asked = await askedAmount(coin, payment.amount, input);
  return typeof asked !== "bigint" || !isBelowMinimum(coin, asked);
}

function refused(refusal: QuoteRefusal): Refused {
  return { ok: false, refusal };
}

async function lockedAmount(coin: AssetId, input: PricingInput): Promise<{ amount: bigint; rate: LockedRate } | Refused> {
  const payment = await lockPrice({
    unit: input.price.unit,
    priceUnits: input.price.units,
    coin,
    getPrice: input.deps.getPrice,
    getUsdToFiat: input.deps.getUsdToFiat,
    now: input.now,
  });
  return typeof payment === "string" ? refused({ kind: payment }) : payment;
}

async function askedAmount(coin: AssetId, invoiceAmount: bigint, input: PricingInput): Promise<bigint | Refused> {
  const asked = await askedAmountFor({
    coin,
    invoiceAmount,
    feePaidByPayer: input.feePaidByPayer,
    merchantFee: input.feeRate,
    estimateNetworkCost: input.deps.estimateNetworkCost,
  });
  if (asked === "unsupported") return refused({ kind: "payer_pays_unsupported", coin });
  if (asked === undefined) return refused({ kind: "no_network_fee_estimate", coin });
  return asked;
}
