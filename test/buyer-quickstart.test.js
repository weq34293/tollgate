// Buyer quickstart: the offline 402 -> policy gate -> typed-denial
// self-correction loop a judge (or a real buyer) runs with no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  runQuickstart, createMerchant, createAgent, offlinePolicyGate,
} from "../examples/buyer-quickstart.js";

test("quickstart: pays inside policy, self-corrects on #14/#15/#6", async () => {
  const lines = [];
  const { agent, summary, server } = await runQuickstart({ log: (s) => lines.push(s) });
  try {
    assert.equal(summary.paid, 3);            // /data x2 + fallback /search
    assert.equal(summary.spent, "0.6");       // 0.25 + 0.25 + 0.1
    assert.deepEqual(summary.denied,
      ["MERCHANT_CAP_EXCEEDED", "APPROVAL_REQUIRED", "MERCHANT_NOT_ALLOWED"]);
    assert.equal(summary.queued, 1);
    assert.deepEqual(agent.pending.map((p) => [p.path, p.amount]), [["/report", "0.4"]]);
    // The refused stranger and the queued report were never paid.
    assert.ok(!agent.journal.some((j) => j.outcome === "paid" && j.payTo === "GUNKNOWN_API"));
    assert.ok(lines.some((l) => l.includes("falling back to /search")));
  } finally { server.close(); }
});

test("quickstart merchant: payment proof is single-use", async () => {
  const gate = offlinePolicyGate();
  const server = createMerchant(gate.ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const agent = createAgent({ base, policyGate: gate });
    const first = await agent.buy("/data");
    assert.equal(first.status, "ok");
    const replay = await fetch(`${base}/data`,
      { headers: { "x-payment-proof": first.proof } });
    assert.equal(replay.status, 402);
    assert.match((await replay.json()).error, /already redeemed/);
  } finally { server.close(); }
});

test("offline gate returns the live client's typed denial shape", async () => {
  const gate = offlinePolicyGate();
  const denied = await gate("GUNKNOWN_API", "0.1");
  assert.equal(denied.ok, false);
  assert.equal(denied.denied.errorCode, 6);
  assert.equal(denied.denied.code, "MERCHANT_NOT_ALLOWED");
  assert.match(denied.denied.fix, /allowlisted/);
  const ok = await gate("GDATA_API", "0.25");
  assert.equal(ok.ok, true);
  assert.match(ok.proof, /^[0-9a-f]{64}$/);
});

test("quickstart merchant: forged, predictable and cross-resource proofs are rejected", async () => {
  const gate = offlinePolicyGate();
  const server = createMerchant(gate.ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, proof) =>
    fetch(`${base}${path}`, { headers: { "x-payment-proof": proof } });
  try {
    // No payment at all: an arbitrary header value is not a payment.
    const forged = await get("/data", "forged-no-payment");
    assert.equal(forged.status, 402);
    assert.match((await forged.json()).error, /unknown payment proof/);
    // The old deterministic proof (sha256 of to:amount:nonce) is
    // precomputable by anyone who read the example — also not a payment.
    const predictable = createHash("sha256")
      .update("GDATA_API:0.25:0").digest("hex");
    assert.equal((await get("/data", predictable)).status, 402);
    // A real payment for the cheap resource does not unlock the
    // expensive one (same merchant, different amount) — and the
    // mismatch must not burn the proof for its real resource.
    const pay = await gate("GSEARCH_API", "0.1");
    assert.equal(pay.ok, true);
    const cross = await get("/report", pay.proof);
    assert.equal(cross.status, 402);
    assert.match((await cross.json()).error, /does not match/);
    assert.equal((await get("/search", pay.proof)).status, 200);
    // Amount representation never changes the verdict: 0.250 pays 0.25.
    const pay2 = await gate("GDATA_API", "0.250");
    assert.equal(pay2.ok, true);
    assert.equal((await get("/data", pay2.proof)).status, 200);
  } finally { server.close(); }
});

