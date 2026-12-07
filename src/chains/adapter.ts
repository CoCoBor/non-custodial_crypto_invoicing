import type { AssetId } from "../assets/payout-address.js";
import type { SealedSecret } from "../security/secret-envelope.js";

export type DepositKey =
  | { kind: "sealed_key"; sealed: SealedSecret }
  | { kind: "subaddress"; index: number };

export type NewDeposit = { address: string; key: DepositKey };

export class DepositUnavailableError extends Error {
  constructor(
    readonly asset: AssetId,
    reason: string,
  ) {
    super(`${asset} deposits are unavailable: ${reason}`);
    this.name = "DepositUnavailableError";
  }
}

export type ChainPayment = {
  txid: string;
  amount: bigint;
  confirmations: number;
  seenAt?: number;
};

export type TransferKind =
  | "gas_top_up"
  | "gas_sweep"
  | "merchant_payout"
  | "platform_fee"
  | "refund_route"
  | "swap_deposit";

export type Transfer = {
  kind: TransferKind;
  to: string;
  amount: bigint;
  txid: string;
};

export type PayoutPlan = {
  transfers: Transfer[];
  platformFee: bigint;
  networkCost: bigint;
};

export type PayoutCheckpoint = {
  state: string;
  plan: PayoutPlan;
};

export type PayoutSplit = (received: bigint, networkCost: bigint) => { platformFee: bigint; merchantAmount: bigint } | undefined;

export type PayoutRequest = {
  depositAddress: string;
  depositKey: DepositKey;
  destination: string;
  destinationKind: "merchant_payout" | "refund_route" | "swap_deposit";
  receiveAsset: AssetId;
  split: PayoutSplit;
  minimumAmount: bigint;
  checkpoint: PayoutCheckpoint | undefined;
  // WHY: broadcast nothing until this resolved true; false means another run owns the payout (paying twice).
  saveCheckpoint: (next: PayoutCheckpoint) => Promise<boolean>;
};

export type PayoutResult =
  | { status: "paid"; transfers: Transfer[]; note?: string }
  | { status: "pending"; reason: string; review?: string }
  | { status: "too_small"; reason: string }
  | { status: "failed"; message: string; transfers: Transfer[] };

export type AfterPayoutRequest = {
  depositAddress: string;
  depositKey: DepositKey;
  state: string;
  // WHY: as saveCheckpoint: broadcast nothing until this resolved true.
  saveState: (next: string) => Promise<boolean>;
};

export type AfterPayoutResult =
  | { status: "done"; transfers: Transfer[] }
  | { status: "pending"; reason: string };

export type ChainAdapter = {
  asset: AssetId;
  requiredConfirmations: number;
  isValidAddress: (address: string) => boolean;
  canPayOutAs: (receiveAsset: AssetId) => boolean;
  newDeposit: () => Promise<NewDeposit>;
  // WHY: undefined for a failed or partial lookup, never []: the watcher reads [] as "nothing was paid".
  getPayments: (address: string) => Promise<ChainPayment[] | undefined>;
  estimateNetworkCost: () => Promise<bigint | "unsupported" | undefined>;
  payout: (request: PayoutRequest) => Promise<PayoutResult>;
  afterPayout?: (request: AfterPayoutRequest) => Promise<AfterPayoutResult>;
};

export type ChainRegistry = Partial<Record<AssetId, ChainAdapter>>;
