import { AbiCoder, getAddress, id, isAddress, keccak256, Transaction, Wallet } from "ethers";
import { z } from "zod";

import type { AssetId } from "../assets/payout-address.js";
import type { PayoutRequest, PayoutResult, PayoutSplit, Transfer } from "../chains/adapter.js";
import type { EvmRpc } from "../chains/evm-rpc.js";
import { decimalStrToBigInt } from "../invoice/money.function.js";
import { ceilDivide } from "../money/format.js";
import { openSecret, type SealedSecret, type SecretPurpose } from "../security/secret-envelope.js";
import { evmSavedTxFate, hexQuantity, quantity, type Receipt, txHash } from "./evm-saved-tx.js";

// WHY: legacy (type 0) transactions only: a fixed gas price makes the network cost known before
// sending, which the fee split needs.

export type EvmChain = {
  label: string;
  chainId: bigint;
  nativeAsset: AssetId;
  maxGasPrice: bigint;
  gasWalletPurpose: SecretPurpose;
  // WHY: keep below 128: a full (non-archive) node serves the nonce at an older block only within 128 blocks.
  lostAfterBlocks: bigint;
};

export type EvmToken = { asset: AssetId; contract: string; decimals: number };

export type PricePort = (asset: AssetId, currency: "usd") => Promise<string | undefined>;

export type EvmPayoutDeps = {
  chain: EvmChain;
  rpc: EvmRpc;
  platformAddress: string | undefined;
};

export type EvmTokenPayoutDeps = EvmPayoutDeps & {
  token: EvmToken;
  gasWalletKey: SealedSecret | undefined;
  getPrice: PricePort;
};

const TRANSFER_GAS = 21_000n;
export const TOKEN_GAS_MARGIN = 25_000n;
export const TOKEN_AMOUNT_CALLDATA_SLACK = 12n * 32n;
export const PAYER_PAYS_TOKEN_TRANSFER_GAS = 65_000n;
const GAS_PRICE_HEADROOM_PERCENT = 125n;
const BASE_FEE_HEADROOM = { numerator: 81n, denominator: 64n };
const NATIVE_DECIMALS = 18;
const PRICE_DECIMALS = 10;

const TRANSFER_TOPIC = id("Transfer(address,address,uint256)");
const TRANSFER_SELECTOR = id("transfer(address,uint256)").slice(0, 10);
const BALANCE_OF_SELECTOR = id("balanceOf(address)").slice(0, 10);

async function latestBaseFee(rpc: EvmRpc): Promise<{ baseFee: bigint | undefined } | undefined> {
  const parsed = z.object({ baseFeePerGas: hexQuantity.optional() }).safeParse(await rpc.call("eth_getBlockByNumber", ["latest", false]));
  if (!parsed.success) return undefined;
  return { baseFee: parsed.data.baseFeePerGas === undefined ? undefined : BigInt(parsed.data.baseFeePerGas) };
}

async function gasPriceToPay(rpc: EvmRpc, chain: EvmChain): Promise<bigint | undefined> {
  const [suggested, block] = await Promise.all([quantity(rpc, "eth_gasPrice", []), latestBaseFee(rpc)]);
  if (suggested === undefined || suggested <= 0n || block === undefined) return undefined;
  const { baseFee } = block;
  const price =
    baseFee === undefined
      ? ceilDivide(suggested * GAS_PRICE_HEADROOM_PERCENT, 100n)
      : ceilDivide(baseFee * BASE_FEE_HEADROOM.numerator, BASE_FEE_HEADROOM.denominator) + (suggested > baseFee ? suggested - baseFee : 0n);
  if (price > chain.maxGasPrice) {
    console.warn(`${chain.label} gas price is above the sanity cap:`, price);
    return undefined;
  }
  return price;
}

const nativeBalance = (rpc: EvmRpc, address: string) => quantity(rpc, "eth_getBalance", [address, "latest"]);
const nonceOf = (rpc: EvmRpc, address: string, block: "latest" | "pending") =>
  quantity(rpc, "eth_getTransactionCount", [address, block]);

