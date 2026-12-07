import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkPayoutAddress } from "../../src/assets/payout-address.js";
import { moneroAddressKind } from "../../src/chains/monero-address.js";

const STANDARD = [
  "42ey1afDFnn4886T7196doS9GPMzexD9gXpsZJDwVjeRVdFCSoHnv7KPbBeGpzJBzHRCAs9UxqeoyFQMYbqSWYTfJJQAWDm",
  "44Kbx4sJ7JDRDV5aAhLJzQCjDz2ViLRduE3ijDZu3osWKBjMGkV1XPk4pfDUMqt1Aiezvephdqm6YD19GKFD9ZcXVUTp6BW",
];
const SUBADDRESS = [
  "8AsN91rznfkBGTY8psSNkJBg9SZgxxGGRUhGwRptBhgr5XSQ1XzmA9m8QAnoxydecSh5aLJXdrgXwTDMMZ1AuXsN1EX5Mtm",
  "86kKnBKFqzCLxtK1Jmx2BkNBDBSMDEVaRYMMyVbeURYDWs8uNGDZURKCA5yRcyMxHzPcmCf1q2fSdhQVcaKsFrtGRsdGfNk",
  "888tNkZrPN6JsEgekjMnABU4TBzc2Dt29EPAvkRxbANsAnjyPbb3iQ1YBRk1UXcdRsiKc9dhwMVgN5S9cQUiyoogDavup3H",
];
const INTEGRATED = [
  "4BxSHvcgTwu25WooY4BVmgdcKwZu5EksVZSZkDd6ooxSVVqQ4ubxXkhLF6hEqtw96i9cf3cVfLw8UWe95bdDKfRQeYtPwLm1Jiw7AKt2LY",
  "4CMe2PUhs4J4886T7196doS9GPMzexD9gXpsZJDwVjeRVdFCSoHnv7KPbBeGpzJBzHRCAs9UxqeoyFQMYbqSWYTfSbLRB61BQVATzerHGj",
];

describe("the Monero payout address check (xmr)", () => {
  it("accepts mainnet standard addresses (4…)", () => {
    for (const address of STANDARD) {
      assert.equal(checkPayoutAddress("xmr", address), "valid", address);
      assert.equal(moneroAddressKind(address), "standard", address);
    }
  });

  it("accepts mainnet subaddresses (8…)", () => {
    for (const address of SUBADDRESS) {
      assert.equal(checkPayoutAddress("xmr", address), "valid", address);
      assert.equal(moneroAddressKind(address), "subaddress", address);
    }
  });

  it("reads mainnet integrated addresses (4…, 106 characters) but refuses them for payouts", () => {
    // DECISION: integrated addresses are refused: monero-wallet-rpc can't pay one next to the platform's output.
    for (const address of INTEGRATED) {
      assert.equal(moneroAddressKind(address), "integrated", address);
      assert.equal(checkPayoutAddress("xmr", address), "invalid", address);
    }
  });

  it("refuses a bad checksum", () => {
    assert.equal(checkPayoutAddress("xmr", STANDARD[0]!.slice(0, -1) + "9"), "invalid");
    assert.equal(checkPayoutAddress("xmr", STANDARD[0]!.slice(0, -1) + "n"), "invalid");
    assert.equal(checkPayoutAddress("xmr", SUBADDRESS[0]!.slice(0, -2) + "mm"), "invalid");
    assert.equal(moneroAddressKind(INTEGRATED[0]!.replace("AKt2LY", "AKt2LZ")), undefined);
  });

  it("refuses testnet and stagenet addresses", () => {
    for (const address of [
      "9ujeXrjzf7bfeK3KZdCqnYaMwZVFuXemPU8Ubw335rj2FN1CdMiWNyFV3ksEfMFvRp9L9qum5UxkP5rN9aLcPxbH1au4WAB",
      "BdKg9udkvckC5T58a8Nmtb6BNsgRAxs7uA2D49sWNNX5HPW5Us6Wxu8QMXrnSx3xPBQQ2iu9kwEcRGAoiz6EPmcZKbF62GS",
      "AApMA1VuhiCaHzr5X2KXi2Zc9oJ3VaGjkfChxxpRpxkyKf1NetvbRbQTbFMrGkr85DjnEH7JsBaoUFsgKwZnmtnVWnoB8MDotCsLb7eWwz",
      "53teqCAESLxeJ1REzGMAat1ZeHvuajvDiXqboEocPaDRRmqWoVPzy46GLo866qRFjbNhfkNckyhST3WEvBviDwpUDd7DSzB",
      "73LhUiix4DVFMcKhsPRG51QmCsv8dYYbL6GcQoLwEEFvPvkVvc7BhebfA4pnEFF9Lq66hwvLqBvpHjTcqvpJMHmmNjPPBqa",
      "5K8mwfjumVseCcQEjNbf59Um6R9NfVUNkHTLhhPCmNvgDLVS88YW5tScnm83rw9mfgYtchtDDTW5jEfMhygi27j1QYphX38hg6m4VMtN29",
    ]) {
      assert.equal(checkPayoutAddress("xmr", address), "invalid", address);
      assert.equal(moneroAddressKind(address), undefined, address);
    }
  });

  it("refuses other chains' addresses, wrong lengths and empty input", () => {
    assert.equal(checkPayoutAddress("xmr", "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu"), "invalid");
    assert.equal(checkPayoutAddress("xmr", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"), "invalid");
    assert.equal(checkPayoutAddress("xmr", "0x000000000000000000000000000000000000dEaD"), "invalid");
    assert.equal(checkPayoutAddress("xmr", STANDARD[0]!.slice(0, -1)), "invalid");
    assert.equal(checkPayoutAddress("xmr", STANDARD[0]! + "1"), "invalid");
    assert.equal(checkPayoutAddress("xmr", ` ${STANDARD[0]!}`), "invalid");
    assert.equal(checkPayoutAddress("xmr", "42ey"), "invalid");
    assert.equal(checkPayoutAddress("xmr", ""), "invalid");
    assert.equal(checkPayoutAddress("xmr", null), "invalid");
  });

  it("refuses a block that overflows its byte size", () => {
    assert.equal(moneroAddressKind(STANDARD[0]!.slice(0, 88) + "zzzzzzz"), undefined);
  });
});
