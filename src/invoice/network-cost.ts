import type { AssetId } from "../assets/payout-address.js";
import type { ChainRegistry } from "../chains/adapter.js";
import { chainAdapters } from "../chains/registry.js";

export async function estimatePayoutNetworkCost(
  coin: AssetId,
  registry: ChainRegistry = chainAdapters,
): Promise<bigint | "unsupported" | undefined> {
  const chain = registry[coin];
  if (chain === undefined) return "unsupported";
  return await chain.estimateNetworkCost();
}
