import { z } from "zod";

import { env } from "../config/env.js";

export type EvmRpc = {
  call: (method: string, params: unknown[]) => Promise<unknown>;
};

export function createEvmRpc(options: {
  url: string;
  label: string;
  sendApiKey?: boolean;
  fetcher?: typeof fetch;
}): EvmRpc {
  const { url, label } = options;
  const sendApiKey = options.sendApiKey ?? true;

  return {
    async call(method, params) {
      const fetcher = options.fetcher ?? globalThis.fetch;
      try {
        const res = await fetcher(url, {
          method: "POST",
          headers: {
            ...(sendApiKey && { "api-key": env.nowNodesApiKey }),
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(10_000),
          // WHY: a redirect would carry the api-key header to another host.
          redirect: "error",
        });

        if (!res.ok) {
          console.warn(`${label} RPC HTTP failed:`, method, res.status);
          return undefined;
        }

        const body: unknown = await res.json();
        const rpcError = z
          .object({ error: z.object({ code: z.number(), message: z.string() }) })
          .safeParse(body);
        if (rpcError.success) {
          console.warn(`${label} RPC error:`, method, rpcError.data.error.code, rpcError.data.error.message.slice(0, 300));
          return undefined;
        }

        const result = z.object({ result: z.unknown() }).safeParse(body);
        return result.success ? result.data.result : undefined;
      } catch (error) {
        console.warn(`${label} RPC request failed:`, method, error instanceof Error ? error.message : "unknown error");
        return undefined;
      }
    },
  };
}

export const nowNodesEthRpc = createEvmRpc({ url: "https://eth.nownodes.io/", label: "ETH" });
export const nowNodesBscRpc = createEvmRpc({ url: "https://bsc.nownodes.io/", label: "BSC" });
