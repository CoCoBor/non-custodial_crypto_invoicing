import { createEvmRpc } from "./evm-rpc.js";

export type SolanaRpc = {
  call: (method: string, params: unknown[]) => Promise<unknown>;
};

export function createSolanaRpc(options: {
  url: string;
  sendApiKey?: boolean;
  fetcher?: typeof fetch;
}): SolanaRpc {
  return createEvmRpc({ ...options, label: "SOL" });
}

export const nowNodesSolRpc = createSolanaRpc({ url: "https://sol.nownodes.io" });
