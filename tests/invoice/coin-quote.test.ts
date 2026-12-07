import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { AppDeps } from "../../src/app.js";
import type { AssetId } from "../../src/assets/payout-address.js";
import { DepositUnavailableError, type NewDeposit } from "../../src/chains/adapter.js";
import { coinsAtLeastMinimum, quoteInvoice } from "../../src/invoice/coin-quote.js";
import type { FxRate } from "../../src/invoice/fx-rates.js";
import type { FiatCode } from "../../src/storage/currencies.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DEPOSIT = { address: "bc1qdeposit", key: { kind: "test" } } as unknown as NewDeposit;

let prices: Record<string, string | undefined>;
let fx: Partial<Record<FiatCode, FxRate>>;
let estimates: Record<string, bigint | "unsupported" | undefined>;
let estimateCalls: string[];
let depositsMade: AssetId[];

const deps: Pick<AppDeps, "getPrice" | "getUsdToFiat" | "estimateNetworkCost"> = {
  getPrice: async (coin) => {
    const price = prices[coin];
    if (price === "throws") throw new Error("price source down");
    return price;
  },
  getUsdToFiat: async (currency) => fx[currency],
  estimateNetworkCost: async (coin) => {
    estimateCalls.push(coin);
    return estimates[coin];
  },
};

function chain(asset: AssetId, newDeposit?: () => Promise<NewDeposit>) {
  return {
    asset,
    newDeposit:
      newDeposit ??
      (async () => {
        depositsMade.push(asset);
        return DEPOSIT;
      }),
  };
}

function quote(overrides: Partial<Parameters<typeof quoteInvoice>[0]> = {}) {
  return quoteInvoice({
    price: { unit: "usd", units: 2_500n },
    chain: chain("btc"),
    feePaidByPayer: false,
    feeRate: "0.05",
    deps,
    now: NOW,
    ...overrides,
  });
}

beforeEach(() => {
  prices = { btc: "50000", ltc: "100" };
  fx = { eur: { rate: "0.93", at: NOW - HOUR } };
  estimates = { btc: 2_440n, ltc: 3_013n };
  estimateCalls = [];
  depositsMade = [];
});

