// Buyer quickstart: the whole agent-payment loop, offline, in seconds.
//
//   npm run quickstart
//
// A local HTTP merchant answers 402 with a quote; the agent pays only
// if the owner's policy allows it, retries with a single-use proof,
// and — the part that matters — self-corrects on typed denials:
// merchant sub-budget exhausted (#14) -> fall back to a backup
// merchant; above the approval threshold (#15) -> queue for the
// owner instead of retrying; merchant nobody allowlisted (#6) ->
// refuse to pay at all. No keys, no network beyond localhost.
//
// Honest scope: this is an offline model of the buyer loop. Policy
// verdicts come from src/simulate.js, which mirrors the deployed
// contract's check order exactly (parity-tested), and the proof
// token stands in for the on-chain spend tx hash: the gate records
// each allowed payment in a payment ledger (the chain stand-in) and
// the merchant verifies the proof against that ledger — it must be
// a recorded payment, bound to this resource's payTo/amount/asset,
// and single-use. A forged, precomputed or cross-resource proof is
// a 402, exactly as a merchant checking the tx on Horizon would
// reject it live. The agent likewise treats the 402 quote as
// untrusted: only a tollgate-vault/XLM entry with a positive
// stroop-exact amount is payable (selectQuote) — a quote in
// another asset, an unknown scheme, or a malformed body refuses
// before the gate instead of paying accepts[0] blind. The live version
// of the same loop is demo/x402-merchant.js (real vault spend on
// testnet, merchant verifies the tx), and it selects its quote with
// this same selectQuote, additionally bound to network and vault;
// swapping this file's
// `policyGate` for `VaultClient.spend` / `requestSpend` (README
// "Integrate in an agent") is the only change a real buyer makes —
// the denial handling below is written against the same
// {code, message, fix} shape the contract client returns.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { simulate } from "../src/simulate.js";
import { DENY_REASONS, fromStroops, toStroops } from "../src/vault.js";
import { guardNoArgs } from "../src/no-args.js";
import { guardJsonTree, guardFrozenTree, shadowPollution } from "../src/lint.js";

// Frozen + guarded (2026-12-27 probe): entries are shared by
// every gate denial, so a caller rewriting denied.code used to
// retarget later denials, and toJSON pollution hijacked them.
const DENIAL_BY_CODE = guardFrozenTree(Object.fromEntries(
  Object.entries(DENY_REASONS).map(([n, d]) => [d.code, { errorCode: Number(n), ...d }])));

// Owner policy: 5/day window, 0.5 per tx, human sign-off above 0.3,
// the data API sub-capped at 0.5 so it cannot eat the day.
// Frozen static tree (2026-12-27 probe): caller mutation used
// to retarget the default offline gate; toJSON pollution
// hijacked its stringify. Honest reads/bytes unchanged.
export const QUICKSTART_POLICY = guardFrozenTree({
  perTxCap: 0.5, windowLimit: 5, windowLedgers: 17_280,
  maxTxsPerWindow: 200, approvalThreshold: 0.3,
  allowlist: ["GDATA_API", "GSEARCH_API"],
  merchantCaps: { GDATA_API: 0.5 },
  startLedger: 1_000_000,
});

const CATALOG = {
  "/data":   { payTo: "GDATA_API",   amount: "0.25", resource: "premium dataset" },
  "/search": { payTo: "GSEARCH_API", amount: "0.1",  resource: "search results" },
  "/report": { payTo: "GSEARCH_API", amount: "0.4",  resource: "deep report" },
  "/deal":   { payTo: "GUNKNOWN_API", amount: "0.1", resource: "too-good deal" },
};

/** Local 402 merchant: quote -> verified single-use proof -> resource. */
export function createMerchant(ledger = createPaymentLedger()) {
  const server = createServer((req, res) => {
    // Same response discipline as the dashboard and the live
    // x402-merchant demo: answers are never MIME-sniffable as
    // HTML and quotes/deliveries never enter a shared cache.
    const send = (status, obj, extra = {}) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; frame-ancestors 'none'",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        ...extra,
      });
      // Guard the plain literal tree: pre-existing toJSON
      // pollution turned every quote/error body into the
      // polluted shape (2026-12-27 probe).
      res.end(JSON.stringify(guardJsonTree(obj)));
    };
    // GET-only resource: refuse other methods before any quote
    // or single-use proof redemption, so a stray DELETE/POST
    // carrying a proof cannot burn it.
    if (req.method !== "GET")
      return send(405, { error: "method not allowed: GET only" },
        { allow: "GET" });
    const item = CATALOG[req.url];
    if (!item) return send(404, { error: "not found" });
    const proof = req.headers["x-payment-proof"];
    if (!proof)
      return send(402, { error: "payment required",
        accepts: [{ scheme: "tollgate-vault", payTo: item.payTo,
                    amount: item.amount, asset: "XLM" }] });
    // Verify, don't trust: the proof must name a recorded payment
    // for exactly this quote. The default ledger is empty, so a
    // merchant wired without the gate's ledger fails closed.
    const verdict = ledger.redeem(proof,
      { payTo: item.payTo, amount: item.amount, asset: "XLM" });
    if (!verdict.ok) return send(402, { error: verdict.error });
    return send(200, { data: item.resource, paidProof: proof });
  });
  return server;
}

