import type { AssetId } from "../assets/payout-address.js";

export type SwapProvider = "near_intents" | "exolix";

export type SwapRequest = {
  from: AssetId;
  to: AssetId;
  amountIn: bigint;
  recipient: string;
  refundTo: string;
  maxLossBps: number;
};

export type SwapQuote = {
  provider: SwapProvider;
  swapId?: string;
  depositAddress: string;
  amountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  deadline?: number;
  record: unknown;
};

export type QuoteAnswer =
  | { kind: "ok"; quote: SwapQuote }
  | { kind: "too_small"; minimumIn?: bigint; reason: string }
  | { kind: "unavailable"; reason: string };

export const SWAP_STATUSES = [
  "PENDING_DEPOSIT",
  "KNOWN_DEPOSIT_TX",
  "INCOMPLETE_DEPOSIT",
  "PROCESSING",
  "SUCCESS",
  "REFUNDED",
  "FAILED",
] as const;

export type SwapStatusName = (typeof SWAP_STATUSES)[number];

export const FINAL_SWAP_STATUSES: readonly SwapStatusName[] = ["SUCCESS", "REFUNDED", "FAILED"];

export type SwapStatus = {
  status: SwapStatusName;
  amountIn?: bigint;
  amountOut?: bigint;
  refundedAmount?: bigint;
  refundReason?: string;
  originTxids: string[];
  deliveryTxids: string[];
};

export type SwapRef = {
  provider: string;
  depositAddress: string;
  swapId?: string;
};

export type SwapPort = {
  supports: (from: AssetId, to: AssetId) => boolean;
  quote: (request: SwapRequest) => Promise<QuoteAnswer>;
  start: (deposit: SwapRef & { txid: string }) => Promise<boolean>;
  status: (swap: SwapRef) => Promise<SwapStatus | undefined>;
};
