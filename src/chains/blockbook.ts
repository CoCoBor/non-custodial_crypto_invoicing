import { z } from "zod";

import { env } from "../config/env.js";
import type { ChainPayment } from "./adapter.js";

export type BlockbookApi = {
  get: (path: string) => Promise<unknown>;
  post: (path: string, body: string) => Promise<unknown>;
};

export function createBlockbookApi(options: {
  baseUrl: string;
  label: string;
  fetcher?: typeof fetch;
}): BlockbookApi {
  const { baseUrl, label } = options;

  async function call(method: "GET" | "POST", path: string, body?: string): Promise<unknown> {
    const fetcher = options.fetcher ?? globalThis.fetch;
    try {
      const res = await fetcher(`${baseUrl}${path}`, {
        method,
        headers: {
          "api-key": env.nowNodesApiKey,
          Accept: "application/json",
          ...(body !== undefined && { "Content-Type": "text/plain" }),
        },
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
        ...(body !== undefined && { body }),
      });

      if (!res.ok) {
        console.warn(`${label} Blockbook ${method} failed:`, path, res.status, (await res.text()).slice(0, 300));
        return undefined;
      }

      return await res.json();
    } catch (error) {
      console.warn(
        `${label} Blockbook ${method} failed:`,
        path,
        error instanceof Error ? error.message : "unknown error",
      );
      return undefined;
    }
  }

  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
  };
}

export const nowNodesBtcBlockbook = createBlockbookApi({
  baseUrl: "https://btcbook.nownodes.io/api/v2",
  label: "BTC",
});

export const nowNodesLtcBlockbook = createBlockbookApi({
  baseUrl: "https://ltcbook.nownodes.io/api/v2",
  label: "LTC",
});

const paymentsPageSchema = z
  .object({
    totalPages: z.number().int().nonnegative(),
    txs: z.number().int().nonnegative(),
    unconfirmedTxs: z.number().int().nonnegative(),

    transactions: z
      .array(
        z.object({
          txid: z.string().regex(/^[0-9a-fA-F]{64}$/),
          confirmations: z.number().int().nonnegative(),
          blockTime: z.number().int().positive().optional(),

          vout: z.array(
            z.object({
              value: z.string().regex(/^[0-9]+$/),
              isAddress: z.boolean().optional(),
              addresses: z.array(z.string()).optional(),
            }),
          ),
        }),
      )
      .default([]),
  })
  .refine(
    (data) => data.transactions.length > 0 || (data.txs === 0 && data.unconfirmedTxs === 0),
    { message: "Transaction details are missing" },
  );

const MAX_PAGES = 50;

export async function getBlockbookPayments(
  api: BlockbookApi,
  address: string,
): Promise<ChainPayment[] | undefined> {
  const payments: ChainPayment[] = [];
  const seenTxids = new Set<string>();
  let page = 1;

  for (;;) {
    const parsed = paymentsPageSchema.safeParse(
      await api.get(`/address/${encodeURIComponent(address)}?details=txs&page=${page}&pageSize=100`),
    );
    if (!parsed.success) return undefined;

    const data = parsed.data;
    if (data.totalPages > MAX_PAGES) {
      console.error("Blockbook payment listing is implausibly long", data.totalPages);
      return undefined;
    }

    for (const transaction of data.transactions) {
      const txid = transaction.txid.toLowerCase();
      // WHY: a new transaction pushes older ones onto the next page; without this a payment counts twice.
      if (seenTxids.has(txid)) continue;
      seenTxids.add(txid);

      let receivedAmount = 0n;
      for (const output of transaction.vout) {
        if (output.isAddress && output.addresses?.includes(address)) {
          receivedAmount += BigInt(output.value);
        }
      }

      if (receivedAmount > 0n) {
        payments.push({
          txid,
          amount: receivedAmount,
          confirmations: transaction.confirmations,
          ...(transaction.blockTime !== undefined && { seenAt: transaction.blockTime * 1000 }),
        });
      }
    }

    if (page >= data.totalPages) return payments;
    page += 1;
  }
}
