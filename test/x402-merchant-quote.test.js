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

test("x402-merchant demo: post-payment delivery failure is named, never exit 0", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  // After vault.spend succeeds the money has left the vault; a
  // rejected proof (402), a non-JSON body, or a dropped connection
  // must not read as success. Probe (stub spend/RPC/Horizon, real
  // merchant+client): balance-flat 402 and tx-FAILED 402 both
  // exited 0; non-JSON crashed with a bare SyntaxError; a dropped
  // socket crashed with a bare fetch TypeError — hash printed at
  // step 2 but the failure itself unnamed and, for 402, green.
  const spendAt = src.indexOf("vault.spend");
  const namedAt = src.indexOf("PAID_UNDELIVERED: paid");
  assert.ok(namedAt > spendAt && spendAt !== -1,
    "PAID_UNDELIVERED naming must follow the spend");
  // The retry response is status-checked and parse-guarded, and
  // delivery is bound to our proof hash, not any 200 body.
  assert.match(src, /res\.status !== 200/);
  assert.match(src, /res\.json\(\)\.catch\(/);
  assert.match(src, /paidTx !== pay\.hash/);
  // Failure exits nonzero and restates the hash for reconciliation.
  const tail = src.slice(namedAt);
  assert.match(tail, /pay\.hash/);
  assert.match(tail, /process\.exit\(1\)/);
});

test("x402-merchant demo: merchant handler errors answer structured, not crash", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  // rpc.getTransaction / merchantBalance throwing inside the async
  // handler was an unhandled rejection that killed the whole
  // process after payment (probe: rpc-throw). The handler must
  // catch and answer a structured 502 the agent can name.
  assert.match(src, /catch \(e\) \{[^}]*send\(502/s);
  assert.match(src, /merchant verification failed/);
});

test("x402-merchant demo: responses carry nosniff/CSP/no-store + charset", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  // Probe (HEAD 77715ee handler, stubbed balance/RPC): every
  // answer was bare application/json — no nosniff/CSP/no-store/
  // no-referrer/charset — while the 200 reflects the caller's
  // x-payment-tx verbatim (paidTx: "<script>…") and the 502
  // reflects the verification error. Same口径 as the dashboard:
  // pin the type, forbid script/framing, keep quotes/deliveries
  // out of shared caches.
  assert.match(src, /"content-type": "application\/json; charset=utf-8"/);
  assert.match(src, /"x-content-type-options": "nosniff"/);
  assert.match(src, /"content-security-policy":\s*"default-src 'none'; frame-ancestors 'none'"/);
  assert.match(src, /"cache-control": "no-store"/);
  assert.match(src, /"referrer-policy": "no-referrer"/);
});

test("x402-merchant demo: only GET quotes/redeems, other methods 405 before mutation", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  // Probe: POST/PUT/DELETE/PATCH/OPTIONS /data all set
  // quoteBalance (402) and DELETE with a proof redeemed it
  // (200, hash burned) — the documented GET-only resource
  // mutated single-use state on any method, no Allow header.
  const gateAt = src.indexOf('req.method !== "GET"');
  assert.ok(gateAt !== -1, "no GET-only method gate");
  assert.match(src, /send\(405, \{ error: "method not allowed[^"]*" \},\s*\{ allow: "GET" \}\)/);
  // Gate precedes every state mutation: quote snapshot + redeem.
  for (const mut of ["quoteBalance = await merchantBalance()",
                     "redeemedTx.add(txHash)"])
    assert.ok(gateAt < src.indexOf(mut), `method gate must precede ${mut}`);
});

test("x402-merchant demo: loopback bind, honest GET flow stays", () => {
  const src = readFileSync(new URL("../demo/x402-merchant.js", import.meta.url), "utf8");
  // Probe: listen(0) bound "::" (every interface) — the payment
  // endpoint was LAN-reachable while the client only ever talks
  // to localhost. Buyer-quickstart already binds 127.0.0.1.
  assert.match(src, /server\.listen\(0, "127\.0\.0\.1", r\)/);
  assert.ok(!/server\.listen\(0, r\)/.test(src), "still binds all interfaces");
  // Honest flow unchanged: GET /data quotes 402, proof retry 200.
  assert.match(src, /if \(req\.url !== "\/data"\) return send\(404/);
  assert.match(src, /send\(402, \{\s*error: "payment required"/);
  assert.match(src, /send\(200, \{ data: "premium agent dataset"/);
});
