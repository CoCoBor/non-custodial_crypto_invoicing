import { Router, type Response } from "express";
import { z } from "zod";

import type { AppDeps } from "../../app.js";
import { checkPayoutAddress, isAssetId } from "../../assets/payout-address.js";
import { Invoice } from "../../database/invoices.model.js";
import { User } from "../../database/users.model.js";
import { adapterFor } from "../../chains/registry.js";
import { cancelIfUnpaid } from "../../invoice/cancel.js";
import { quoteInvoice, unknownRefusal, type QuoteRefusal } from "../../invoice/coin-quote.js";
import { coinOptions, recordChosenCoin } from "../../invoice/invoice.repository.js";
import { askedAmount } from "../../invoice/payment-rules.js";
import { returnUrlForPayer } from "../../invoice/return-url.js";
import { lockedRateView, parsePriceUnit, priceView, type LockedRate } from "../../invoice/pricing.js";
import { publicRateLimit } from "../../middleware/public-rate-limit.js";
import { answerCancel } from "../cancel-response.js";

// The payer's page. No login: the invoice id (a random UUID) is the key, so
// nothing here may show the merchant's details or payout addresses.

const invoiceIdSchema = z.uuid();
const chooseSchema = z.object({ crypto: z.string().max(20) });

type PayerInvoice = {
  invoice_id: string;
  user_id: string;
  status?: string | null;
  mode?: string | null;
  offered_coins?: string[] | null;
  currency?: string | null;
  amount_fiat: string;
  locked_rate?: Partial<LockedRate> | null;
  crypto?: string | null;
  to_crypto?: string | null;
  address?: string | null;
  amount: string;
  asked_amount?: string | null;
  fee_paid_by_payer?: boolean | null;
  fee_rate?: string | null;
  paid_amount?: string | null;
  lifetime: number;
  timestamps?: { waiting?: number | null; created?: number | null } | null;
  return_url?: string | null;
};

function expiresAt(invoice: PayerInvoice): number {
  const start = invoice.timestamps?.waiting ?? invoice.timestamps?.created ?? 0;
  return start + invoice.lifetime * 60 * 1000;
}

const PAYER_PICKS = ["merchant_list", "swap"];

function payerView(invoice: PayerInvoice) {
  const chosen = Boolean(invoice.crypto);
  const isSwapMode = invoice.mode === "swap";
  const coins = PAYER_PICKS.includes(invoice.mode ?? "") && !chosen ? invoice.offered_coins ?? [] : [];
  return {
    invoiceId: invoice.invoice_id,
    status: invoice.status,
    mode: invoice.mode,
    currency: invoice.currency,
    amountFiat: invoice.amount_fiat,
    price: priceView(invoice),
    lockedRate: lockedRateView(invoice.locked_rate),
    expiresAt: new Date(expiresAt(invoice)).toISOString(),
    returnUrl: returnUrlForPayer(invoice),
    coins,
    ...(isSwapMode && {
      receiveCrypto: invoice.to_crypto,
      coinOptions: coinOptions(coins, invoice.to_crypto ?? ""),
    }),
    payment: chosen
      ? {
          crypto: invoice.crypto,
          address: invoice.address,
          amount: askedAmount(invoice).toString(),
          paidAmount: invoice.paid_amount,
          ...(isSwapMode && { swap: invoice.crypto !== invoice.to_crypto }),
        }
      : null,
  };
}

function conflict(res: Response, code: string, message: string) {
  return res.status(409).json({ error: { code, message } });
}

function refuseQuote(res: Response, refusal: QuoteRefusal) {
  switch (refusal.kind) {
    case "no_price":
    case "no_fx_rate":
      return res.status(503).json({ error: { code: "PRICE_UNAVAILABLE", message: "no valid price" } });
    case "payer_pays_unsupported":
      return conflict(res, "PAYER_PAYS_NOT_SUPPORTED", `payer-pays invoices can't be paid in ${refusal.coin} yet`);
    case "no_network_fee_estimate":
      return res.status(503).json({ error: { code: "NETWORK_FEE_UNAVAILABLE", message: "no network fee estimate" } });
    case "below_minimum":
      return conflict(
        res,
        "COIN_BELOW_MINIMUM",
        `at today's price this invoice is below the ${refusal.coin} minimum of ${refusal.minimum} smallest units; choose another coin`,
      );
    case "deposit_unavailable":
      return res.status(503).json({
        error: {
          code: "DEPOSIT_UNAVAILABLE",
          message: `${refusal.coin} deposits can't be made right now; try again later or pick another coin`,
        },
      });
  }
  return unknownRefusal(refusal);
}

