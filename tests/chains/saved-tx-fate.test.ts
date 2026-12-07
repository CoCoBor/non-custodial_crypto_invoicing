import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EvmRpc } from "../../src/chains/evm-rpc.js";
import type { SavedTxFate } from "../../src/chains/saved-tx-fate.js";
import type { SolanaRpc } from "../../src/chains/solana-rpc.js";
import type { TronApi } from "../../src/chains/tron-api.js";
import { evmSavedTxFate } from "../../src/transactions/evm-saved-tx.js";
import { solSavedTxFate } from "../../src/transactions/sol-saved-tx.js";
import { tronSavedTxFate } from "../../src/transactions/tron-saved-tx.js";

type Chain = "evm" | "tron" | "sol";
type Fate = SavedTxFate<unknown>["fate"];
type Read = "lookup" | "head" | "known";

type Scenario = {
  name: string;
  lookups: Array<"found" | "missing" | "fail">;
  head: "open" | "closing" | "closed" | "fail";
  known?: "known" | "unknown" | "fail";
  expect: Fate | Record<Chain, Fate>;
  reads: Record<Chain, Read[]>;
};

const scenarios: Scenario[] = [
  {
    name: "found at the first lookup",
    lookups: ["found"],
    head: "closed",
    expect: "landed",
    reads: { evm: ["lookup"], tron: ["lookup"], sol: ["head", "lookup"] },
  },
  {
    name: "not found, still inside its landing window",
    lookups: ["missing"],
    head: "open",
    expect: "can_land",
    reads: { evm: ["lookup", "head"], tron: ["lookup", "head"], sol: ["head", "lookup"] },
  },
  {
    name: "not found, past its window but not past the margin",
    lookups: ["missing"],
    head: "closing",
    expect: "wait",
    reads: { evm: ["lookup", "head"], tron: ["lookup", "head"], sol: ["head", "lookup"] },
  },
  {
    name: "stale lookup node: not found, head past the margin, the second lookup finds it",
    lookups: ["missing", "found"],
    head: "closed",
    expect: "landed",
    reads: { evm: ["lookup", "head", "lookup"], tron: ["lookup", "head", "lookup"], sol: ["head", "lookup", "lookup"] },
  },
  {
    name: "not found twice past the margin",
    lookups: ["missing", "missing"],
    head: "closed",
    known: "unknown",
    expect: "lost",
    reads: { evm: ["lookup", "head", "lookup", "known"], tron: ["lookup", "head", "lookup"], sol: ["head", "lookup", "lookup"] },
  },
  {
    name: "the head read fails",
    lookups: ["missing"],
    head: "fail",
    expect: "wait",
    reads: { evm: ["lookup", "head"], tron: ["lookup", "head"], sol: ["head"] },
  },
  {
    name: "the first lookup fails",
    lookups: ["fail"],
    head: "closed",
    expect: "wait",
    reads: { evm: ["lookup"], tron: ["lookup"], sol: ["head", "lookup"] },
  },
  {
    name: "the second lookup fails",
    lookups: ["missing", "fail"],
    head: "closed",
    expect: "wait",
    reads: { evm: ["lookup", "head", "lookup"], tron: ["lookup", "head", "lookup"], sol: ["head", "lookup", "lookup"] },
  },
  {
    name: "not found twice past the margin, but the node knows the transaction",
    lookups: ["missing", "missing"],
    head: "closed",
    known: "known",
    expect: { evm: "wait", tron: "lost", sol: "lost" },
    reads: { evm: ["lookup", "head", "lookup", "known"], tron: ["lookup", "head", "lookup"], sol: ["head", "lookup", "lookup"] },
  },
  {
    name: "not found twice past the margin, and the transaction lookup fails",
    lookups: ["missing", "missing"],
    head: "closed",
    known: "fail",
    expect: { evm: "wait", tron: "lost", sol: "lost" },
    reads: { evm: ["lookup", "head", "lookup", "known"], tron: ["lookup", "head", "lookup"], sol: ["head", "lookup", "lookup"] },
  },
];

const collapse = (reads: Read[]) => reads.filter((read, i) => read !== "head" || reads[i - 1] !== "head");

function nextLookup(s: Scenario, reads: Read[]) {
  const answer = s.lookups[reads.filter((r) => r === "lookup").length];
  reads.push("lookup");
  assert.ok(answer !== undefined, "more lookups than the scenario allows");
  return answer;
}

const hex = (n: bigint) => "0x" + n.toString(16);
const EVM_TX = { txid: "0x" + "ab".repeat(32), nonce: 5 };
const EVM_SENDER = "0x" + "11".repeat(20);
const EVM_CHAIN = { label: "ETH", lostAfterBlocks: 20n };
const EVM_HEAD = 1_000n;

async function runEvm(s: Scenario) {
  const reads: Read[] = [];
  const methods: string[] = [];
  const rpc: EvmRpc = {
    call: async (method, params) => {
      methods.push(method);
      switch (method) {
        case "eth_getTransactionReceipt": {
          const answer = nextLookup(s, reads);
          if (answer === "fail") return undefined;
          return answer === "missing" ? null : { transactionHash: EVM_TX.txid, status: "0x1", logs: [] };
        }
        case "eth_getTransactionCount": {
          reads.push("head");
          assert.equal(params[0], EVM_SENDER);
          if (params[1] === "latest") {
            if (s.head === "fail") return undefined;
            return hex(s.head === "open" ? 5n : 6n);
          }
          assert.equal(params[1], hex(EVM_HEAD - EVM_CHAIN.lostAfterBlocks));
          return hex(s.head === "closing" ? 5n : 6n);
        }
        case "eth_blockNumber":
          reads.push("head");
          return hex(EVM_HEAD);
        case "eth_getTransactionByHash":
          reads.push("known");
          if (s.known === "fail") return undefined;
          return s.known === "known" ? { hash: EVM_TX.txid } : null;
        default:
          throw new Error(`unexpected EVM call ${method}`);
      }
    },
  };
  const fate = await evmSavedTxFate(rpc, EVM_CHAIN, EVM_TX, EVM_SENDER);
  return { fate, reads: collapse(reads), methods };
}

