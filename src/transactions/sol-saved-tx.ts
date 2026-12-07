import { z } from "zod";

import { savedTxFate, windowFromHead, type SavedTxFate } from "../chains/saved-tx-fate.js";
import type { SolanaRpc } from "../chains/solana-rpc.js";

const u64Number = z.number().int().nonnegative();

async function finalizedBlockHeight(rpc: SolanaRpc): Promise<bigint | undefined> {
  const parsed = u64Number.safeParse(await rpc.call("getBlockHeight", [{ commitment: "finalized" }]));
  return parsed.success ? BigInt(parsed.data) : undefined;
}

/**
 * undefined: the lookup failed. null: not found (not landed yet, or expired).
 * err set: it landed and failed: the fee was paid, nothing else happened.
 */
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
        // Also look past the recent cache, so an old transaction is found, not "null".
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
    // Read the finalized height BEFORE the status: if it is already past
    // lastValidBlockHeight and the status still finds nothing, it never landed.
    windowBeforeLookup: true,
    lookup: () => signatureStatus(rpc, saved.signature),
    lookupFailed: "SOL signature status unavailable",
    window: async () => {
      const height = await finalizedBlockHeight(rpc);
      if (height === undefined) return { unavailable: "SOL block height unavailable" };
      // A provider's nodes can be at different heights: the one answering the
      // status may not have the block holding it yet. Only a margin past the
      // last valid height, and a second lookup, prove it never landed.
      return windowFromHead({
        head: height,
        lastValid: BigInt(saved.lastValidBlockHeight),
        margin: lostMarginBlocks,
        closing: `SOL payout ${saved.signature} expired unseen; waiting ${lostMarginBlocks} blocks before rebuilding it`,
      });
    },
  });
}
