import type { UpdateQuery } from "mongoose";

import { Invoice, INVOICE_STATUSES } from "../database/invoices.model.js";
import { watchUntil } from "./watch-window.js";

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

const TRANSITIONS = {
  waiting: ["underpaid", "confirming", "confirmed", "expired", "cancelled"],
  underpaid: ["waiting", "confirming", "confirmed", "expired"],
  confirming: ["waiting", "underpaid", "confirmed"],
  confirmed: ["processing", "completed", "failed"],
  processing: ["completed", "failed"],
  completed: [],
  failed: [],
  expired: [],
  cancelled: [],
} as const satisfies Record<InvoiceStatus, readonly InvoiceStatus[]>;

type Next<F extends InvoiceStatus> = F | (typeof TRANSITIONS)[F][number];

const TIMESTAMPED: ReadonlySet<InvoiceStatus> = new Set<InvoiceStatus>([
  "confirming",
  "confirmed",
  "processing",
  "completed",
  "failed",
  "expired",
  "cancelled",
]);

const ALWAYS_WATCHED: ReadonlySet<InvoiceStatus> = new Set<InvoiceStatus>(["expired", "cancelled", "completed"]);

type OtherFields = { [field: string]: unknown } & {
  status?: never;
  status_log?: never;
  watch_until?: never;
  timestamps?: never;
};

type Change<From, T extends InvoiceStatus> = {
  from: From;
  to: T;
  at: number;
  where?: Record<string, unknown>;
  set?: OtherFields;
  inc?: { [field: string]: number };
} & ("failed" extends T ? { watchDeposit: boolean } : { watchDeposit?: boolean });

type AnyChange = {
  to: InvoiceStatus;
  at: number;
  set?: Record<string, unknown>;
  inc?: { [field: string]: number };
  watchDeposit?: boolean;
};

function isStatusField(field: string): boolean {
  return field === "status" || field === "status_log" || field === "watch_until" || field === "timestamps" || field.startsWith("timestamps.");
}

function refuseUnlisted(froms: readonly InvoiceStatus[], change: AnyChange): void {
  for (const from of froms) {
    if (from !== change.to && !(TRANSITIONS[from] as readonly InvoiceStatus[]).includes(change.to)) {
      throw new Error(`${from} → ${change.to} is not an allowed invoice status change`);
    }
  }
  if (change.to === "failed" && froms.some((from) => from !== "failed") && typeof change.watchDeposit !== "boolean") {
    throw new Error(`A change to "failed" must say whether to watch the deposit (watchDeposit)`);
  }
  for (const field of [...Object.keys(change.set ?? {}), ...Object.keys(change.inc ?? {})]) {
    if (isStatusField(field)) throw new Error(`"${field}" is written by the status change itself; leave it out of set and inc`);
  }
}

/**
 * The update that changes the status. The status, its time, its log entry
 * and the watch window go in the same update, so a crash can't change one
 * without the others: the webhook pass announces each logged change
 * (src/webhooks/webhook-pass.ts).
 */
function updateFor(from: InvoiceStatus, change: AnyChange): UpdateQuery<unknown> {
  const { to, at } = change;
  const $set: Record<string, unknown> = { ...change.set };
  const update: UpdateQuery<unknown> = {};
  if (to !== from) {
    $set.status = to;
    if (TIMESTAMPED.has(to)) $set[`timestamps.${to}`] = at;
    if (ALWAYS_WATCHED.has(to) || (to === "failed" && change.watchDeposit === true)) $set.watch_until = watchUntil(at);
    update.$push = { status_log: { from, to, at } };
  }
  if (Object.keys($set).length > 0) update.$set = $set;
  if (change.inc !== undefined) update.$inc = change.inc;
  return update;
}

export async function moveInvoice<F extends InvoiceStatus, T extends Next<F>>(
  change: Change<F | readonly F[], T> & { invoiceId: string },
): Promise<F | undefined> {
  const froms: readonly F[] = typeof change.from === "string" ? [change.from as F] : (change.from as readonly F[]);
  refuseUnlisted(froms, change);
  for (const from of froms) {
    const result = await Invoice.updateOne(
      { ...change.where, invoice_id: change.invoiceId, status: from },
      updateFor(from, change),
    ).exec();
    if (result.matchedCount === 1) return from;
  }
  return undefined;
}

export async function moveInvoices<F extends InvoiceStatus, T extends Next<F>>(
  change: Change<F, T> & { where: Record<string, unknown> },
): Promise<number> {
  refuseUnlisted([change.from], change);
  const result = await Invoice.updateMany({ ...change.where, status: change.from }, updateFor(change.from, change)).exec();
  return result.matchedCount;
}

export function newInvoiceStatus(at: number) {
  return {
    status: "waiting" as const,
    timestamps: { created: at, waiting: at },
    status_log: [{ from: "", to: "waiting", at }],
  };
}
