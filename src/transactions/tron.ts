import { AbiCoder, Wallet } from "ethers";
import { z } from "zod";

import type { AssetId } from "../assets/payout-address.js";
import type {
  AfterPayoutRequest,
  AfterPayoutResult,
  ChainPayment,
  PayoutCheckpoint,
  PayoutRequest,
  PayoutResult,
  Transfer,
} from "../chains/adapter.js";
import { evmFormOfTronAddress, isValidTronAddress, tronAddressFromEvm } from "../chains/tron-address.js";
import type { TronApi, TronTokenIndex } from "../chains/tron-api.js";
import { bandwidthBytes, signTronTx, type RefBlock, type SignedTronTx, type TronCall } from "../chains/tron-tx.js";
import { decimalStrToBigInt } from "../invoice/money.function.js";
import { ceilDivide } from "../money/format.js";
import { openSecret, type SealedSecret } from "../security/secret-envelope.js";
import { infoSchema, nowBlock, tronSavedTxFate, type TxInfo } from "./tron-saved-tx.js";

export type TronToken = { asset: AssetId; contract: string; decimals: number };

export type TronPayoutDeps = {
  api: TronApi;
  token: TronToken;
  platformAddress: string | undefined;
  gasWalletKey: SealedSecret | undefined;
  trxPrice: () => Promise<string | undefined>;
  txLifetimeMs?: number;
  lostMarginMs?: number;
};

const TRX_DECIMALS = 6;
const PRICE_DECIMALS = 10;
const ENERGY_HEADROOM_PERCENT = 110n;
const DEFAULT_TX_LIFETIME_MS = 10 * 60_000;
const DEFAULT_LOST_MARGIN_MS = 60_000;
const MAX_LISTED_PAYMENTS = 100;
const SIZE_PROBE_KEY = "0x" + "11".repeat(32);

const TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const abi = AbiCoder.defaultAbiCoder();

type ChainFees = {
  energyFee: bigint;
  bytesFee: bigint;
  activationFee: bigint;
  freeNetLimit: bigint;
};

const parametersSchema = z.object({
  chainParameter: z.array(z.object({ key: z.string(), value: z.number().int().nonnegative().optional() })),
});

async function chainFees(api: TronApi): Promise<ChainFees | undefined> {
  const parsed = parametersSchema.safeParse(await api.post("/wallet/getchainparameters", {}));
  if (!parsed.success) return undefined;
  const params = new Map(parsed.data.chainParameter.map((p) => [p.key, BigInt(p.value ?? 0)]));
  const energyFee = params.get("getEnergyFee");
  const bytesFee = params.get("getTransactionFee");
  const createAccountFee = params.get("getCreateAccountFee");
  if (energyFee === undefined || energyFee === 0n || bytesFee === undefined || createAccountFee === undefined) return undefined;
  const activationFee = createAccountFee + (params.get("getCreateNewAccountFeeInSystemContract") ?? 0n);
  return { energyFee, bytesFee, activationFee, freeNetLimit: params.get("getFreeNetLimit") ?? 0n };
}

async function freeBandwidth(api: TronApi, address: string, active: boolean, fees: ChainFees): Promise<bigint | undefined> {
  if (!active) return fees.freeNetLimit;
  const parsed = z
    .object({ freeNetLimit: z.number().int().nonnegative().optional(), freeNetUsed: z.number().int().nonnegative().optional() })
    .safeParse(await api.post("/wallet/getaccountnet", { address, visible: true }));
  if (!parsed.success) return undefined;
  const left = BigInt(parsed.data.freeNetLimit ?? 0) - BigInt(parsed.data.freeNetUsed ?? 0);
  return left > 0n ? left : 0n;
}

function bandwidthBurn(sizes: bigint[], free: bigint, fees: ChainFees): bigint {
  let left = free;
  let burn = 0n;
  for (const size of sizes) {
    if (left >= size) left -= size;
    else burn += size * fees.bytesFee;
  }
  return burn;
}

type Account = { active: boolean; balance: bigint };

async function accountOf(api: TronApi, address: string): Promise<Account | undefined> {
  const reply = await api.post("/wallet/getaccount", { address, visible: true });
  const parsed = z.object({ address: z.string().optional(), balance: z.number().int().nonnegative().optional() }).safeParse(reply);
  if (!parsed.success) return undefined;
  return { active: parsed.data.address !== undefined, balance: BigInt(parsed.data.balance ?? 0) };
}