async function tokenBalance(rpc: EvmRpc, contract: string, owner: string): Promise<bigint | undefined> {
  const data = BALANCE_OF_SELECTOR + AbiCoder.defaultAbiCoder().encode(["address"], [owner]).slice(2);
  const parsed = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .safeParse(await rpc.call("eth_call", [{ to: contract, data }, "latest"]));
  return parsed.success ? BigInt(parsed.data) : undefined;
}

async function codeAt(rpc: EvmRpc, address: string): Promise<string | undefined> {
  const parsed = z
    .string()
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
    .safeParse(await rpc.call("eth_getCode", [address, "latest"]));
  return parsed.success ? parsed.data : undefined;
}

async function broadcast(rpc: EvmRpc, chain: EvmChain, signed: SignedTx): Promise<void> {
  const parsed = txHash.safeParse(await rpc.call("eth_sendRawTransaction", [signed.raw]));
  if (parsed.success && parsed.data.toLowerCase() === signed.txid) {
    console.log(`${chain.label} payout transaction broadcast:`, signed.txid);
  }
  // WHY: never fail on a broadcast error: "already known" or "nonce too low" come after it landed; the receipt decides.
}

const signedTxSchema = z.object({
  kind: z.enum(["gas_top_up", "gas_sweep", "merchant_payout", "platform_fee", "refund_route", "swap_deposit"]),
  to: z.string(),
  amount: z.string().regex(/^[0-9]+$/),
  nonce: z.number().int().nonnegative(),
  raw: z.string().regex(/^0x[0-9a-fA-F]+$/),
  txid: txHash,
});
type SignedTx = z.infer<typeof signedTxSchema>;

async function signTx(
  wallet: Wallet,
  chain: EvmChain,
  tx: { kind: Transfer["kind"]; recipient: string; nonce: bigint; gasPrice: bigint } & (
    | { value: bigint }
    | { token: EvmToken; tokenAmount: bigint; gasLimit: bigint }
  ),
): Promise<SignedTx> {
  const isToken = "token" in tx;
  const raw = await wallet.signTransaction({
    type: 0,
    chainId: chain.chainId,
    nonce: Number(tx.nonce),
    gasPrice: tx.gasPrice,
    gasLimit: isToken ? tx.gasLimit : TRANSFER_GAS,
    to: isToken ? tx.token.contract : tx.recipient,
    value: isToken ? 0n : tx.value,
    data: isToken ? transferCalldata(tx.recipient, tx.tokenAmount) : "0x",
  });
  return {
    kind: tx.kind,
    to: getAddress(tx.recipient),
    amount: (isToken ? tx.tokenAmount : tx.value).toString(),
    nonce: Number(tx.nonce),
    raw,
    txid: keccak256(raw).toLowerCase(),
  };
}

const transferCalldata = (recipient: string, amount: bigint) =>
  TRANSFER_SELECTOR + AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [recipient, amount]).slice(2);

const asTransfer = (t: SignedTx): Transfer => ({ kind: t.kind, to: t.to, amount: BigInt(t.amount), txid: t.txid });

const stateSchema = z.discriminatedUnion("mode", [
  z.object({ v: z.literal(1), mode: z.literal("native"), txs: z.array(signedTxSchema).min(1) }),
  z.object({
    v: z.literal(1),
    mode: z.literal("token"),
    phase: z.enum(["top_up", "transfers"]),
    gasPrice: z.string().regex(/^[0-9]+$/),
    gasWallet: z.string(),
    topUp: signedTxSchema.optional(),
    txs: z.array(signedTxSchema).min(1),
    sweep: signedTxSchema.optional(),
  }),
]);
type PayoutState = z.infer<typeof stateSchema>;
type TokenState = Extract<PayoutState, { mode: "token" }>;

