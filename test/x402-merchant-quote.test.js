// Live demo quote discipline: demo/x402-merchant.js is the real-
// money (testnet) version of the buyer loop, so its agent side must
// select a payable quote with the same selectQuote the offline
// quickstart uses — plus the live-only bindings the quickstart
// quote does not carry: network and vault. A merchant quoting
// mainnet, or a different vault than the one about to spend, is
// not a quote this agent can pay, however well-formed the rest is.
// The demo itself spends on-chain, so it is guarded statically
// (no accepts[0], shared selector, typed refusal before spend);
// selection behavior is exercised directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { selectQuote } from "../examples/buyer-quickstart.js";

const live = { scheme: "tollgate-vault", network: "stellar-testnet",
               vault: "CVAULT", payTo: "GMERCH", amount: "0.25", asset: "XLM" };
const expect = { network: "stellar-testnet", vault: "CVAULT" };

test("live quote selection: only a payable testnet quote for this vault is selected", () => {
  assert.deepEqual(selectQuote({ accepts: [live] }, expect), live);
  const refused = [
    { ...live, asset: "USDC" },                 // wrong asset
    { ...live, scheme: "exact" },               // unknown scheme
    { ...live, network: "stellar-mainnet" },    // pays testnet, quoted mainnet
    { ...live, vault: "COTHER" },               // a different vault than the spender
    { ...live, amount: "abc" },                 // junk amount
    { ...live, amount: "0" },                   // zero amount
    { scheme: "tollgate-vault", network: "stellar-testnet",
      vault: "CVAULT", amount: "0.25", asset: "XLM" }, // no payTo
  ];
  for (const q of refused)
    assert.equal(selectQuote({ accepts: [q] }, expect), null, JSON.stringify(q));
  // Malformed bodies refuse (null), never throw.
  for (const body of [null, {}, { accepts: [] }, { accepts: "x" }])
    assert.equal(selectQuote(body, expect), null, JSON.stringify(body));
  // Selection, not accepts[0]: skip incompatible entries, pay the
  // compatible one — including a mainnet decoy ahead of it.
  const decoy = { ...live, network: "stellar-mainnet", payTo: "GBAD", amount: "9" };
  assert.deepEqual(selectQuote({ accepts: [decoy, live] }, expect), live);
  // Without live expectations the quickstart discipline is unchanged:
  // its quotes carry no network/vault and stay payable.
  const offline = { scheme: "tollgate-vault", payTo: "GDATA_API",
                    amount: "0.25", asset: "XLM" };
  assert.deepEqual(selectQuote({ accepts: [offline] }), offline);
});

test("x402-merchant demo: agent selects the quote, never pays accepts[0] blind", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  assert.ok(!src.includes("accepts[0]"), "demo still indexes accepts[0]");
  assert.match(src, /import \{ selectQuote \} from "\.\.\/examples\/buyer-quickstart\.js"/);
  assert.match(src, /selectQuote\(.*network: "stellar-testnet", vault: dep\.contractId/s);
  // Typed refusal, and it must come before the vault spend.
  const refuseAt = src.indexOf("INVALID_QUOTE");
  const spendAt = src.indexOf("vault.spend");
  assert.ok(refuseAt !== -1 && spendAt !== -1 && refuseAt < spendAt,
    "typed INVALID_QUOTE refusal must precede vault.spend");
  assert.match(src, /vault\.spend\(\{ to: quote\.payTo, amountXlm: quote\.amount \}\)/);
});
