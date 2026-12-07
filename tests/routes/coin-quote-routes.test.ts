import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import litecore from "bitcore-lib-ltc";
import type { Db } from "mongodb";

import type { FxRate } from "../../src/invoice/fx-rates.js";
import { computeBlindIndex } from "../../src/security/blind-index.js";
import type { FiatCode } from "../../src/storage/currencies.js";
import { postJson, startTestApp } from "../helpers/http-app.js";

const BTC_ADDRESS = "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
const LTC_ADDRESS = new litecore.PrivateKey().toAddress().toString();
const XMR_ADDRESS = "44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A";
const HOUR = 60 * 60 * 1000;
const FRESH_FX = Date.now() - HOUR;
const STALE_FX = Date.now() - 73 * HOUR;

type Estimate = bigint | "unsupported" | undefined;
type Market = {
  prices: Record<string, string | undefined>;
  fx: Partial<Record<FiatCode, FxRate>>;
  estimates: Record<string, Estimate>;
};
type Row = {
  name: string;
  body: { amount: string; currency?: string; fee_paid_by_payer?: boolean };
  coin: "btc" | "ltc" | "xmr";
  market: Partial<Market>;
  expect:
    | { amount: string; askedAmount: string; coinPriceUsd: string | null; fiatPerUsd: string | null; priceAssetPriceUsd: string | null }
    | { refusal: "price" | "minimum" | "payer_pays_unsupported" | "network_fee" | "deposit"; asked?: bigint; minimum?: bigint };
};

const NORMAL: Market = {
  prices: { btc: "50000", ltc: "100", xmr: "250" },
  fx: { eur: { rate: "0.93", at: FRESH_FX } },
  estimates: { btc: 2_440n, ltc: 3_013n, xmr: "unsupported" },
};

const ROWS: Row[] = [
  {
    name: "USD in BTC, merchant pays",
    body: { amount: "25" },
    coin: "btc",
    market: {},
    expect: { amount: "50000", askedAmount: "50000", coinPriceUsd: "50000", fiatPerUsd: "1", priceAssetPriceUsd: null },
  },
  {
    name: "USD in BTC, payer pays the fee and the network cost once",
    body: { amount: "25", fee_paid_by_payer: true },
    coin: "btc",
    market: {},
    expect: { amount: "50000", askedAmount: "55200", coinPriceUsd: "50000", fiatPerUsd: "1", priceAssetPriceUsd: null },
  },
  {
    name: "EUR in LTC, rounded up",
    body: { amount: "10", currency: "EUR" },
    coin: "ltc",
    market: {},
    expect: { amount: "10752689", askedAmount: "10752689", coinPriceUsd: "100", fiatPerUsd: "0.93", priceAssetPriceUsd: null },
  },
  {
    name: "EUR in LTC, payer pays",
    body: { amount: "10", currency: "EUR", fee_paid_by_payer: true },
    coin: "ltc",
    market: {},
    expect: { amount: "10752689", askedAmount: "11321792", coinPriceUsd: "100", fiatPerUsd: "0.93", priceAssetPriceUsd: null },
  },
  {
    name: "BTC price paid in LTC",
    body: { amount: "0.001", currency: "btc" },
    coin: "ltc",
    market: {},
    expect: { amount: "50000000", askedAmount: "50000000", coinPriceUsd: "100", fiatPerUsd: null, priceAssetPriceUsd: "50000" },
  },
  {
    name: "below the coin's minimum",
    body: { amount: "1" },
    coin: "btc",
    market: {},
    expect: { refusal: "minimum", asked: 2_000n, minimum: 10_000n },
  },
  {
    name: "below the minimum even with the payer's fees on top",
    body: { amount: "1", fee_paid_by_payer: true },
    coin: "btc",
    market: {},
    expect: { refusal: "minimum", asked: 4_674n, minimum: 10_000n },
  },
  {
    name: "no coin price",
    body: { amount: "25" },
    coin: "btc",
    market: { prices: {} },
    expect: { refusal: "price" },
  },
  {
    name: "no FX rate",
    body: { amount: "25", currency: "EUR" },
    coin: "btc",
    market: { fx: {} },
    expect: { refusal: "price" },
  },
  {
    name: "an FX rate older than 72 hours",
    body: { amount: "25", currency: "EUR" },
    coin: "btc",
    market: { fx: { eur: { rate: "0.93", at: STALE_FX } } },
    expect: { refusal: "price" },
  },
  {
    name: "no USD price for the price asset",
    body: { amount: "0.001", currency: "btc" },
    coin: "ltc",
    market: { prices: { ltc: "100" } },
    expect: { refusal: "price" },
  },
  {
    name: "payer pays in a coin with no network-cost estimate",
    body: { amount: "25", fee_paid_by_payer: true },
    coin: "btc",
    market: { estimates: { btc: "unsupported" } },
    expect: { refusal: "payer_pays_unsupported" },
  },
  {
    name: "payer pays while the estimate is unavailable",
    body: { amount: "25", fee_paid_by_payer: true },
    coin: "btc",
    market: { estimates: { btc: undefined } },
    expect: { refusal: "network_fee" },
  },
  {
    name: "no deposit can be made (XMR without a platform wallet)",
    body: { amount: "25" },
    coin: "xmr",
    market: {},
    expect: { refusal: "deposit" },
  },
];

