import { z } from "zod";

const MAX_LENGTH = 2048;

function isAcceptableReturnUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && url.hostname !== "" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export const returnUrlSchema = z
  .string()
  .max(MAX_LENGTH)
  .refine(isAcceptableReturnUrl)
  .transform((text) => new URL(text).href)
  .refine((href) => href.length <= MAX_LENGTH);

const PAYER_DONE = ["confirmed", "processing", "completed", "failed", "expired", "cancelled"];

export function returnUrlForPayer(invoice: { status?: string | null; return_url?: string | null }): string | null {
  return PAYER_DONE.includes(invoice.status ?? "") && invoice.return_url ? invoice.return_url : null;
}