describe("quoteInvoice", () => {
  it("quotes the coin amount, the locked rate and a new deposit when the merchant pays the fees", async () => {
    const result = await quote();

    assert.deepEqual(result, {
      ok: true,
      quote: {
        coin: "btc",
        invoiceAmount: 50_000n,
        askedAmount: 50_000n,
        lockedRate: {
          locked_at: NOW,
          coin_price_usd: "50000",
          coin_price_usd_at: NOW,
          fiat_per_usd: "1",
          fiat_per_usd_at: null,
          price_asset_price_usd: null,
          price_asset_price_usd_at: null,
        },
        deposit: DEPOSIT,
      },
    });
    assert.deepEqual(estimateCalls, []);
    assert.deepEqual(depositsMade, ["btc"]);
  });

  it("adds the platform fee and the estimated network cost once when the payer pays", async () => {
    const result = await quote({ feePaidByPayer: true });

    assert.ok(result.ok);
    assert.equal(result.quote.invoiceAmount, 50_000n);
    assert.equal(result.quote.askedAmount, 55_200n);
    assert.deepEqual(estimateCalls, ["btc"]);
  });

  it("converts a fiat price at the FX rate, rounding up", async () => {
    const result = await quote({ price: { unit: "eur", units: 1_000n }, chain: chain("ltc") });

    assert.ok(result.ok);
    assert.equal(result.quote.invoiceAmount, 10_752_689n);
    assert.equal(result.quote.lockedRate.fiat_per_usd, "0.93");
    assert.equal(result.quote.lockedRate.fiat_per_usd_at, NOW - HOUR);
  });

  it("refuses with no_price when the coin has no USD price", async () => {
    prices = {};
    assert.deepEqual(await quote(), { ok: false, refusal: { kind: "no_price" } });
  });

  it("refuses with no_price when a crypto price asset has no USD price", async () => {
    prices = { ltc: "100" };
    const result = await quote({ price: { unit: "btc", units: 100_000n }, chain: chain("ltc") });
    assert.deepEqual(result, { ok: false, refusal: { kind: "no_price" } });
  });

  it("refuses with no_fx_rate when the fiat rate is missing", async () => {
    fx = {};
    assert.deepEqual(await quote({ price: { unit: "eur", units: 2_500n } }), { ok: false, refusal: { kind: "no_fx_rate" } });
  });

  it("refuses with no_fx_rate when the fiat rate is older than 72 hours", async () => {
    fx = { eur: { rate: "0.93", at: NOW - 73 * HOUR } };
    assert.deepEqual(await quote({ price: { unit: "eur", units: 2_500n } }), { ok: false, refusal: { kind: "no_fx_rate" } });
  });

  it("refuses with payer_pays_unsupported when the payer pays in a coin with no estimate", async () => {
    estimates = { btc: "unsupported" };
    const result = await quote({ feePaidByPayer: true });
    assert.deepEqual(result, { ok: false, refusal: { kind: "payer_pays_unsupported", coin: "btc" } });
  });

  it("refuses with no_network_fee_estimate while the estimate is unavailable", async () => {
    estimates = { btc: undefined };
    const result = await quote({ feePaidByPayer: true });
    assert.deepEqual(result, { ok: false, refusal: { kind: "no_network_fee_estimate", coin: "btc" } });
  });

  it("refuses with below_minimum, comparing what the payer is asked for", async () => {
    const result = await quote({ price: { unit: "usd", units: 100n }, feePaidByPayer: true });
    assert.deepEqual(result, { ok: false, refusal: { kind: "below_minimum", coin: "btc", asked: 4_674n, minimum: 10_000n } });
  });

  it("refuses with deposit_unavailable when the chain can't make a deposit now", async () => {
    prices = { xmr: "250" };
    const unavailable = chain("xmr", async () => {
      throw new DepositUnavailableError("xmr", "no wallet");
    });

    assert.deepEqual(await quote({ chain: unavailable }), { ok: false, refusal: { kind: "deposit_unavailable", coin: "xmr" } });
  });

  it("makes no deposit when it refuses", async () => {
    await quote({ price: { unit: "usd", units: 100n } });
    prices = {};
    await quote();
    assert.deepEqual(depositsMade, []);
  });

  it("lets other errors through", async () => {
    await assert.rejects(quote({ chain: chain("btc", async () => Promise.reject(new Error("node down"))) }), /node down/);
    prices = { btc: "throws" };
    await assert.rejects(quote(), /price source down/);
    prices = { btc: "50000" };
    await assert.rejects(quote({ feePaidByPayer: true, feeRate: "1.5" }), /merchant fee rate is invalid/);
  });
});

describe("coinsAtLeastMinimum", () => {
  function offered(coins: AssetId[], overrides: { units?: bigint; feePaidByPayer?: boolean } = {}) {
    return coinsAtLeastMinimum({
      coins,
      price: { unit: "usd", units: overrides.units ?? 2_500n },
      feePaidByPayer: overrides.feePaidByPayer ?? false,
      feeRate: "0.05",
      deps,
      now: NOW,
    });
  }

  it("keeps the coins whose amount reaches their minimum, without asking for a fee estimate", async () => {
    assert.deepEqual(await offered(["btc", "ltc"], { feePaidByPayer: true }), ["btc", "ltc"]);
    assert.deepEqual(estimateCalls, []);
  });

  it("leaves out a coin below its minimum", async () => {
    assert.deepEqual(await offered(["btc", "ltc"], { units: 600n }), ["btc"]);
  });

  it("keeps a coin the payer's fees lift over its minimum", async () => {
    estimates = { btc: 10_000n };
    assert.deepEqual(await offered(["btc"], { units: 100n, feePaidByPayer: true }), ["btc"]);
    estimates = { btc: 2_440n };
    assert.deepEqual(await offered(["btc"], { units: 100n, feePaidByPayer: true }), []);
  });

  it("keeps a coin with no price, no estimate, or a price lookup that throws: the choice checks again", async () => {
    prices = { btc: "throws" };
    estimates = { ltc: undefined };
    assert.deepEqual(await offered(["btc", "ltc", "xmr"], { units: 100n, feePaidByPayer: true }), ["btc", "ltc", "xmr"]);
  });

  it("keeps a payer-pays coin with no estimate at all, which the choice then refuses", async () => {
    estimates = { btc: "unsupported" };
    assert.deepEqual(await offered(["btc"], { units: 100n, feePaidByPayer: true }), ["btc"]);
  });
});
