import type { ChainRegistry } from "../chains/adapter.js";
import { adapterFor } from "../chains/registry.js";
import { cancelUnpaidInvoice } from "./invoice.repository.js";

export type CancelResult = "cancelled" | "payment_seen" | "chain_unavailable";

export async function cancelIfUnpaid(
  invoice: { invoice_id: string; status?: string | null; paid_amount?: string | null; crypto?: string | null; address?: string | null },
  chains: ChainRegistry,
  now: number,
): Promise<CancelResult> {
  if (invoice.status !== "waiting" || (invoice.paid_amount ?? "0") !== "0") return "payment_seen";

  const address = invoice.address ?? "";
  if (address) {
    const adapter = adapterFor(invoice.crypto ?? "", chains);
    if (adapter === undefined) return "chain_unavailable";
    const payments = await adapter.getPayments(address);
    if (payments === undefined) return "chain_unavailable";
    if (payments.some((p) => p.amount > 0n)) return "payment_seen";
  }

  return (await cancelUnpaidInvoice(invoice.invoice_id, address, now)) ? "cancelled" : "payment_seen";
}