async function findInvoice(id: string): Promise<PayerInvoice | undefined> {
  if (!invoiceIdSchema.safeParse(id).success) return undefined;
  return (await Invoice.findOne({ invoice_id: id }).lean().exec()) ?? undefined;
}

export function createPayRouter(deps: AppDeps) {
  const router = Router();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(publicRateLimit);

  router.get("/:invoiceId", async (req, res) => {
    const invoice = await findInvoice(req.params.invoiceId);
    if (!invoice) {
      return res.status(404).json({
        error: { code: "INVOICE_NOT_FOUND", message: "invoice was not found" },
      });
    }
    return res.status(200).json({ data: payerView(invoice) });
  });

  router.post("/:invoiceId/choose", async (req, res) => {
    const invoice = await findInvoice(req.params.invoiceId);
    if (!invoice) {
      return res.status(404).json({
        error: { code: "INVOICE_NOT_FOUND", message: "invoice was not found" },
      });
    }
    const parsed = chooseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: { code: "INVALID_REQUEST", message: "request body is invalid" },
      });
    }
    const chain = adapterFor(parsed.data.crypto);
    const now = Date.now();

    if (!PAYER_PICKS.includes(invoice.mode ?? "") || invoice.crypto) {
      return conflict(res, "COIN_ALREADY_CHOSEN", "the coin for this invoice is already set");
    }
    if (invoice.status !== "waiting" || now >= expiresAt(invoice)) {
      return conflict(res, "INVOICE_NOT_OPEN", "this invoice can no longer be paid");
    }
    if (chain === undefined || !(invoice.offered_coins ?? []).includes(chain.asset)) {
      return conflict(res, "COIN_NOT_OFFERED", "this coin is not offered for this invoice");
    }
    const coin = chain.asset;

    // The coin paid out: the chosen one, or in swap mode the receive coin
    // (the chosen coin is swapped into it unless it is that coin).
    const payoutCoin = invoice.mode === "swap" ? invoice.to_crypto ?? "" : coin;
    if (!isAssetId(payoutCoin)) {
      return conflict(res, "COIN_NOT_OFFERED", "this coin is not offered for this invoice");
    }

    // The merchant's payout address as it is now: they may have changed it.
    const merchant = await User.findOne({ user_id: invoice.user_id })
      .select("payout_addresses merchant_fee")
      .lean()
      .exec();
    const payoutAddress = merchant?.payout_addresses?.[payoutCoin];
    if (!merchant || !payoutAddress || checkPayoutAddress(payoutCoin, payoutAddress) !== "valid") {
      return conflict(res, "COIN_NOT_OFFERED", "this coin is not offered for this invoice");
    }

    // The rate is locked now, at the choice (spec story 47).
    const unit = parsePriceUnit(invoice.currency ?? undefined);
    if (unit === undefined) return refuseQuote(res, { kind: "no_price" });
    const quoted = await quoteInvoice({
      chain,
      price: { unit, units: BigInt(invoice.amount_fiat) },
      feePaidByPayer: invoice.fee_paid_by_payer === true,
      feeRate: invoice.fee_rate || merchant.merchant_fee,
      deps,
      now,
    });
    if (!quoted.ok) return refuseQuote(res, quoted.refusal);
    const { quote } = quoted;

    const recorded = await recordChosenCoin({
      invoiceId: invoice.invoice_id,
      crypto: quote.coin,
      toCrypto: payoutCoin,
      amount: quote.invoiceAmount,
      askedAmount: quote.askedAmount,
      lockedRate: quote.lockedRate,
      deposit: quote.deposit,
      payoutAddress,
      now,
    });
    if (!recorded) {
      return conflict(res, "COIN_ALREADY_CHOSEN", "the coin for this invoice is already set");
    }

    return res.status(200).json({ data: payerView((await findInvoice(invoice.invoice_id))!) });
  });

  router.post("/:invoiceId/cancel", async (req, res) => {
    const invoice = await findInvoice(req.params.invoiceId);
    if (!invoice) {
      return res.status(404).json({
        error: { code: "INVOICE_NOT_FOUND", message: "invoice was not found" },
      });
    }
    return answerCancel(res, invoice.invoice_id, await cancelIfUnpaid(invoice, deps.chains, Date.now()));
  });

  return router;
}
