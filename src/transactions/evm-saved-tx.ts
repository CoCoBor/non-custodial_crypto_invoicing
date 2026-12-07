import { z } from "zod";

import type { EvmRpc } from "../chains/evm-rpc.js";
import { savedTxFate, type SavedTxFate } from "../chains/saved-tx-fate.js";
import type { EvmChain } from "./evm.js";

export const hexQuantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/);
export const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export async function quantity(rpc: EvmRpc, method: string, params: unknown[]): Promise<bigint | undefined> {
  const parsed = hexQuantity.safeParse(await rpc.call(method, params));
  return parsed.success ? BigInt(parsed.data) : undefined;
}

const receiptSchema = z.object({
  transactionHash: txHash,
  status: z.enum(["0x0", "0x1"]),
  logs: z.array(
    z.object({
      address: z.string(),
      topics: z.array(z.string()),
      data: z.string(),
      removed: z.boolean().optional(),
    }),
  ),
});
export type Receipt = z.infer<typeof receiptSchema>;

async function receiptOf(rpc: EvmRpc, txid: string): Promise<Receipt | null | undefined> {
  const reply = await rpc.call("eth_getTransactionReceipt", [txid]);
  if (reply === null) return null;
  const parsed = receiptSchema.safeParse(reply);
  if (!parsed.success || parsed.data.transactionHash.toLowerCase() !== txid) return undefined;
  return parsed.data;
}

async function transactionKnown(rpc: EvmRpc, txid: string): Promise<boolean | undefined> {
  const reply = await rpc.call("eth_getTransactionByHash", [txid]);
  if (reply === null) return false;
  const parsed = z.object({ hash: txHash }).safeParse(reply);
  if (!parsed.success || parsed.data.hash.toLowerCase() !== txid) return undefined;
  return true;
}

export async function evmSavedTxFate(
  rpc: EvmRpc,
  chain: Pick<EvmChain, "label" | "lostAfterBlocks">,
  tx: { txid: string; nonce: number },
  sender: string,
): Promise<SavedTxFate<Receipt>> {
  return await savedTxFate({
    lookup: () => receiptOf(rpc, tx.txid),
    lookupFailed: `${chain.label} receipt lookup failed`,
    window: async () => {
      const latest = await quantity(rpc, "eth_getTransactionCount", [sender, "latest"]);
      if (latest === undefined) return { unavailable: `${chain.label} nonce of ${sender} unavailable` };
      if (BigInt(tx.nonce) >= latest) return "open";

      const head = await quantity(rpc, "eth_blockNumber", []);
      if (head === undefined) return { unavailable: `${chain.label} block number unavailable` };
      const recent = { closing: `nonce ${tx.nonce} of ${sender} was used in the last ${chain.lostAfterBlocks} blocks; waiting for the receipt of ${tx.txid}` };
      if (head < chain.lostAfterBlocks) return recent;
      const usedLongAgo = await quantity(rpc, "eth_getTransactionCount", [sender, "0x" + (head - chain.lostAfterBlocks).toString(16)]);
      if (usedLongAgo === undefined) return { unavailable: `${chain.label} nonce of ${sender} at an older block unavailable` };
      if (BigInt(tx.nonce) >= usedLongAgo) return recent;
      return "closed";
    },
    confirmUnknown: async () => {
      const known = await transactionKnown(rpc, tx.txid);
      if (known === undefined) return { wait: `${chain.label} transaction lookup failed` };
      if (known) return { wait: `${tx.txid} is known to the node but has no receipt yet` };
      return "unknown";
    },
  });
}