function readState(text: string): PayoutState | undefined {
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isValidEvmAddress(address: string): boolean {
  return isAddress(address) && BigInt(address) !== 0n;
}

type Prepared = { wallet: Wallet; gasPrice: bigint; nonce: bigint };

async function prepare(
  request: PayoutRequest,
  deps: EvmPayoutDeps,
  ownAsset: AssetId,
): Promise<Prepared | PayoutResult> {
  const { chain, rpc } = deps;
  const { depositAddress, destination } = request;
  const fail = (reason: string): PayoutResult => ({
    status: "failed",
    message: `${chain.label} payout stopped: ${reason}. Nothing was sent: all funds are still at deposit address ${depositAddress}. Fix the cause, then set the invoice back to "confirmed" to retry, or move the funds by hand with the deposit key.`,
    transfers: [],
  });

  if (deps.platformAddress === undefined || !isValidEvmAddress(deps.platformAddress)) {
    return {
      status: "pending",
      reason: `platform ${chain.label} address is not configured`,
      review: `The platform ${chain.label} address is not configured, so this payout waits. Nothing was sent: the funds are still at deposit address ${depositAddress}. Set it in the server config.`,
    };
  }
  if (request.receiveAsset !== ownAsset) return fail(`a ${ownAsset} deposit can't be paid out as ${request.receiveAsset}`);
  if (!isValidEvmAddress(destination)) return fail(`destination "${destination}" is not a valid ${chain.label} address`);
  if (getAddress(destination) === getAddress(depositAddress)) return fail("the destination is the deposit address itself");
  if (request.depositKey.kind !== "sealed_key") return fail("the deposit private key is missing");

  let wallet: Wallet;
  try {
    wallet = new Wallet(openSecret("ethereum-deposit-key", request.depositKey.sealed));
  } catch {
    return fail("the stored deposit key can't be opened");
  }
  if (getAddress(wallet.address) !== getAddress(depositAddress)) {
    return fail(`the stored key opens ${wallet.address}, not the deposit address. Do not retry; investigate the key storage`);
  }

  const chainId = await quantity(rpc, "eth_chainId", []);
  if (chainId === undefined) return { status: "pending", reason: `${chain.label} chain id unavailable` };
  if (chainId !== chain.chainId) {
    return {
      status: "pending",
      reason: `${chain.label} node is on chain ${chainId}`,
      review: `The ${chain.label} node answers for chain id ${chainId}, not ${chain.chainId}. Nothing was sent; fix the node URL.`,
    };
  }

  const gasPrice = await gasPriceToPay(rpc, chain);
  if (gasPrice === undefined) return { status: "pending", reason: `${chain.label} gas price unavailable` };

  const [latest, pending] = await Promise.all([nonceOf(rpc, depositAddress, "latest"), nonceOf(rpc, depositAddress, "pending")]);
  if (latest === undefined || pending === undefined) return { status: "pending", reason: "deposit nonce unavailable" };
  if (latest !== pending) {
    return {
      status: "pending",
      reason: "the deposit has a transaction in flight",
      review: `Deposit address ${depositAddress} has a transaction in flight (nonce ${latest}, pending ${pending}) that no saved payout knows. Funds may be moving; check the address on a block explorer before doing anything.`,
    };
  }

  return { wallet, gasPrice, nonce: latest };
}

async function followDepositTransfers(
  request: PayoutRequest,
  deps: EvmPayoutDeps,
  txs: SignedTx[],
  proof: (tx: SignedTx, receipt: Receipt) => bigint,
  alreadyMoved: Transfer[],
  sweep?: { tx: SignedTx; gasPrice: bigint },
): Promise<PayoutResult> {
  const { chain, rpc } = deps;
  const { depositAddress } = request;
  const moved: Transfer[] = [...alreadyMoved];
  const notes: string[] = [];
  const missing: SignedTx[] = [];
  let waiting: string | undefined;

  for (const tx of txs) {
    const found = await evmSavedTxFate(rpc, chain, tx, depositAddress);
    if (found.fate === "wait") {
      waiting ??= found.reason;
      continue;
    }
    if (found.fate === "can_land") {
      missing.push(tx);
      continue;
    }
    if (found.fate === "lost") {
      return {
        status: "failed",
        message: `${chain.label} payout stopped: saved transfer ${tx.txid} can never land, because another transaction used nonce ${tx.nonce} of deposit address ${depositAddress}. Someone else may hold the deposit key. Check the address on a block explorer; whatever is left is still there.`,
        transfers: moved,
      };
    }
    const receipt = found.seen;
    if (receipt.status === "0x0") {
      if (tx.kind === "platform_fee") {
        notes.push(`Platform transfer ${tx.txid} reverted: its gas was paid, but nothing moved. The platform's ${tx.amount} is still at deposit address ${depositAddress}; send it by hand.`);
        continue;
      }
      return {
        status: "failed",
        message: `${chain.label} payout stopped: transfer ${tx.txid} to ${tx.to} reverted: its gas was paid, but nothing moved. The funds are still at deposit address ${depositAddress}. Find out why the transfer was refused, then pay out by hand with the deposit key.`,
        transfers: moved,
      };
    }
    moved.push({ kind: tx.kind, to: tx.to, amount: proof(tx, receipt), txid: tx.txid });
  }

  for (const tx of missing) await broadcast(rpc, chain, tx);
  if (missing.length > 0) {
    if (sweep !== undefined) await broadcast(rpc, chain, sweep.tx);
    return { status: "pending", reason: "broadcast; waiting for the receipts" };
  }
  if (waiting !== undefined) return { status: "pending", reason: waiting };

  for (const transfer of moved) {
    const planned = txs.find((tx) => tx.txid === transfer.txid);
    if (planned === undefined || BigInt(planned.amount) === transfer.amount) continue;
    if (transfer.kind === "platform_fee") {
      notes.push(`Platform transfer ${transfer.txid} delivered ${transfer.amount}, not the planned ${planned.amount}.`);
      continue;
    }
    return {
      status: "failed",
      message: `${chain.label} payout: transfer ${transfer.txid} to ${transfer.to} landed but delivered ${transfer.amount}, not the planned ${planned.amount} (a token fee or a refused transfer). Anything not delivered is still at deposit address ${depositAddress}. Check the token's transfer rules, then settle the difference by hand.`,
      transfers: moved,
    };
  }
  if (sweep !== undefined) {
    const swept = await sweepOutcome(deps, depositAddress, sweep.tx, sweep.gasPrice);
    if ("pending" in swept) return { status: "pending", reason: swept.pending };
    if (swept.transfer !== undefined) moved.push(swept.transfer);
  }
  return { status: "paid", transfers: moved, ...(notes.length > 0 && { note: notes.join(" ") }) };
}

async function sweepOutcome(
  deps: EvmPayoutDeps,
  depositAddress: string,
  tx: SignedTx,
  gasPrice: bigint,
): Promise<{ transfer?: Transfer } | { pending: string }> {
  const { chain, rpc } = deps;
  const found = await evmSavedTxFate(rpc, chain, tx, depositAddress);
  if (found.fate === "wait") return { pending: found.reason };
  if (found.fate === "lost") return {};
  if (found.fate === "landed") return found.seen.status === "0x1" ? { transfer: asTransfer(tx) } : {};
  const balance = await nativeBalance(rpc, depositAddress);
  if (balance === undefined) return { pending: `${chain.label} deposit balance unavailable` };
  if (balance < BigInt(tx.amount) + gasPrice * TRANSFER_GAS) {
    console.warn(`${chain.label} gas sweep ${tx.txid} can't be paid for any more; the coin stays at`, depositAddress);
    return {};
  }
  await broadcast(rpc, chain, tx);
  return { pending: "gas sweep broadcast; waiting for its receipt" };
}

export function decideTransferCount(input: { balance: bigint; gasPrice: bigint; split: PayoutSplit }) {
  const { balance, gasPrice, split } = input;
  const fee = split(balance, 0n)?.platformFee ?? 0n;
  const transfers = fee === 0n ? 1n : 2n;
  const networkCost = gasPrice * TRANSFER_GAS * transfers;
  const shares = split(balance, networkCost);
  return shares === undefined ? undefined : { ...shares, networkCost };
}

export async function estimateEvmNativeNetworkCost(deps: { chain: EvmChain; rpc: EvmRpc }): Promise<bigint | undefined> {
  const gasPrice = await gasPriceToPay(deps.rpc, deps.chain);
  return gasPrice === undefined ? undefined : gasPrice * TRANSFER_GAS * 2n;
}

export async function payOutEvmNative(
  request: PayoutRequest,
  deps: EvmPayoutDeps,
  ownAsset: AssetId,
): Promise<PayoutResult> {
  const { chain, rpc } = deps;
  const { depositAddress, destination, destinationKind } = request;

  if (request.checkpoint !== undefined) {
    const state = readState(request.checkpoint.state);
    if (state?.mode !== "native") return unreadable(chain, depositAddress);
    return await followDepositTransfers(request, deps, state.txs, (tx) => BigInt(tx.amount), []);
  }

  const prepared = await prepare(request, deps, ownAsset);
  if (!("wallet" in prepared)) return prepared;
  const { wallet, gasPrice, nonce } = prepared;

  const balance = await nativeBalance(rpc, depositAddress);
  if (balance === undefined) return { status: "pending", reason: `${chain.label} balance unavailable` };
  if (balance < request.minimumAmount || balance === 0n) return { status: "pending", reason: "the deposit holds less than the payout minimum" };

  const code = await codeAt(rpc, destination);
  if (code === undefined) return { status: "pending", reason: `${chain.label} code lookup unavailable` };
  if (code !== "0x") {
    return {
      status: "failed",
      message: `${chain.label} payout stopped: destination ${destination} is a contract or delegated wallet and can't receive a 21,000-gas transfer. Nothing was sent: all funds are still at deposit address ${depositAddress}. Ask the merchant for a normal wallet address, then set the invoice back to "confirmed".`,
      transfers: [],
    };
  }

  const split = decideTransferCount({ balance, gasPrice, split: request.split });
  if (split === undefined) return { status: "too_small", reason: `${chain.label} payout is too small after fees` };

  const txs = [
    await signTx(wallet, chain, { kind: destinationKind, recipient: destination, nonce, gasPrice, value: split.merchantAmount }),
  ];
  if (split.platformFee > 0n) {
    txs.push(
      await signTx(wallet, chain, { kind: "platform_fee", recipient: deps.platformAddress!, nonce: nonce + 1n, gasPrice, value: split.platformFee }),
    );
  }

  const state: PayoutState = { v: 1, mode: "native", txs };
  const saved = await request.saveCheckpoint({
    state: JSON.stringify(state),
    plan: { transfers: txs.map(asTransfer), platformFee: split.platformFee, networkCost: split.networkCost },
  });
  if (!saved) return { status: "pending", reason: "another run saved this payout first" };

  return await followDepositTransfers(request, deps, txs, (tx) => BigInt(tx.amount), []);
}

function unreadable(chain: EvmChain, depositAddress: string): PayoutResult {
  return {
    status: "pending",
    reason: `unreadable saved ${chain.label} payout`,
    review: `The saved ${chain.label} payout is unreadable. Funds may still be at deposit address ${depositAddress}; check a block explorer before sending anything.`,
  };
}

// WHY: round up, in the platform's favour: the gas wallet's spend must be fully reimbursed.
async function nativeInTokenUnits(wei: bigint, deps: EvmTokenPayoutDeps): Promise<bigint | undefined> {
  if (wei === 0n) return 0n;
  const [nativeText, tokenText] = await Promise.all([
    deps.getPrice(deps.chain.nativeAsset, "usd"),
    deps.getPrice(deps.token.asset, "usd"),
  ]);
  const nativePrice = nativeText === undefined ? undefined : decimalStrToBigInt(nativeText, PRICE_DECIMALS);
  const tokenPrice = tokenText === undefined ? undefined : decimalStrToBigInt(tokenText, PRICE_DECIMALS);
  if (nativePrice === undefined || tokenPrice === undefined || nativePrice <= 0n || tokenPrice <= 0n) return undefined;
  return ceilDivide(
    wei * nativePrice * 10n ** BigInt(deps.token.decimals),
    tokenPrice * 10n ** BigInt(NATIVE_DECIMALS),
  );
}

const gasWalletSpend = (value: bigint, gasPrice: bigint) => (value === 0n ? 0n : value + gasPrice * TRANSFER_GAS);

export async function estimateEvmTokenNetworkCost(deps: Omit<EvmTokenPayoutDeps, "platformAddress" | "gasWalletKey">): Promise<bigint | undefined> {
  const gasPrice = await gasPriceToPay(deps.rpc, deps.chain);
  if (gasPrice === undefined) return undefined;
  const charged = gasPrice * (PAYER_PAYS_TOKEN_TRANSFER_GAS * 2n + TRANSFER_GAS);
  return await nativeInTokenUnits(charged, { ...deps, platformAddress: undefined, gasWalletKey: undefined });
}

function tokenProof(token: EvmToken, depositAddress: string) {
  return (tx: SignedTx, receipt: Receipt): bigint => {
    let delivered = 0n;
    for (const log of receipt.logs) {
      if (log.removed || log.topics.length !== 3 || log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
      if (getAddress(log.address) !== getAddress(token.contract)) continue;
      if (getAddress(addressFromTopic(log.topics[1]!)) !== getAddress(depositAddress)) continue;
      if (getAddress(addressFromTopic(log.topics[2]!)) !== getAddress(tx.to)) continue;
      delivered += BigInt(log.data === "0x" ? 0 : log.data);
    }
    return delivered;
  };
}

const addressFromTopic = (topic: string) => "0x" + topic.slice(-40);

export async function payOutEvmToken(request: PayoutRequest, deps: EvmTokenPayoutDeps): Promise<PayoutResult> {
  const { chain, rpc, token } = deps;
  const { depositAddress, destination, destinationKind } = request;

  if (request.checkpoint !== undefined) {
    const state = readState(request.checkpoint.state);
    if (state?.mode !== "token") return unreadable(chain, depositAddress);
    const { platformFee, networkCost } = request.checkpoint.plan;
    return await followTokenPayout(request, deps, state, platformFee, networkCost);
  }

  if (deps.gasWalletKey === undefined) {
    return {
      status: "pending",
      reason: `${chain.label} gas wallet is not configured`,
      review: `The ${chain.label} gas wallet key is not configured, so this token payout can't pay its gas and waits. Nothing was sent: the tokens are still at deposit address ${depositAddress}. Set the gas wallet key in the server config.`,
    };
  }
  let gasWallet: Wallet;
  try {
    gasWallet = new Wallet(openSecret(chain.gasWalletPurpose, deps.gasWalletKey));
  } catch {
    return {
      status: "pending",
      reason: `${chain.label} gas wallet key can't be opened`,
      review: `The ${chain.label} gas wallet key can't be opened with the current data key, so this token payout waits. Nothing was sent: the tokens are still at deposit address ${depositAddress}.`,
    };
  }

  const prepared = await prepare(request, deps, token.asset);
  if (!("wallet" in prepared)) return prepared;
  const { wallet, gasPrice, nonce } = prepared;

  const [received, depositGas] = await Promise.all([
    tokenBalance(rpc, token.contract, depositAddress),
    nativeBalance(rpc, depositAddress),
  ]);
  if (received === undefined || depositGas === undefined) return { status: "pending", reason: `${chain.label} balances unavailable` };
  if (received < request.minimumAmount || received === 0n) return { status: "pending", reason: "the deposit holds less than the payout minimum" };

  const estimates: bigint[] = [];
  for (const to of [destination, deps.platformAddress!]) {
    const estimate = await quantity(rpc, "eth_estimateGas", [{ from: depositAddress, to: token.contract, data: transferCalldata(to, received) }]);
    if (estimate === undefined || estimate <= 0n) {
      return { status: "pending", reason: `${chain.label} gas estimate for a ${token.asset} transfer to ${to} unavailable (the node, or the token refusing it)` };
    }
    estimates.push(estimate);
  }

  const plan = async (transferCount: number) => {
    const used = estimates.slice(0, transferCount);
    const gasLimits = used.map((estimate) => estimate + TOKEN_GAS_MARGIN);
    const needed = gasPrice * gasLimits.reduce((a, b) => a + b, 0n);
    const topUp = needed > depositGas ? needed - depositGas : 0n;
    const estimatedGas = used.reduce((a, b) => a + b, 0n);
    const estimated = gasPrice * estimatedGas;
    const charged = topUp === 0n ? 0n : (estimated > depositGas ? estimated - depositGas : 0n) + gasPrice * TRANSFER_GAS;
    const reimbursement = await nativeInTokenUnits(charged, deps);
    if (reimbursement === undefined) return undefined;
    const split = request.split(received, reimbursement);
    const sweepValue = needed - gasPrice * (estimatedGas + TOKEN_AMOUNT_CALLDATA_SLACK * BigInt(transferCount) + TRANSFER_GAS);
    const sweep = topUp > 0n && sweepValue > gasPrice * TRANSFER_GAS ? sweepValue : 0n;
    return { topUp, reimbursement, split, gasLimits, sweep };
  };

  let planned = await plan(2);
  if (planned === undefined) {
    return { status: "pending", reason: `no ${chain.label}/${token.asset} price to convert the gas cost` };
  }
  if (planned.split === undefined) return { status: "too_small", reason: `${token.asset} payout is too small after the fee and gas` };
  if (planned.split.platformFee + planned.reimbursement === 0n) {
    planned = (await plan(1))!;
    if (planned.split === undefined) return { status: "too_small", reason: `${token.asset} payout is too small after the fee and gas` };
  }
  const { topUp, reimbursement, split, gasLimits, sweep } = planned as typeof planned & { split: NonNullable<typeof planned.split> };
  const platformAmount = split.platformFee + reimbursement;

  let topUpTx: SignedTx | undefined;
  if (topUp > 0n) {
    const signed = await signTopUp(deps, gasWallet, depositAddress, topUp, gasPrice);
    if ("status" in signed) return signed;
    topUpTx = signed;
  }

  const txs = [
    await signTx(wallet, chain, { kind: destinationKind, recipient: destination, nonce, gasPrice, token, tokenAmount: split.merchantAmount, gasLimit: gasLimits[0]! }),
  ];
  if (platformAmount > 0n) {
    txs.push(
      await signTx(wallet, chain, { kind: "platform_fee", recipient: deps.platformAddress!, nonce: nonce + 1n, gasPrice, token, tokenAmount: platformAmount, gasLimit: gasLimits[1]! }),
    );
  }
  const sweepTx =
    sweep > 0n
      ? await signTx(wallet, chain, { kind: "gas_sweep", recipient: gasWallet.address, nonce: nonce + BigInt(txs.length), gasPrice, value: sweep })
      : undefined;

  const state: TokenState = {
    v: 1,
    mode: "token",
    phase: topUpTx === undefined ? "transfers" : "top_up",
    gasPrice: gasPrice.toString(),
    gasWallet: getAddress(gasWallet.address),
    ...(topUpTx !== undefined && { topUp: topUpTx }),
    txs,
    ...(sweepTx !== undefined && { sweep: sweepTx }),
  };
  const saved = await request.saveCheckpoint(tokenCheckpoint(state, split.platformFee, reimbursement));
  if (!saved) return { status: "pending", reason: "another run saved this payout first" };

  return await followTokenPayout(request, deps, state, split.platformFee, reimbursement);
}

function tokenCheckpoint(state: TokenState, platformFee: bigint, reimbursement: bigint) {
  return {
    state: JSON.stringify(state),
    plan: {
      transfers: [...(state.topUp ? [state.topUp] : []), ...state.txs, ...(state.sweep ? [state.sweep] : [])].map(asTransfer),
      platformFee,
      networkCost: reimbursement,
    },
  };
}

async function signTopUp(
  deps: EvmTokenPayoutDeps,
  gasWallet: Wallet,
  depositAddress: string,
  value: bigint,
  gasPrice: bigint,
): Promise<SignedTx | PayoutResult> {
  const { chain, rpc } = deps;
  const [balance, nonce] = await Promise.all([
    nativeBalance(rpc, gasWallet.address),
    nonceOf(rpc, gasWallet.address, "pending"),
  ]);
  if (balance === undefined || nonce === undefined) return { status: "pending", reason: `${chain.label} gas wallet lookup failed` };
  const spend = gasWalletSpend(value, gasPrice);
  if (balance < spend) {
    return {
      status: "pending",
      reason: `${chain.label} gas wallet is short of funds`,
      review: `The ${chain.label} gas wallet ${gasWallet.address} holds ${balance} and this token payout's gas top-up needs ${spend} (smallest units). Fund the gas wallet; the payout continues by itself. The tokens are still at deposit address ${depositAddress}.`,
    };
  }
  return await signTx(gasWallet, chain, { kind: "gas_top_up", recipient: depositAddress, nonce, gasPrice, value });
}

async function followTokenPayout(
  request: PayoutRequest,
  deps: EvmTokenPayoutDeps,
  state: TokenState,
  platformFee: bigint,
  reimbursement: bigint,
): Promise<PayoutResult> {
  const { chain, rpc, token } = deps;
  const { depositAddress } = request;
  let current = state;

  const advance = async (next: TokenState): Promise<boolean> => {
    const ok = await request.saveCheckpoint(tokenCheckpoint(next, platformFee, reimbursement));
    if (ok) current = next;
    return ok;
  };

  if (current.phase === "top_up") {
    const topUp = current.topUp;
    if (topUp === undefined) return unreadable(chain, depositAddress);
    const found = await evmSavedTxFate(rpc, chain, topUp, current.gasWallet);
    if (found.fate === "wait") return { status: "pending", reason: found.reason };
    if (found.fate === "can_land") {
      await broadcast(rpc, chain, topUp);
      return { status: "pending", reason: "gas top-up broadcast; waiting for its receipt" };
    }

    if (found.fate === "lost") {
      if (deps.gasWalletKey === undefined) {
        return {
          status: "pending",
          reason: `${chain.label} gas wallet is not configured`,
          review: `Gas top-up ${topUp.txid} can never land and the ${chain.label} gas wallet key is not configured to send another. The tokens are still at deposit address ${depositAddress}.`,
        };
      }
      const gasWallet = new Wallet(openSecret(chain.gasWalletPurpose, deps.gasWalletKey));
      if (getAddress(gasWallet.address) !== getAddress(current.gasWallet)) {
        return {
          status: "pending",
          reason: "the gas wallet changed",
          review: `Gas top-up ${topUp.txid} can never land, and the configured ${chain.label} gas wallet is not the one that signed it. The tokens are still at deposit address ${depositAddress}; review before retrying.`,
        };
      }
      const rebuilt = await signTopUp(deps, gasWallet, depositAddress, BigInt(topUp.amount), BigInt(current.gasPrice));
      if ("status" in rebuilt) return rebuilt;
      if (!(await advance({ ...current, topUp: rebuilt }))) return { status: "pending", reason: "another run saved this payout first" };
      await broadcast(rpc, chain, rebuilt);
      return { status: "pending", reason: "gas top-up rebuilt and broadcast" };
    }

    if (found.seen.status === "0x0") {
      return {
        status: "failed",
        message: `${chain.label} payout stopped: gas top-up ${topUp.txid} reverted. No tokens moved: they are still at deposit address ${depositAddress}. Check the deposit address for code, then pay out by hand.`,
        transfers: [],
      };
    }
    if (!(await advance({ ...current, phase: "transfers" }))) return { status: "pending", reason: "another run saved this payout first" };
  }

  const topUpMoved = current.topUp ? [asTransfer(current.topUp)] : [];
  const sweep = current.sweep === undefined ? undefined : { tx: current.sweep, gasPrice: BigInt(current.gasPrice) };
  return await followDepositTransfers(request, deps, current.txs, tokenProof(token, depositAddress), topUpMoved, sweep);
}
