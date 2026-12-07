import type { AppDeps } from "../app.js";
import { isAssetId, type AssetId } from "../assets/payout-address.js";
import cryptos from "../storage/cryptos.json" with { type: "json" };
import { FIAT_CURRENCIES, isFiatCode, type FiatCode } from "../storage/currencies.js";
import { ceilDivide } from "../money/format.js";
import { isFreshFxRate } from "./fx-rates.js";
import { decimalStrToBigInt, intToDecimalStr } from "./money.function.js";

export type PriceUnit = FiatCode | AssetId;

export type LockedRate = {
  locked_at: number;
  coin_price_usd: string | null;
  coin_price_usd_at: number | null;
  fiat_per_usd: string | null;
  fiat_per_usd_at: number | null;
  price_asset_price_usd: string | null;
  price_asset_price_usd_at: number | null;
};

export function parsePriceUnit(value: string | undefined): PriceUnit | undefined {
  const unit = (value ?? "usd").trim().toLowerCase();
  return isFiatCode(unit) || isAssetId(unit) ? unit : undefined;
}

function decimalsOf(unit: PriceUnit): number {
  return isFiatCode(unit) ? FIAT_CURRENCIES[unit] : cryptos[unit].decimal;
}

export function parsePriceAmount(unit: PriceUnit, text: string): bigint | undefined {
  const units = decimalStrToBigInt(text, decimalsOf(unit));
  return units !== undefined && units > 0n ? units : undefined;
}

function exactDecimal(text: string): { units: bigint; scale: bigint } | undefined {
  const match = /^([0-9]+)(?:\.([0-9]{1,36}))?$/.exec(text.trim());
  if (!match) return undefined;
  const fraction = match[2] ?? "";
  const units = BigInt(match[1] + fraction);
  return units > 0n ? { units, scale: 10n ** BigInt(fraction.length) } : undefined;
}

export async function lockPrice(input: {
  unit: PriceUnit;
  priceUnits: bigint;
  coin: AssetId;
  getPrice: AppDeps["getPrice"];
  getUsdToFiat: AppDeps["getUsdToFiat"];
  now: number;
}): Promise<{ amount: bigint; rate: LockedRate } | "no_price" | "no_fx_rate"> {
  const { unit, priceUnits, coin, now } = input;
  const rate: LockedRate = {
    locked_at: now,
    coin_price_usd: null,
    coin_price_usd_at: null,
    fiat_per_usd: null,
    fiat_per_usd_at: null,
    price_asset_price_usd: null,
    price_asset_price_usd_at: null,
  };

  if (unit === coin) return { amount: priceUnits, rate };

  const [coinPrice, unitRate] = await Promise.all([
    input.getPrice(coin, "usd"),
    isFiatCode(unit)
      ? unit === "usd"
        ? { rate: "1", at: null }
        : input.getUsdToFiat(unit)
      : input.getPrice(unit, "usd").then((price) => price && { rate: price, at: now }),
  ]);
  const unitMissing = isFiatCode(unit) ? "no_fx_rate" : "no_price";
  if (coinPrice === undefined) return "no_price";
  if (!unitRate) return unitMissing;
  if (unitRate.at !== null && isFiatCode(unit) && !isFreshFxRate({ rate: unitRate.rate, at: unitRate.at }, now)) {
    return "no_fx_rate";
  }

  const coinUsd = exactDecimal(coinPrice);
  const unitValue = exactDecimal(unitRate.rate);
  if (!coinUsd) return "no_price";
  if (!unitValue) return unitMissing;

  rate.coin_price_usd = coinPrice;
  rate.coin_price_usd_at = now;
  let usdPerUnit: { numerator: bigint; denominator: bigint };
  if (isFiatCode(unit)) {
    rate.fiat_per_usd = unitRate.rate;
    rate.fiat_per_usd_at = unitRate.at;
    usdPerUnit = { numerator: unitValue.scale, denominator: unitValue.units };
  } else {
    rate.price_asset_price_usd = unitRate.rate;
    rate.price_asset_price_usd_at = now;
    usdPerUnit = { numerator: unitValue.units, denominator: unitValue.scale };
  }

  const coinScale = 10n ** BigInt(cryptos[coin].decimal);
  const unitScale = 10n ** BigInt(decimalsOf(unit));
  const amount = ceilDivide(
    priceUnits * usdPerUnit.numerator * coinUsd.scale * coinScale,
    unitScale * usdPerUnit.denominator * coinUsd.units,
  );
  return { amount, rate };
}

export function priceView(invoice: { currency?: string | null; amount_fiat: string }) {
  const unit = parsePriceUnit(invoice.currency ?? undefined);
  const amount =
    unit !== undefined && /^[0-9]+$/.test(invoice.amount_fiat)
      ? intToDecimalStr(BigInt(invoice.amount_fiat), decimalsOf(unit))
      : invoice.amount_fiat;
  return { unit: unit ?? invoice.currency ?? "usd", amount };
}

export function lockedRateView(rate: Partial<LockedRate> | null | undefined) {
  if (!rate?.locked_at) return null;
  return {
    lockedAt: rate.locked_at,
    coinPriceUsd: rate.coin_price_usd ?? null,
    coinPriceUsdAt: rate.coin_price_usd_at ?? null,
    fiatPerUsd: rate.fiat_per_usd ?? null,
    fiatPerUsdAt: rate.fiat_per_usd_at ?? null,
    priceAssetPriceUsd: rate.price_asset_price_usd ?? null,
    priceAssetPriceUsdAt: rate.price_asset_price_usd_at ?? null,
  };
}
