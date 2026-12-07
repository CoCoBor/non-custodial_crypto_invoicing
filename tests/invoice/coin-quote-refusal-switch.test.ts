import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { unknownRefusal, type QuoteRefusal } from "../../src/invoice/coin-quote.js";

function everyKindAnswered(refusal: QuoteRefusal): string {
  switch (refusal.kind) {
    case "no_price":
    case "no_fx_rate":
    case "payer_pays_unsupported":
    case "no_network_fee_estimate":
    case "below_minimum":
    case "deposit_unavailable":
      return refusal.kind;
  }
  return unknownRefusal(refusal);
}

function oneKindForgotten(refusal: QuoteRefusal): string {
  switch (refusal.kind) {
    case "no_price":
    case "no_fx_rate":
    case "payer_pays_unsupported":
    case "no_network_fee_estimate":
    case "below_minimum":
      return refusal.kind;
  }
  // @ts-expect-error
  return unknownRefusal(refusal);
}

describe("answering a quote refusal", () => {
  it("compiles only when every refusal kind has a case (checked by the typecheck, see oneKindForgotten)", () => {
    assert.equal(everyKindAnswered({ kind: "deposit_unavailable", coin: "xmr" }), "deposit_unavailable");
  });

  it("throws at run time for a kind the switch forgot", () => {
    assert.throws(() => oneKindForgotten({ kind: "deposit_unavailable", coin: "xmr" }), /deposit_unavailable/);
  });
});