let market: Market = NORMAL;
let baseUrl: string;
let db: Db;
let stop: () => Promise<void>;
const userIds: string[] = [];

before(async () => {
  ({ baseUrl, db, stop } = await startTestApp({
    getPrice: async (coin) => market.prices[coin],
    getUsdToFiat: async (currency) => market.fx[currency],
    estimateNetworkCost: async (coin) => market.estimates[coin],
  }));
});

after(async () => {
  await db.collection("invoices").deleteMany({ user_id: { $in: userIds } });
  await db.collection("users").deleteMany({ user_id: { $in: userIds } });
  await stop();
});

async function merchant() {
  const userId = randomUUID();
  const apiKey = randomUUID();
  userIds.push(userId);
  await db.collection("users").insertOne({
    user_id: userId,
    api_key_hash: computeBlindIndex("api-key", apiKey),
    merchant_fee: "0.05",
    payout_addresses: { btc: BTC_ADDRESS, ltc: LTC_ADDRESS, xmr: XMR_ADDRESS },
  });
  return { userId, apiKey };
}

function marketFor(row: Row): Market {
  return { ...NORMAL, ...row.market };
}

function quoteOf(invoice: Record<string, unknown> | null) {
  const rate = invoice?.locked_rate as Record<string, unknown> | null | undefined;
  return {
    amount: invoice?.amount,
    askedAmount: invoice?.asked_amount,
    coinPriceUsd: rate?.coin_price_usd ?? null,
    fiatPerUsd: rate?.fiat_per_usd ?? null,
    priceAssetPriceUsd: rate?.price_asset_price_usd ?? null,
  };
}

function expectedError(route: "create" | "choose", row: Row) {
  const expect = row.expect;
  assert.ok("refusal" in expect);
  switch (expect.refusal) {
    case "price":
      return { status: 503, error: { code: "PRICE_UNAVAILABLE", message: "no valid price" } };
    case "payer_pays_unsupported":
      return { status: 409, error: { code: "PAYER_PAYS_NOT_SUPPORTED", message: `payer-pays invoices can't be paid in ${row.coin} yet` } };
    case "network_fee":
      return { status: 503, error: { code: "NETWORK_FEE_UNAVAILABLE", message: "no network fee estimate" } };
    case "deposit":
      return {
        status: 503,
        error: { code: "DEPOSIT_UNAVAILABLE", message: `${row.coin} deposits can't be made right now; try again later or pick another coin` },
      };
    case "minimum":
      return route === "create"
        ? {
            status: 400,
            error: {
              code: "AMOUNT_BELOW_MINIMUM",
              message: `the payer would be asked for ${expect.asked} smallest ${row.coin} units, below the minimum of ${expect.minimum}`,
            },
          }
        : {
            status: 409,
            error: {
              code: "COIN_BELOW_MINIMUM",
              message: `at today's price this invoice is below the ${row.coin} minimum of ${expect.minimum} smallest units; choose another coin`,
            },
          };
  }
}

async function throughCreate(row: Row) {
  const m = await merchant();
  market = marketFor(row);
  const response = await postJson(`${baseUrl}/invoices`, { ...row.body, crypto: row.coin, to_crypto: row.coin }, { merchant_key: m.apiKey });
  market = NORMAL;
  if (response.status !== 201) {
    assert.equal(await db.collection("invoices").countDocuments({ user_id: m.userId }), 0);
    return { status: response.status, error: response.body.error };
  }
  return { status: response.status, quote: quoteOf(await db.collection("invoices").findOne({ invoice_id: response.body.data.invoiceId })) };
}

async function throughChoice(row: Row) {
  const m = await merchant();
  market = { ...NORMAL, prices: {} };
  const created = await postJson(`${baseUrl}/invoices`, { ...row.body, mode: "merchant_list", coins: [row.coin] }, { merchant_key: m.apiKey });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body.data.offeredCoins, [row.coin]);
  const invoiceId = created.body.data.invoiceId;

  market = marketFor(row);
  const response = await postJson(`${baseUrl}/pay/${invoiceId}/choose`, { crypto: row.coin });
  market = NORMAL;
  const invoice = await db.collection("invoices").findOne({ invoice_id: invoiceId });
  if (response.status !== 200) {
    assert.equal(invoice?.crypto, "");
    assert.equal(invoice?.address, "");
    return { status: response.status, error: response.body.error };
  }
  assert.equal(response.body.data.payment.amount, invoice?.asked_amount);
  return { status: response.status, quote: quoteOf(invoice) };
}

describe("one coin quote for the merchant's fixed-coin invoice and the payer's coin choice", () => {
  for (const row of ROWS) {
    it(`${row.name}: the same quote or refusal through both routes`, async () => {
      const created = await throughCreate(row);
      const chosen = await throughChoice(row);

      if ("refusal" in row.expect) {
        assert.deepEqual(created, expectedError("create", row));
        assert.deepEqual(chosen, expectedError("choose", row));
      } else {
        assert.deepEqual(created, { status: 201, quote: row.expect });
        assert.deepEqual(chosen, { status: 200, quote: row.expect });
      }
    });
  }
});