const constantSchema = z.object({
  result: z.object({ result: z.literal(true), message: z.string().optional() }),
  energy_used: z.number().int().nonnegative().optional(),
  constant_result: z.array(z.string()).optional(),
  transaction: z.object({ ret: z.array(z.object({ ret: z.string().optional() })).optional() }).optional(),
});

type ConstantCall = { reverted: true } | { reverted: false; energy: bigint; output: string };

async function constantCall(api: TronApi, owner: string, contract: string, selector: string, parameter: string): Promise<ConstantCall | undefined> {
  const parsed = constantSchema.safeParse(
    await api.post("/wallet/triggerconstantcontract", {
      owner_address: owner,
      contract_address: contract,
      function_selector: selector,
      parameter,
      visible: true,
    }),
  );
  if (!parsed.success) return undefined;
  if (parsed.data.result.message !== undefined || parsed.data.transaction?.ret?.some((r) => r.ret === "FAILED")) {
    return { reverted: true };
  }
  return { reverted: false, energy: BigInt(parsed.data.energy_used ?? 0), output: parsed.data.constant_result?.[0] ?? "" };
}

async function tokenBalance(api: TronApi, contract: string, owner: string): Promise<bigint | undefined> {
  const evmOwner = evmFormOfTronAddress(owner);
  if (evmOwner === undefined) return undefined;
  const call = await constantCall(api, owner, contract, "balanceOf(address)", abi.encode(["address"], [evmOwner]).slice(2));
  if (call === undefined || call.reverted || !/^[0-9a-f]{64}$/.test(call.output)) return undefined;
  return BigInt("0x" + call.output);
}

async function transferEnergy(api: TronApi, contract: string, from: string, to: string, amount: bigint): Promise<bigint | "reverted" | undefined> {
  const evmTo = evmFormOfTronAddress(to);
  if (evmTo === undefined) return undefined;
  const call = await constantCall(api, from, contract, "transfer(address,uint256)", abi.encode(["address", "uint256"], [evmTo, amount]).slice(2));
  if (call === undefined) return undefined;
  if (call.reverted) return "reverted";
  return call.energy > 0n ? call.energy : undefined;
}

async function txInfo(api: TronApi, txid: string): Promise<TxInfo | null | undefined> {
  const reply = await api.post("/wallet/gettransactioninfobyid", { value: txid });
  if (reply !== null && typeof reply === "object" && Object.keys(reply).length === 0) return null;
  const parsed = infoSchema.safeParse(reply);
  if (!parsed.success || parsed.data.id !== txid) return undefined;
  return parsed.data;
}

function deliveredByLogs(info: TxInfo, contract: string, to: string, from?: string): bigint {
  const hex20 = (address: string) => evmFormOfTronAddress(address)!.slice(2).toLowerCase();
  const contractHex = hex20(contract);
  const toTopic = "0".repeat(24) + hex20(to);
  const fromTopic = from === undefined ? undefined : "0".repeat(24) + hex20(from);
  let total = 0n;
  for (const log of info.log ?? []) {
    const topics = (log.topics ?? []).map((t) => t.toLowerCase());
    if (log.address.toLowerCase().replace(/^41/, "") !== contractHex && log.address.toLowerCase() !== contractHex) continue;
    if (topics.length !== 3 || topics[0] !== TRANSFER_TOPIC || topics[2] !== toTopic) continue;
    if (fromTopic !== undefined && topics[1] !== fromTopic) continue;
    if (fromTopic === undefined && topics[1] === toTopic) continue;
    if (!/^[0-9a-fA-F]{64}$/.test(log.data ?? "")) continue;
    total += BigInt("0x" + log.data);
  }
  return total;
}

async function broadcast(api: TronApi, signed: SignedTronTx): Promise<void> {
  const reply = z.object({ result: z.boolean().optional(), code: z.string().optional() }).safeParse(
    await api.post("/wallet/broadcasthex", { transaction: signed.hex }),
  );
  if (reply.success && reply.data.result === true) console.log("TRX transaction broadcast:", signed.txid);
  else if (reply.success) console.warn("TRX broadcast refused:", signed.txid, reply.data.code ?? "");
  // WHY: never fail on a refused broadcast (DUP_TRANSACTION_ERROR after it landed): the next look at the chain decides.
}