test("quickstart agent: hostile or malformed 402 quotes never reach the gate", async () => {
  const { createServer } = await import("node:http");
  const good = { scheme: "tollgate-vault", payTo: "GDATA_API",
                 amount: "0.25", asset: "XLM" };
  const cases = [
    // Quoted in another asset: paying the XLM gate amount would pay
    // the wrong asset at the quoted number.
    [{ accepts: [{ ...good, asset: "USDC" }] }, "refused"],
    // A scheme this buyer does not speak is not a payable quote.
    [{ accepts: [{ ...good, scheme: "exact" }] }, "refused"],
    // Malformed 402s refuse typed instead of crashing the agent.
    [{ error: "payment required" }, "refused"],
    [{ accepts: [] }, "refused"],
    [{ accepts: [{ ...good, amount: "abc" }] }, "refused"],
    [{ accepts: [{ ...good, amount: "0" }] }, "refused"],
    [{ accepts: [{ scheme: "tollgate-vault", amount: "0.25", asset: "XLM" }] }, "refused"],
    // Selection, not accepts[0]: skip the incompatible entry, pay the
    // compatible one the merchant also offered.
    [{ accepts: [{ ...good, asset: "FAKE" }, good] }, "ok"],
  ];
  for (const [body, want] of cases) {
    const gate = offlinePolicyGate();
    let gateCalls = 0;
    const spy = async (to, amt) => { gateCalls++; return gate(to, amt); };
    const server = createServer((req, res) => {
      const paid = Boolean(req.headers["x-payment-proof"]);
      res.writeHead(paid ? 200 : 402, { "content-type": "application/json" });
      res.end(JSON.stringify(paid ? { data: "premium dataset" } : body));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const agent = createAgent({
        base: `http://127.0.0.1:${server.address().port}`, policyGate: spy });
      const out = await agent.buy("/data");
      assert.equal(out.status, want, JSON.stringify(body));
      if (want === "refused") {
        assert.equal(out.code, "INVALID_QUOTE", JSON.stringify(body));
        assert.equal(gateCalls, 0, `gate reached for ${JSON.stringify(body)}`);
        assert.ok(agent.journal.some((j) => j.outcome === "quote-rejected"));
      } else {
        assert.equal(gateCalls, 1);
      }
    } finally { server.close(); }
  }
});

// Journal trust: the merchant's quote is untrusted input, and the
// journal is the buyer's audit record. Extra quote fields must not
// rewrite the entry (a spoofed `path` misattributes the payment),
// and a payment that left the gate must be journaled even when
// delivery then fails — otherwise spent understates real outflow.
async function stubMerchant(quoteExtra, onProof) {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    if (!req.headers["x-payment-proof"]) {
      res.writeHead(402, { "content-type": "application/json" });
      return res.end(JSON.stringify({ accepts: [{
        scheme: "tollgate-vault", payTo: "GDATA_API",
        amount: "0.25", asset: "XLM", ...quoteExtra }] }));
    }
    return onProof(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

test("quickstart journal: merchant quote fields cannot rewrite the entry", async () => {
  const server = await stubMerchant(
    { path: "/search", outcome: "denied", proof: "forged" },
    (req, res) => { res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: "x" })); });
  try {
    const agent = createAgent({
      base: `http://127.0.0.1:${server.address().port}`,
      policyGate: offlinePolicyGate() });
    const out = await agent.buy("/data");
    assert.equal(out.status, "ok");
    assert.equal(agent.journal.length, 1);
    assert.equal(agent.journal[0].path, "/data");
    assert.equal(agent.journal[0].outcome, "paid");
    assert.notEqual(agent.journal[0].proof, "forged");
    assert.deepEqual(Object.keys(agent.journal[0]).sort(),
      ["amount", "asset", "outcome", "path", "payTo", "proof"]);
  } finally { server.close(); }
});

test("quickstart journal: non-JSON reply after payment is journaled, not a crash", async () => {
  const server = await stubMerchant({}, (req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>thanks</html>");
  });
  try {
    const agent = createAgent({
      base: `http://127.0.0.1:${server.address().port}`,
      policyGate: offlinePolicyGate() });
    const out = await agent.buy("/data");
    assert.equal(out.status, "paid-undelivered");
    assert.equal(agent.journal.length, 1);
    assert.equal(agent.journal[0].outcome, "paid-undelivered");
    assert.equal(agent.journal[0].amount, "0.25");
    assert.match(agent.journal[0].proof, /^[0-9a-f]{64}$/);
  } finally { server.close(); }
});

test("quickstart journal: merchant 500 after payment counts as paid-undelivered", async () => {
  const server = await stubMerchant({}, (req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "boom" }));
  });
  try {
    const agent = createAgent({
      base: `http://127.0.0.1:${server.address().port}`,
      policyGate: offlinePolicyGate() });
    const out = await agent.buy("/data");
    assert.equal(out.status, "paid-undelivered");
    assert.equal(agent.journal[0].outcome, "paid-undelivered");
  } finally { server.close(); }
});

// Response/method trust (same discipline as dashboard + x402-merchant
// demo): merchant answers must not be MIME-sniffable or cacheable,
// and only GET may quote/redeem — a DELETE carrying a proof must not
// burn the single-use proof (probe: every method quoted, DELETE
// redeemed 200 and the honest GET after it got already-redeemed).
test("quickstart merchant: responses carry nosniff/CSP/no-store + charset", async () => {
  const gate = offlinePolicyGate();
  const server = createMerchant(gate.ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/data", "/nope"]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.headers.get("content-type"),
        "application/json; charset=utf-8", path);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
      assert.match(res.headers.get("content-security-policy") ?? "",
        /default-src 'none'/, path);
      assert.match(res.headers.get("content-security-policy") ?? "",
        /frame-ancestors 'none'/, path);
      assert.equal(res.headers.get("cache-control"), "no-store", path);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer", path);
      await res.text();
    }
  } finally { server.close(); }
});

test("quickstart merchant: only GET quotes/redeems, other methods 405 before burn", async () => {
  const gate = offlinePolicyGate();
  const server = createMerchant(gate.ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const pay = await gate("GDATA_API", "0.25");
    assert.equal(pay.ok, true);
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await fetch(`${base}/data`,
        { method, headers: { "x-payment-proof": pay.proof } });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "GET", method);
      assert.match((await res.json()).error, /method not allowed/, method);
    }
    // The proof survived every refused method: honest GET redeems.
    const ok = await fetch(`${base}/data`,
      { headers: { "x-payment-proof": pay.proof } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data, "premium dataset");
  } finally { server.close(); }
});
