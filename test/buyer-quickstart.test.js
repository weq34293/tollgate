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