const TRON_TX = { txid: "cd".repeat(32), expiration: 1_700_000_000_000 };
const TRON_MARGIN = 60_000;

async function runTron(s: Scenario) {
  const reads: Read[] = [];
  const api: TronApi = {
    post: async (path) => {
      switch (path) {
        case "/walletsolidity/gettransactioninfobyid": {
          const answer = nextLookup(s, reads);
          if (answer === "fail") return undefined;
          return answer === "missing" ? {} : { id: TRON_TX.txid, blockNumber: 7, blockTimeStamp: 1, receipt: { result: "SUCCESS" } };
        }
        case "/walletsolidity/getnowblock": {
          reads.push("head");
          if (s.head === "fail") return undefined;
          const past = { open: 0, closing: TRON_MARGIN, closed: TRON_MARGIN + 1 }[s.head];
          return { blockID: "ef".repeat(32), block_header: { raw_data: { number: 9, timestamp: TRON_TX.expiration + past } } };
        }
        default:
          throw new Error(`unexpected Tron call ${path}`);
      }
    },
  };
  const fate = await tronSavedTxFate(api, TRON_TX, TRON_MARGIN);
  return { fate, reads: collapse(reads) };
}

const SOL_TX = { signature: "5".repeat(88), lastValidBlockHeight: "500" };
const SOL_MARGIN = 150n;

async function runSol(s: Scenario) {
  const reads: Read[] = [];
  const rpc: SolanaRpc = {
    call: async (method) => {
      switch (method) {
        case "getSignatureStatuses": {
          const answer = nextLookup(s, reads);
          if (answer === "fail") return undefined;
          return { value: [answer === "missing" ? null : { err: null, confirmationStatus: "finalized" }] };
        }
        case "getBlockHeight": {
          reads.push("head");
          if (s.head === "fail") return undefined;
          return { open: 500, closing: 650, closed: 651 }[s.head];
        }
        default:
          throw new Error(`unexpected Solana call ${method}`);
      }
    },
  };
  const fate = await solSavedTxFate(rpc, SOL_TX, SOL_MARGIN);
  return { fate, reads: collapse(reads) };
}

const runners: Record<Chain, (s: Scenario) => Promise<{ fate: SavedTxFate<unknown>; reads: Read[] }>> = {
  evm: runEvm,
  tron: runTron,
  sol: runSol,
};

describe("a saved transaction's fate: one contract for EVM, Tron and Solana", () => {
  for (const chain of ["evm", "tron", "sol"] as const) {
    describe(chain, () => {
      for (const s of scenarios) {
        it(s.name, async () => {
          const { fate, reads } = await runners[chain](s);
          const expected = typeof s.expect === "string" ? s.expect : s.expect[chain];
          assert.equal(fate.fate, expected);
          assert.deepEqual(reads, s.reads[chain]);
          if (fate.fate === "wait") assert.ok(fate.reason.length > 0);
          if (fate.fate === "lost" || reads.lastIndexOf("lookup") > reads.indexOf("lookup")) {
            assert.ok(reads.indexOf("head") < reads.lastIndexOf("lookup"), "the head must be read before the final lookup");
          }
        });
      }
    });
  }

  it("EVM: the full proof reads exactly these calls, in this order", async () => {
    const lost = scenarios.find((s) => s.name === "not found twice past the margin")!;
    const { methods } = await runEvm(lost);
    assert.deepEqual(methods, [
      "eth_getTransactionReceipt",
      "eth_getTransactionCount",
      "eth_blockNumber",
      "eth_getTransactionCount",
      "eth_getTransactionReceipt",
      "eth_getTransactionByHash",
    ]);
  });

  it("EVM: a head lower than the margin waits without reading an older block", async () => {
    const reads: string[] = [];
    const rpc: EvmRpc = {
      call: async (method) => {
        reads.push(method);
        if (method === "eth_getTransactionReceipt") return null;
        if (method === "eth_getTransactionCount") return hex(6n);
        if (method === "eth_blockNumber") return hex(EVM_CHAIN.lostAfterBlocks - 1n);
        throw new Error(`unexpected EVM call ${method}`);
      },
    };
    const fate = await evmSavedTxFate(rpc, EVM_CHAIN, EVM_TX, EVM_SENDER);
    assert.equal(fate.fate, "wait");
    assert.deepEqual(reads, ["eth_getTransactionReceipt", "eth_getTransactionCount", "eth_blockNumber"]);
  });

  it("a landed verdict carries what the lookup that found it returned", async () => {
    const stale = scenarios.find((s) => s.name.startsWith("stale lookup node"))!;
    const evm = await runEvm(stale);
    assert.deepEqual(evm.fate, { fate: "landed", seen: { transactionHash: EVM_TX.txid, status: "0x1", logs: [] } });
    const tron = await runTron(stale);
    assert.equal(tron.fate.fate === "landed" && (tron.fate.seen as { id: string }).id, TRON_TX.txid);
    const sol = await runSol(stale);
    assert.deepEqual(sol.fate, { fate: "landed", seen: { err: null, finalized: true } });
  });
});