export async function getTronTokenPayments(
  deps: { api: TronApi; index: TronTokenIndex; token: TronToken },
  address: string,
): Promise<ChainPayment[] | undefined> {
  const { api, index, token } = deps;
  const listed = await index.transferTxids(address, token.contract);
  if (listed === undefined) return undefined;
  const txids = [...new Set(listed)];
  if (txids.length >= MAX_LISTED_PAYMENTS) return undefined;
  const head = await nowBlock(api);
  if (head === undefined) return undefined;

  const payments: ChainPayment[] = [];
  for (const txid of txids) {
    const info = await txInfo(api, txid);
    if (info === undefined || info === null) return undefined;
    if (info.receipt?.result !== "SUCCESS") continue;
    const amount = deliveredByLogs(info, token.contract, address);
    if (amount === 0n) continue;
    payments.push({
      txid,
      amount,
      confirmations: Number(head.number - BigInt(info.blockNumber) + 1n),
      seenAt: info.blockTimeStamp,
    });
  }

  // WHY: the index can miss transfers: a balance above the listed sum means the list is incomplete.
  const balance = await tokenBalance(api, token.contract, address);
  if (balance === undefined) return undefined;
  if (balance > payments.reduce((sum, p) => sum + p.amount, 0n)) return undefined;
  return payments;
}

async function trxInTokenUnits(sun: bigint, deps: Pick<TronPayoutDeps, "trxPrice" | "token">): Promise<bigint | undefined> {
  if (sun === 0n) return 0n;
  const text = await deps.trxPrice();
  const price = text === undefined ? undefined : decimalStrToBigInt(text, PRICE_DECIMALS);
  if (price === undefined || price <= 0n) return undefined;
  return ceilDivide(sun * price * 10n ** BigInt(deps.token.decimals), 10n ** BigInt(TRX_DECIMALS + PRICE_DECIMALS));
}

const feeLimitFor = (energy: bigint, fees: ChainFees) => ceilDivide(energy * fees.energyFee * ENERGY_HEADROOM_PERCENT, 100n);

function transferBurn(call: Extract<TronCall, { kind: "trc20_transfer" }>, fees: ChainFees, ref: RefBlock, lifetime: number): bigint {
  return call.feeLimit + transferSize(call, ref, lifetime) * fees.bytesFee;
}

function transferSize(call: TronCall, ref: RefBlock, lifetime: number): bigint {
  return bandwidthBytes(signTronTx(call, SIZE_PROBE_KEY, { ref, expiration: ref.timestamp + lifetime, now: ref.timestamp }));
}

function topUpFee(depositActive: boolean, fees: ChainFees, transfer: { from: string; to: string; amount: bigint }, ref: RefBlock, lifetime: number): bigint {
  if (!depositActive) return fees.activationFee;
  const probe = signTronTx({ kind: "trx", ...transfer }, SIZE_PROBE_KEY, { ref, expiration: ref.timestamp + lifetime, now: ref.timestamp });
  return bandwidthBytes(probe) * fees.bytesFee;
}

export async function estimateTronTokenNetworkCost(deps: Omit<TronPayoutDeps, "gasWalletKey">): Promise<bigint | undefined> {
  const { api, token, platformAddress } = deps;
  if (platformAddress === undefined || !isValidTronAddress(platformAddress)) return undefined;
  const lifetime = deps.txLifetimeMs ?? DEFAULT_TX_LIFETIME_MS;
  const [fees, head] = await Promise.all([chainFees(api), nowBlock(api)]);
  if (fees === undefined || head === undefined) return undefined;
  const energy = await transferEnergy(api, token.contract, platformAddress, platformAddress, 0n);
  if (energy === undefined || energy === "reverted") return undefined;
  const call = { kind: "trc20_transfer", from: platformAddress, contract: token.contract, to: platformAddress, amount: 1n, feeLimit: feeLimitFor(energy, fees) } as const;
  const size = transferSize(call, head, lifetime);
  const charged = 2n * energy * fees.energyFee + bandwidthBurn([size, size], fees.freeNetLimit, fees) + fees.activationFee;
  return await trxInTokenUnits(charged, deps);
}

