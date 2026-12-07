import express from "express";
import cookieParser from "cookie-parser";

import { errorHandler } from "./middleware/error-handler.js";
import { notFoundHandler } from "./middleware/not-found.js";
import { authRouter } from "./routes/auth/index.js";
import { healthRouter } from "./routes/health/index.js";
import { createInvoiceRouters } from "./routes/invoice/index.js";
import { createDashboardRouter } from "./routes/dashboard/index.js";
import { createPayRouter } from "./routes/pay/index.js";
import type { AssetId } from "./assets/payout-address.js";
import type { ChainRegistry } from "./chains/adapter.js";
import { chainAdapters } from "./chains/registry.js";
import * as priceFunc from "./invoice/price.function.js";
import { createUsdToFiat, type FxRate } from "./invoice/fx-rates.js";
import type { FiatCode } from "./storage/currencies.js";
import { env } from "./config/env.js";
import { estimatePayoutNetworkCost } from "./invoice/network-cost.js";
import { settingsRouter } from "./routes/settings/index.js";
import { swapProvider } from "./swap/registry.js";
import type { SwapPort } from "./swap/swap-port.js";

export type AppDeps = {
  getPrice: (coin: AssetId, currency: "usd") => Promise<string | undefined>;
  getUsdToFiat: (currency: FiatCode) => Promise<FxRate | undefined>;
  estimateNetworkCost: (coin: AssetId) => Promise<bigint | "unsupported" | undefined>;
  chains: ChainRegistry;
  swap: SwapPort;
};

const realDeps: AppDeps = {
  getPrice: (coin, currency) => priceFunc.getPrice(coin, currency),
  getUsdToFiat: createUsdToFiat({ apiKey: env.exchangeRateApiKey }),
  estimateNetworkCost: estimatePayoutNetworkCost,
  chains: chainAdapters,
  swap: swapProvider,
};

export function createApp(overrides: Partial<AppDeps> = {}) {
  const deps: AppDeps = { ...realDeps, ...overrides };
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.use("/health", healthRouter);
  app.use("/auth", authRouter);
  app.use("/invoices", createInvoiceRouters(deps));
  app.use("/pay", createPayRouter(deps));
  app.use("/settings", settingsRouter);
  app.use("/dashboard", createDashboardRouter(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