/** The chain stand-in: every allowed payment is recorded here, and
 *  the merchant verifies proofs against the record — never against
 *  the header value alone. Live, this lookup is the merchant
 *  checking the spend tx on Horizon/RPC (demo/x402-merchant.js).
 *  Amounts compare in stroops, so representation ("0.250" vs
 *  "0.25") never changes the verdict. A mismatched redemption is
 *  refused without burning the proof. */
export function createPaymentLedger() {
  const payments = new Map(); // proof -> {to, stroops, asset, redeemed}
  // Function slots too: record/redeem inherit
  // Object.prototype.toJSON, so stringifying the wrapper under
  // pollution serialized each method as the polluted shape.
  const ledger = shadowPollution({
    record: shadowPollution(function record({ to, amount, asset = "XLM" }) {
      const proof = randomBytes(32).toString("hex");
      payments.set(proof,
        { to, stroops: toStroops(amount), asset, redeemed: false });
      return proof;
    }),
    redeem: shadowPollution(function redeem(proof, { payTo, amount, asset = "XLM" }) {
      const payment = payments.get(proof);
      if (!payment)
        return shadowPollution({ ok: false, error: "unknown payment proof (no such payment)" });
      if (payment.redeemed)
        return shadowPollution({ ok: false,
                 error: "payment proof already redeemed (single-use)" });
      if (payment.to !== payTo || payment.asset !== asset ||
          payment.stroops !== toStroops(amount))
        return shadowPollution({ ok: false,
                 error: "payment proof does not match this resource's quote" });
      payment.redeemed = true;
      return shadowPollution({ ok: true });
    }),
  });
  return ledger;
}

/**
 * The agent. `policyGate(to, amount)` returns {ok:true, proof} or
 * {ok:false, denied:{errorCode, code, message, fix}} — the exact
 * shape VaultClient.spend returns live. Denial handling is the
 * integration surface a buyer actually writes.
 */
/**
 * Pick the payable quote out of a 402 body — never accepts[0] blind.
 * The merchant is untrusted input: a quote in another asset paid at
 * the gate's XLM amount pays the wrong asset at the quoted number,
 * an unknown scheme is not a language this buyer speaks, and a
 * malformed body must refuse typed, not crash the agent. Only a
 * tollgate-vault/XLM entry with a payTo and a positive stroop-exact
 * amount is payable; anything else never reaches the policy gate.
 * (The gate stays the backstop for allowlist/caps — this check is
 * about paying the thing that was actually quoted.)
 *
 * Live buyers pass `expect` ({network, vault}): the quote must also
 * name the network about to be paid on and the vault about to
 * spend — a mainnet quote settled on testnet, or a quote for some
 * other vault, is not payable however well-formed the rest is
 * (demo/x402-merchant.js). Offline quotes carry neither field, so
 * omitting `expect` keeps the quickstart discipline unchanged.
 */
export function selectQuote(body, expect = {}) {
  const accepts = Array.isArray(body?.accepts) ? body.accepts : [];
  for (const q of accepts) {
    if (!q || q.scheme !== "tollgate-vault" || q.asset !== "XLM") continue;
    if (expect.network !== undefined && q.network !== expect.network) continue;
    if (expect.vault !== undefined && q.vault !== expect.vault) continue;
    if (typeof q.payTo !== "string" || !q.payTo) continue;
    try { if (toStroops(q.amount) <= 0n) continue; }
    catch { continue; }
    return q;
  }
  return null;
}