const u64 = z.string().regex(/^(?:0|[1-9][0-9]*)$/);
const signedSchema = z.object({
  txid: z.string().regex(/^[0-9a-f]{64}$/),
  hex: z.string().regex(/^[0-9a-f]+$/),
  expiration: z.number().int().positive(),
});
const stateSchema = z.object({
  v: z.literal(1),
  mode: z.literal("trc20"),
  phase: z.enum(["top_up", "transfers"]),
  plannedGasSpend: u64,
  charged: u64.optional(),
  topUp: z
    .object({
      gasWallet: z.string(),
      amount: u64,
      signed: signedSchema,
      spent: u64.optional(),
    })
    .optional(),
  transfers: z
    .array(
      z.object({
        kind: z.enum(["merchant_payout", "refund_route", "swap_deposit", "platform_fee"]),
        to: z.string(),
        amount: u64,
        feeLimit: u64,
        signed: signedSchema.optional(),
      }),
    )
    .min(1),
  sweep: z
    .union([z.literal("none"), z.object({ to: z.string(), amount: u64, signed: signedSchema })])
    .optional(),
});
type TronState = z.infer<typeof stateSchema>;
type PlannedTransfer = TronState["transfers"][number];

function readState(raw: string): TronState | undefined {
  try {
    const parsed = stateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function checkpointOf(state: TronState, depositAddress: string, platformFee: bigint, reimbursement: bigint): PayoutCheckpoint {
  const transfers: Transfer[] = [];
  if (state.topUp) {
    transfers.push({
      kind: "gas_top_up",
      to: depositAddress,
      amount: BigInt(state.topUp.spent ?? state.plannedGasSpend),
      txid: state.topUp.signed.txid,
    });
  }
  for (const t of state.transfers) {
    transfers.push({ kind: t.kind, to: t.to, amount: BigInt(t.amount), txid: t.signed?.txid ?? "" });
  }
  return { state: JSON.stringify(state), plan: { transfers, platformFee, networkCost: reimbursement } };
}

type Context = {
  request: PayoutRequest;
  deps: TronPayoutDeps;
  lifetime: number;
  platformFee: bigint;
  reimbursement: bigint;
};

const pending = (reason: string, review?: string): PayoutResult => ({ status: "pending", reason, ...(review !== undefined && { review }) });
const stillAt = (request: PayoutRequest) => `The USDT is still at deposit address ${request.depositAddress}.`;

function stopped(request: Pick<PayoutRequest, "depositAddress">, reason: string, transfers: Transfer[] = []): PayoutResult {
  return {
    status: "failed",
    message: `Tron payout stopped: ${reason}. ${transfers.length === 0 ? "Nothing was sent: all funds are still" : "The tokens are still"} at deposit address ${request.depositAddress}. Fix the cause, then set the invoice back to "confirmed" to retry, or move the funds by hand with the deposit key.`,
    transfers,
  };
}

function openKey(purpose: "tron-deposit-key" | "tron-gas-wallet-key", sealed: SealedSecret): { key: string; address: string } | undefined {
  try {
    const wallet = new Wallet(openSecret(purpose, sealed));
    return { key: wallet.privateKey, address: tronAddressFromEvm(wallet.address) };
  } catch {
    return undefined;
  }
}

function depositKeyOf(request: Pick<PayoutRequest, "depositAddress" | "depositKey">): string | PayoutResult {
  if (request.depositKey.kind !== "sealed_key") return stopped(request, "the deposit private key is missing");
  const opened = openKey("tron-deposit-key", request.depositKey.sealed);
  if (opened === undefined) return stopped(request, "the stored deposit key can't be opened");
  if (opened.address !== request.depositAddress) {
    return stopped(request, `the stored key opens ${opened.address}, not the deposit address. Do not retry; investigate the key storage`);
  }
  return opened.key;
}

function gasWalletOf(deps: TronPayoutDeps, request: PayoutRequest): { key: string; address: string } | PayoutResult {
  if (deps.gasWalletKey === undefined) {
    return pending(
      "TRX gas wallet is not configured",
      `The TRX gas wallet key is not configured, so this USDT payout can't pay its network fees and waits. Nothing was sent. ${stillAt(request)} Set TRX_GAS_WALLET_KEY in the server config.`,
    );
  }
  const opened = openKey("tron-gas-wallet-key", deps.gasWalletKey);
  if (opened === undefined) {
    return pending(
      "TRX gas wallet key can't be opened",
      `The TRX gas wallet key can't be opened with the current data key, so this USDT payout waits. Nothing was sent. ${stillAt(request)}`,
    );
  }
  return opened;
}

export async function payOutTronToken(request: PayoutRequest, deps: TronPayoutDeps): Promise<PayoutResult> {
  const lifetime = deps.txLifetimeMs ?? DEFAULT_TX_LIFETIME_MS;
  if (request.checkpoint !== undefined) {
    const state = readState(request.checkpoint.state);
    if (state === undefined) {
      return pending(
        "unreadable saved Tron payout",
        `The saved Tron payout is unreadable. Funds may still be at deposit address ${request.depositAddress}; check a block explorer before sending anything.`,
      );
    }
    const { platformFee, networkCost } = request.checkpoint.plan;
    return await follow({ request, deps, lifetime, platformFee, reimbursement: networkCost }, state);
  }
  return await planPayout(request, deps, lifetime);
}

async function planPayout(request: PayoutRequest, deps: TronPayoutDeps, lifetime: number): Promise<PayoutResult> {
  const { api, token } = deps;
  const { depositAddress, destination } = request;

  if (deps.platformAddress === undefined || !isValidTronAddress(deps.platformAddress)) {
    return pending(
      "platform TRX address is not configured",
      `The platform Tron address is not configured, so this payout waits. Nothing was sent. ${stillAt(request)} Set PLATFORM_TRX_ADDRESS in the server config.`,
    );
  }
  const platform = deps.platformAddress;
  if (request.receiveAsset !== token.asset) return stopped(request, `a ${token.asset} deposit can't be paid out as ${request.receiveAsset}`);
  if (!isValidTronAddress(destination)) return stopped(request, `destination "${destination}" is not a valid Tron address`);
  if (destination === depositAddress) return stopped(request, "the destination is the deposit address itself");
  if (destination === token.contract) {
    return stopped(request, `the destination is the ${token.asset} token contract, where tokens are lost. Ask the merchant for their wallet address`);
  }
  const depositKey = depositKeyOf(request);
  if (typeof depositKey !== "string") return depositKey;
  const gas = gasWalletOf(deps, request);
  if ("status" in gas) return gas;

  const received = await tokenBalance(api, token.contract, depositAddress);
  if (received === undefined) return pending("deposit token balance unavailable");
  if (received === 0n || received < request.minimumAmount) return pending("the deposit holds less than the payout minimum");

  const [deposit, fees, head] = await Promise.all([accountOf(api, depositAddress), chainFees(api), nowBlock(api)]);
  if (deposit === undefined || fees === undefined || head === undefined) return pending("Tron node lookups failed");
  const free = await freeBandwidth(api, depositAddress, deposit.active, fees);
  if (free === undefined) return pending("Tron bandwidth lookup failed");

  const energies: bigint[] = [];
  for (const to of [destination, platform]) {
    const energy = await transferEnergy(api, token.contract, depositAddress, to, received);
    if (energy === undefined) return pending("Tron energy estimate unavailable");
    if (energy === "reverted") {
      return pending(
        "the token contract refuses a transfer from the deposit",
        `A simulated ${token.asset} transfer from deposit address ${depositAddress} to ${to} is refused by the token contract (a frozen or blacklisted address?). Nothing was sent. ${stillAt(request)} Check the address on a block explorer.`,
      );
    }
    energies.push(energy);
  }

  const callTo = (to: string, energy: bigint) =>
    ({ kind: "trc20_transfer", from: depositAddress, contract: token.contract, to, amount: received, feeLimit: feeLimitFor(energy, fees) }) as const;
  const calls = [callTo(destination, energies[0]!), callTo(platform, energies[1]!)];

  const plan = async (transferCount: 1 | 2) => {
    const used = calls.slice(0, transferCount);
    const needed = used.reduce((sum, call) => sum + transferBurn(call, fees, head, lifetime), 0n);
    const topUp = needed > deposit.balance ? needed - deposit.balance : 0n;
    const ownFee = topUp === 0n ? 0n : topUpFee(deposit.active, fees, { from: gas.address, to: depositAddress, amount: topUp }, head, lifetime);
    const gasSpend = topUp + ownFee;
    const estimatedBurn =
      energies.slice(0, transferCount).reduce((sum, energy) => sum + energy * fees.energyFee, 0n) +
      bandwidthBurn(used.map((call) => transferSize(call, head, lifetime)), free, fees);
    const charged = topUp === 0n ? 0n : (estimatedBurn > deposit.balance ? estimatedBurn - deposit.balance : 0n) + ownFee;
    const reimbursement = await trxInTokenUnits(charged, deps);
    if (reimbursement === undefined) return undefined;
    return { topUp, gasSpend, charged, reimbursement, split: request.split(received, reimbursement) };
  };
  const tooSmall: PayoutResult = { status: "too_small", reason: `${token.asset} payout is too small after the fee and the TRX network cost` };
  let planned = await plan(2);
  if (planned === undefined) return pending(`no TRX/${token.asset} price to convert the network cost`);
  if (planned.split === undefined) return tooSmall;
  if (planned.split.platformFee + planned.reimbursement === 0n) {
    planned = await plan(1);
    if (planned === undefined) return pending(`no TRX/${token.asset} price to convert the network cost`);
    if (planned.split === undefined) return tooSmall;
  }
  const { topUp, gasSpend, charged, reimbursement } = planned;
  const split = planned.split!;
  const platformAmount = split.platformFee + reimbursement;

  const transfers: PlannedTransfer[] = [
    { kind: request.destinationKind, to: destination, amount: split.merchantAmount.toString(), feeLimit: calls[0]!.feeLimit.toString() },
  ];
  if (platformAmount > 0n) {
    transfers.push({ kind: "platform_fee", to: platform, amount: platformAmount.toString(), feeLimit: calls[1]!.feeLimit.toString() });
  }
  const ctx: Context = { request, deps, lifetime, platformFee: split.platformFee, reimbursement };
  const base: TronState = { v: 1, mode: "trc20", phase: "transfers", plannedGasSpend: gasSpend.toString(), charged: charged.toString(), transfers };

  if (topUp === 0n) return await sendTransfers(ctx, base, depositKey);

  const signed = await signTopUp(ctx, gas, topUp, gasSpend);
  if ("status" in signed) return signed;
  const state: TronState = { ...base, phase: "top_up", topUp: { gasWallet: gas.address, amount: topUp.toString(), signed } };
  if (!(await request.saveCheckpoint(checkpointOf(state, depositAddress, ctx.platformFee, reimbursement)))) {
    return pending("another run saved this payout first");
  }
  await broadcast(api, signed);
  return pending("gas top-up sent; waiting for it to land");
}

async function signTopUp(ctx: Context, gas: { key: string; address: string }, amount: bigint, spend: bigint): Promise<SignedTronTx | PayoutResult> {
  const { api } = ctx.deps;
  const [account, head] = await Promise.all([accountOf(api, gas.address), nowBlock(api)]);
  if (account === undefined || head === undefined) return pending("TRX gas wallet lookup failed");
  if (account.balance < spend) {
    return pending(
      "TRX gas wallet is short of funds",
      `The TRX gas wallet ${gas.address} holds ${account.balance} sun and this USDT payout's top-up needs ${spend}. Fund the gas wallet; the payout continues by itself. ${stillAt(ctx.request)}`,
    );
  }
  return signTronTx({ kind: "trx", from: gas.address, to: ctx.request.depositAddress, amount }, gas.key, {
    ref: head,
    expiration: head.timestamp + ctx.lifetime,
    now: Date.now(),
  });
}

async function sendTransfers(ctx: Context, state: TronState, depositKey: string): Promise<PayoutResult> {
  const { api, token } = ctx.deps;
  const { request } = ctx;
  const [head, balance] = await Promise.all([nowBlock(api), tokenBalance(api, token.contract, request.depositAddress)]);
  if (head === undefined || balance === undefined) return pending("Tron node lookups failed");
  const total = state.transfers.reduce((sum, t) => sum + BigInt(t.amount), 0n);
  if (balance < total) {
    return pending(
      "the deposit holds less than this payout planned",
      `Deposit address ${request.depositAddress} holds ${balance} ${token.asset} units, but this payout planned to send ${total}. Nothing was sent now; check the address on a block explorer before retrying.`,
    );
  }
  const next: TronState = {
    ...state,
    phase: "transfers",
    transfers: state.transfers.map((t) => ({ ...t, signed: signTransfer(ctx, t, depositKey, head) })),
  };
  if (!(await request.saveCheckpoint(checkpointOf(next, request.depositAddress, ctx.platformFee, ctx.reimbursement)))) {
    return pending("another run saved this payout first");
  }
  for (const t of next.transfers) await broadcast(api, t.signed!);
  return pending("USDT transfers sent; waiting for them to land");
}

function signTransfer(ctx: Context, t: PlannedTransfer, depositKey: string, head: RefBlock): SignedTronTx {
  return signTronTx(
    {
      kind: "trc20_transfer",
      from: ctx.request.depositAddress,
      contract: ctx.deps.token.contract,
      to: t.to,
      amount: BigInt(t.amount),
      feeLimit: BigInt(t.feeLimit),
    },
    depositKey,
    { ref: head, expiration: head.timestamp + ctx.lifetime, now: Date.now() },
  );
}

async function follow(ctx: Context, state: TronState): Promise<PayoutResult> {
  if (state.phase === "top_up") return await followTopUp(ctx, state);
  return await followTransfers(ctx, state);
}

async function followTopUp(ctx: Context, state: TronState): Promise<PayoutResult> {
  const { api } = ctx.deps;
  const { request } = ctx;
  const topUp = state.topUp;
  if (topUp === undefined) {
    return pending("saved Tron top-up is missing", `The saved Tron payout is in its top-up phase without a top-up (a bug). ${stillAt(request)}`);
  }
  const found = await tronSavedTxFate(api, topUp.signed, ctx.deps.lostMarginMs ?? DEFAULT_LOST_MARGIN_MS);
  if (found.fate === "wait") return pending(found.reason);
  if (found.fate === "can_land") {
    await broadcast(api, topUp.signed);
    return pending("gas top-up sent; waiting for it to be solidified");
  }

  if (found.fate === "lost") {
    const gas = gasWalletOf(ctx.deps, request);
    if ("status" in gas) return gas;
    if (gas.address !== topUp.gasWallet) {
      return pending(
        "the gas wallet changed",
        `Gas top-up ${topUp.signed.txid} expired, and the configured TRX gas wallet is not the one that signed it. ${stillAt(request)} Review before retrying.`,
      );
    }
    const rebuilt = await signTopUp(ctx, gas, BigInt(topUp.amount), BigInt(state.plannedGasSpend));
    if ("status" in rebuilt) return rebuilt;
    const next: TronState = { ...state, topUp: { ...topUp, signed: rebuilt } };
    if (!(await request.saveCheckpoint(checkpointOf(next, request.depositAddress, ctx.platformFee, ctx.reimbursement)))) {
      return pending("another run saved this payout first");
    }
    await broadcast(api, rebuilt);
    return pending("expired gas top-up rebuilt and sent");
  }

  const depositKey = depositKeyOf(request);
  if (typeof depositKey !== "string") return depositKey;
  const spent = BigInt(topUp.amount) + BigInt(found.seen.fee ?? 0);
  return await sendTransfers(ctx, { ...state, topUp: { ...topUp, spent: spent.toString() } }, depositKey);
}

async function followTransfers(ctx: Context, state: TronState): Promise<PayoutResult> {
  const { api, token } = ctx.deps;
  const { request } = ctx;
  const moved: Transfer[] = state.topUp
    ? [{ kind: "gas_top_up", to: request.depositAddress, amount: BigInt(state.topUp.spent ?? state.plannedGasSpend), txid: state.topUp.signed.txid }]
    : [];
  const notes: string[] = [];
  const missing: PlannedTransfer[] = [];
  const expired: PlannedTransfer[] = [];
  let waiting: string | undefined;

  for (const t of state.transfers) {
    if (t.signed === undefined) {
      return pending("saved Tron transfer is not signed", `The saved Tron payout is in its transfer phase without a signed transfer (a bug). ${stillAt(request)}`);
    }
    const found = await tronSavedTxFate(api, t.signed, ctx.deps.lostMarginMs ?? DEFAULT_LOST_MARGIN_MS);
    if (found.fate === "wait") {
      waiting ??= found.reason;
      continue;
    }
    if (found.fate !== "landed") {
      missing.push(t);
      if (found.fate === "lost") expired.push(t);
      continue;
    }
    const info = found.seen;
    if (info.receipt?.result !== "SUCCESS") {
      const outcome = info.receipt?.result ?? "no result";
      if (t.kind === "platform_fee") {
        notes.push(`Platform transfer ${t.signed.txid} failed on chain (${outcome}): its TRX fee was burned, but no ${token.asset} moved. The platform's ${t.amount} is still at deposit address ${request.depositAddress}; send it by hand.`);
        continue;
      }
      return {
        status: "failed",
        message: `Tron payout stopped: transfer ${t.signed.txid} to ${t.to} failed on chain (${outcome}): its TRX fee was burned, but no ${token.asset} moved. The tokens are still at deposit address ${request.depositAddress}. Find out why, then pay out by hand with the deposit key.`,
        transfers: moved,
      };
    }
    const delivered = deliveredByLogs(info, token.contract, t.to, request.depositAddress);
    moved.push({ kind: t.kind, to: t.to, amount: delivered, txid: t.signed.txid });
  }

  if (missing.length > 0) {
    if (expired.length === 0) {
      for (const t of missing) await broadcast(api, t.signed!);
      return pending("USDT transfers sent; waiting for them to be solidified");
    }
    const depositKey = depositKeyOf(request);
    if (typeof depositKey !== "string") return depositKey;
    const head = await nowBlock(api);
    if (head === undefined) return pending("Tron block unavailable");
    const next: TronState = {
      ...state,
      transfers: state.transfers.map((t) => (expired.includes(t) ? { ...t, signed: signTransfer(ctx, t, depositKey, head) } : t)),
    };
    if (!(await request.saveCheckpoint(checkpointOf(next, request.depositAddress, ctx.platformFee, ctx.reimbursement)))) {
      return pending("another run saved this payout first");
    }
    for (const t of next.transfers) if (missing.some((m) => m.kind === t.kind)) await broadcast(api, t.signed!);
    return pending("expired USDT transfers rebuilt and sent");
  }
  if (waiting !== undefined) return pending(waiting);

  for (const transfer of moved) {
    const planned = state.transfers.find((t) => t.signed?.txid === transfer.txid);
    if (planned === undefined || BigInt(planned.amount) === transfer.amount) continue;
    if (transfer.kind === "platform_fee") {
      notes.push(`Platform transfer ${transfer.txid} delivered ${transfer.amount}, not the planned ${planned.amount}.`);
      continue;
    }
    return {
      status: "failed",
      message: `Tron payout: transfer ${transfer.txid} to ${transfer.to} landed but delivered ${transfer.amount}, not the planned ${planned.amount}. Anything not delivered is still at deposit address ${request.depositAddress}. Check the token's transfer rules, then settle the difference by hand.`,
      transfers: moved,
    };
  }
  return { status: "paid", transfers: moved, ...(notes.length > 0 && { note: notes.join(" ") }) };
}

const SWEEP_LIFETIME_MS = 2 * 60_000;

// WHY: sweep only after a payout that topped up: other TRX at the deposit is not the platform's.
export async function sweepTronDeposit(request: AfterPayoutRequest, deps: TronPayoutDeps): Promise<AfterPayoutResult> {
  const { api } = deps;
  const done = (transfers: Transfer[] = []): AfterPayoutResult => ({ status: "done", transfers });
  const waiting = (reason: string): AfterPayoutResult => ({ status: "pending", reason });
  const state = readState(request.state);
  if (state === undefined || state.phase !== "transfers" || state.topUp === undefined || state.sweep === "none") return done();

  if (state.sweep !== undefined) {
    const sweep = state.sweep;
    const found = await tronSavedTxFate(api, sweep.signed, deps.lostMarginMs ?? DEFAULT_LOST_MARGIN_MS);
    if (found.fate === "wait") return waiting(found.reason);
    if (found.fate === "lost") return done();
    if (found.fate === "can_land") {
      await broadcast(api, sweep.signed);
      return waiting("gas sweep sent; waiting for it to be solidified");
    }
    return done([{ kind: "gas_sweep", to: sweep.to, amount: BigInt(sweep.amount), txid: sweep.signed.txid }]);
  }

  const to = state.topUp.gasWallet;
  const [account, fees, head] = await Promise.all([accountOf(api, request.depositAddress), chainFees(api), nowBlock(api)]);
  if (account === undefined || fees === undefined || head === undefined) return waiting("Tron node lookups failed");
  const free = await freeBandwidth(api, request.depositAddress, account.active, fees);
  if (free === undefined) return waiting("Tron bandwidth lookup failed");
  const lifetime = Math.min(deps.txLifetimeMs ?? DEFAULT_TX_LIFETIME_MS, SWEEP_LIFETIME_MS);
  const size = transferSize({ kind: "trx", from: request.depositAddress, to, amount: account.balance }, head, lifetime);
  const amount = account.balance - bandwidthBurn([size], free, fees);
  const save = async (next: TronState) => await request.saveState(JSON.stringify(next));

  if (amount <= size * fees.bytesFee) {
    if (!(await save({ ...state, sweep: "none" }))) return waiting("another run saved this sweep first");
    return done();
  }
  const depositKey = depositKeyOf(request);
  if (typeof depositKey !== "string") return done();
  const signed = signTronTx({ kind: "trx", from: request.depositAddress, to, amount }, depositKey, {
    ref: head,
    expiration: head.timestamp + lifetime,
    now: Date.now(),
  });
  if (!(await save({ ...state, sweep: { to, amount: amount.toString(), signed } }))) return waiting("another run saved this sweep first");
  await broadcast(api, signed);
  return waiting("gas sweep sent; waiting for it to be solidified");
}
