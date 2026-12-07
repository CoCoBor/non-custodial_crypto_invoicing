import { z } from "zod";

import { savedTxFate, windowFromHead, type SavedTxFate } from "../chains/saved-tx-fate.js";
import type { SolanaRpc } from "../chains/solana-rpc.js";

const u64Number = z.number().int().nonnegative();

async function finalizedBlockHeight(rpc: SolanaRpc): Promise<bigint | undefined> {
  const parsed = u64Number.safeParse(await rpc.call("getBlockHeight", [{ commitment: "finalized" }]));
  return parsed.success ? BigInt(parsed.data) : undefined;
}

async function signatureStatus(rpc: SolanaRpc, signature: string) {
  const parsed = z
    .object({
      value: z.tuple([
        z
          .object({
            err: z.unknown(),
            confirmationStatus: z.enum(["processed", "confirmed", "finalized"]).nullable(),
          })
          .nullable(),
      ]),
    })
    .safeParse(
      await rpc.call("getSignatureStatuses", [
        [signature],
        // WHY: without it an old landed transaction reads as not found, could be called lost, and be paid twice.
        { searchTransactionHistory: true },
      ]),
    );
  if (!parsed.success) return undefined;
  const status = parsed.data.value[0];
  return status === null ? null : { err: status.err ?? null, finalized: status.confirmationStatus === "finalized" };
}

export type SignatureStatus = NonNullable<Awaited<ReturnType<typeof signatureStatus>>>;

export async function solSavedTxFate(
  rpc: SolanaRpc,
  saved: { signature: string; lastValidBlockHeight: string },
  lostMarginBlocks: bigint,
): Promise<SavedTxFate<SignatureStatus>> {
  return await savedTxFate({
    windowBeforeLookup: true,
    lookup: () => signatureStatus(rpc, saved.signature),
    lookupFailed: "SOL signature status unavailable",
    window: async () => {
      const height = await finalizedBlockHeight(rpc);
      if (height === undefined) return { unavailable: "SOL block height unavailable" };
      return windowFromHead({
        head: height,
        lastValid: BigInt(saved.lastValidBlockHeight),
        margin: lostMarginBlocks,
        closing: `SOL payout ${saved.signature} expired unseen; waiting ${lostMarginBlocks} blocks before rebuilding it`,
      });
    },
  });
}
