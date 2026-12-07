import { rateLimit } from "express-rate-limit";

import { env } from "../config/env.js";

export const authRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: env.nodeEnvironment === "test" ? 1_000 : 5,
  message: {
    status: 429,
    message: "Too many login attempts. Try again in a minute.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});
