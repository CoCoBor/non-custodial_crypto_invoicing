import { checkPayoutAddress } from "../assets/payout-address.js";
import cryptos from "../storage/cryptos.json" with { type: "json" };
import { estimateXmrNetworkCost, getXmrPayments, newXmrDeposit, payOutXmr, type XmrDeps } from "../transactions/xmr.js";
import type { ChainAdapter } from "./adapter.js";

export function createXmrAdapter(deps: XmrDeps): ChainAdapter {
  return {
    asset: "xmr",
    requiredConfirmations: cryptos.xmr.required_confirmations,
    isValidAddress: (address) => checkPayoutAddress("xmr", address) === "valid",
    canPayOutAs: (receiveAsset) => receiveAsset === "xmr",
    newDeposit: () => newXmrDeposit(deps.wallet),
    getPayments: (address) => getXmrPayments(deps.wallet, address),
    estimateNetworkCost: () => estimateXmrNetworkCost(deps),
    payout: (request) => payOutXmr(request, deps),
  };
}
