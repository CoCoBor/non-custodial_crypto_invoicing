import { z } from "zod";

import { savedTxFate, windowFromHead, type SavedTxFate } from "../chains/saved-tx-fate.js";
import type { TronApi } from "../chains/tron-api.js";
import type { RefBlock } from "../chains/tron-tx.js";

const blockSchema = z.object({
  blockID: z.string().regex(/^[0-9a-f]{64}$/),
  block_header: z.object({ raw_data: z.object({ number: z.number().int().nonnegative(), timestamp: z.number().int().positive() }) }),
});

export async function nowBlock(api: TronApi, solid = false): Promise<RefBlock | undefined> {
  const parsed = blockSchema.safeParse(await api.post(solid ? "/walletsolidity/getnowblock" : "/wallet/getnowblock", {}));
  if (!parsed.success) return undefined;
  const { number, timestamp } = parsed.data.block_header.raw_data;
  return { number: BigInt(number), blockId: parsed.data.blockID, timestamp };
}

export const infoSchema = z.object({
  id: z.string(),
  fee: z.number().int().nonnegative().optional(),
  blockNumber: z.number().int().nonnegative(),
  blockTimeStamp: z.number().int().positive(),
  receipt: z.object({ result: z.string().optional() }).optional(),
  log: z
    .array(z.object({ address: z.string(), topics: z.array(z.string()).optional(), data: z.string().optional() }))
    .optional(),
});
export type TxInfo = z.infer<typeof infoSchema>;

/** null: the node does not know it (yet). undefined: the lookup failed. */
async function solidTxInfo(api: TronApi, txid: string): Promise<TxInfo | null | undefined> {
  const reply = await api.post("/walletsolidity/gettransactioninfobyid", { value: txid });
  if (reply !== null && typeof reply === "object" && Object.keys(reply).length === 0) return null;
  const parsed = infoSchema.safeParse(reply);
  if (!parsed.success || parsed.data.id !== txid) return undefined;
  return parsed.data;
}

/**
 * What became of a saved transaction. "lost" needs proof: the solidified
 * head, read first, is `lostMarginMs` past its expiration, and a lookup made
 * after that still finds it in no solidified block. A lookup made before the
 * head is no proof: the block holding it may be solidified in between, or
 * come from a provider's node behind the one that answered the head.
 */
export async function tronSavedTxFate(api: TronApi, signed: { txid: string; expiration: number }, lostMarginMs: number): Promise<SavedTxFate<TxInfo>> {
  return await savedTxFate({
    lookup: () => solidTxInfo(api, signed.txid),
    lookupFailed: "Tron transaction lookup failed",
    window: async () => {
      const solidHead = await nowBlock(api, true);
      if (solidHead === undefined) return { unavailable: "Tron solidified block unavailable" };
      return windowFromHead({
        head: BigInt(solidHead.timestamp),
        lastValid: BigInt(signed.expiration),
        margin: BigInt(lostMarginMs),
        closing: `Tron transaction ${signed.txid} expired; waiting ${lostMarginMs} ms past its expiration before rebuilding it`,
      });
    },
  });
}