export function createAgent({ base, policyGate, log = () => {} }) {
  const pending = shadowPollution([]);   // #15 queue: owner decides, agent moves on
  const journal = shadowPollution([]);   // every attempt, for the summary/tests
  const buy = shadowPollution(async function buy(path, { fallbackPath } = {}) {
    const quoteRes = await fetch(`${base}${path}`);
    if (quoteRes.status !== 402) throw new Error(`expected 402 for ${path}`);
    // Guard the parsed plain trees: they ride into journal/
    // buy returns, where toJSON pollution hijacked body.
    const quote = selectQuote(guardJsonTree(await quoteRes.json().catch(() => null)));
    if (!quote) {
      log(`QUOTE ${path}: no payable tollgate-vault/XLM quote in the 402; refusing before the gate`);
      journal.push(shadowPollution({ path, outcome: "quote-rejected", code: "INVALID_QUOTE" }));
      return shadowPollution({ status: "refused", path, code: "INVALID_QUOTE" });
    }
    // Journal/pending entries carry only the validated quote
    // fields, built here — never a spread of the merchant's quote
    // object, whose extra fields (a spoofed `path`) would rewrite
    // the buyer's own audit record.
    const entry = { path, payTo: quote.payTo, amount: quote.amount,
                    asset: quote.asset };
    const pay = await policyGate(quote.payTo, quote.amount);
    if (!pay.ok) {
      const { code, fix } = pay.denied;
      log(`DENY ${quote.amount} -> ${quote.payTo} [${code}] fix: ${fix}`);
      journal.push(shadowPollution({ ...entry, outcome: "denied", code }));
      if (code === "MERCHANT_CAP_EXCEEDED" && fallbackPath) {
        log(`  self-correct: falling back to ${fallbackPath}`);
        return buy(fallbackPath);
      }
      if (code === "APPROVAL_REQUIRED") {
        pending.push(shadowPollution({ ...entry }));
        log(`  self-correct: queued for owner approval (request_spend live)`);
        return shadowPollution({ status: "queued", path });
      }
      log(`  self-correct: refusing to pay, moving on`);
      return shadowPollution({ status: "refused", path, code });
    }
    // The payment has left the gate; from here the journal must
    // record it whatever delivery does. A merchant that then
    // 500s, drops the connection, or answers non-JSON has still
    // been paid (live, the spend tx is on-chain and rejecting
    // the proof refunds nothing) — crashing unnamed here, or
    // filing it as not-spent, understates real outflow. Such
    // attempts are "paid-undelivered": money out, delivery
    // unconfirmed, proof kept for reconciliation.
    let res, body;
    try {
      res = await fetch(`${base}${path}`,
        { headers: { "x-payment-proof": pay.proof } });
      body = guardJsonTree(await res.json());
    } catch (e) {
      log(`PAID-UNDELIVERED ${quote.amount} -> ${quote.payTo} for ${path}: ` +
          `delivery unconfirmed (${e.message})`);
      journal.push(shadowPollution({ ...entry, outcome: "paid-undelivered", proof: pay.proof }));
      return shadowPollution({ status: "paid-undelivered", path, proof: pay.proof,
               error: e.message });
    }
    log(`PAID ${quote.amount} -> ${quote.payTo} for ${path}: ${res.status} ${body.data ?? body.error}`);
    if (res.status !== 200) {
      journal.push(shadowPollution({ ...entry, outcome: "paid-undelivered", proof: pay.proof }));
      return shadowPollution({ status: "paid-undelivered", path, body, proof: pay.proof });
    }
    journal.push(shadowPollution({ ...entry, outcome: "paid", proof: pay.proof }));
    return shadowPollution({ status: "ok", path, body, proof: pay.proof });
  });
  return shadowPollution({ buy, pending, journal });
}

/** Offline policy gate backed by the contract-parity simulator. */
export function offlinePolicyGate(policy = QUICKSTART_POLICY,
                                  ledger = createPaymentLedger()) {
  const history = []; // allowed spends only; denials persist nothing
  let atLedger = policy.startLedger;
  const gate = shadowPollution(async (to, amount) => {
    const attempt = { to, amount, ledger: atLedger++ };
    const verdict = simulate(policy, [...history, attempt]).verdicts.at(-1);
    if (!verdict.allowed)
      return shadowPollution({ ok: false, denied: DENIAL_BY_CODE[verdict.code] });
    history.push(attempt);
    // Record the payment; the proof stands in for the on-chain
    // spend tx hash the merchant then verifies (single-use there).
    return shadowPollution({ ok: true, proof: ledger.record({ to, amount }) });
  });
  gate.ledger = ledger; // wire the merchant to the same "chain"
  return gate;
}

export async function runQuickstart({ log = console.log } = {}) {
  const gate = offlinePolicyGate();
  const server = createMerchant(gate.ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const agent = createAgent({ base, policyGate: gate, log });
    log("Owner policy: 5/day, per-tx cap 0.5, approval above 0.3, data API sub-capped 0.5\n");
    await agent.buy("/data");                            // 0.25 lands
    await agent.buy("/data");                            // 0.25 lands (sub-budget now full)
    await agent.buy("/data", { fallbackPath: "/search" }); // #14 -> backup merchant 0.1
    await agent.buy("/report");                          // #15 -> owner queue
    await agent.buy("/deal");                            // #6  -> refused
    // Spent counts every payment that left the gate, delivered
    // or not — paid-undelivered money is still out.
    const spent = agent.journal
      .filter((j) => j.outcome === "paid" || j.outcome === "paid-undelivered")
      .reduce((a, j) => a + toStroops(j.amount), 0n);
    const summary = guardJsonTree({
      paid: agent.journal.filter((j) => j.outcome === "paid").length,
      undelivered: agent.journal
        .filter((j) => j.outcome === "paid-undelivered").length,
      denied: agent.journal.filter((j) => j.outcome === "denied")
        .map((j) => j.code),
      queued: agent.pending.length,
      spent: fromStroops(spent),
    });
    log(`\n=> ${summary.paid} resources bought, spent ${summary.spent} of the 5/day window; ` +
        `denials handled ${JSON.stringify(summary.denied)}; ` +
        `${summary.queued} purchase waiting on the owner. ` +
        `Worst case was never the vault balance — it is the window budget.`);
    return shadowPollution({ agent, summary, base, server });
  } catch (e) {
    server.close();
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  guardNoArgs("usage: npm run quickstart  (no arguments; offline " +
    "buyer loop, no keys, localhost only)");
  const { server } = await runQuickstart();
  server.close();
}
