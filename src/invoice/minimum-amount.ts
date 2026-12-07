import type { AssetId } from "../assets/payout-address.js";
import cryptos from "../storage/cryptos.json" with { type: "json" };

const MINIMUMS = new Map<string, bigint>(
  Object.entries(cryptos).map(([asset, entry]) => {
    if (!/^[1-9][0-9]*$/.test(entry.min_invoice_amount)) {
      throw new Error(`src/storage/cryptos.json: ${asset} needs min_invoice_amount, a positive whole number of smallest units`);
    }
    return [asset, BigInt(entry.min_invoice_amount)];
  }),
);

/** The least an invoice may ask the payer for in `asset`, in its smallest units (spec story 42). */
export function minInvoiceAmount(asset: AssetId): bigint {
  return MINIMUMS.get(asset)!;
}

export function isBelowMinimum(asset: AssetId, asked: bigint): boolean {
  return asked < minInvoiceAmount(asset);
}
