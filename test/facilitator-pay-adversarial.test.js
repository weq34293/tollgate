// Adversarial audit of payViaFacilitator (2026-12-18): malformed
// inputs, malformed/hostile facilitator responses, policy flipping
// between verify and settle. Invariants under test:
//  - ok:true only on a definitive 2xx settle success with a tx hash
//  - a settle whose outcome cannot be known is flagged
//    outcomeUnknown (blind retry would double-pay: every call signs
//    a fresh auth nonce), never reported as a clean failure
//  - policy refusals always carry a typed {code,message,fix} denial
//  - facilitator refusals always carry a non-empty string reason
//  - the apiKey is never returned, even if the facilitator echoes it
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { payViaFacilitator, buildFacilitatorPayment } from "../src/facilitator.js";

const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const DENIED = {
  errorCode: 14,
  code: "MERCHANT_CAP_EXCEEDED",
  message: "merchant sub-budget for this window exceeded",
  fix: "pay a different merchant, spend less, or wait for the window to roll",
};
const URL_ = "https://facilitator.example";

function payment(over = {}) {
  return {
    vaultId: VAULT,
    tokenId: TOKEN,
    payTo: StellarSdk.Keypair.random().publicKey(),
    amountStroops: 5_000_000n,
    agentKeypair: StellarSdk.Keypair.random(),
    currentLedger: 6_000_000,
    ...over,
  };
}

// Per-route raw responses: {status, text} or {throw: err}.
function fakeRaw(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    const route = url.endsWith("/verify") ? "/verify" : "/settle";
    calls.push(route);
    const r = routes[route];
    if (r.throw) throw r.throw;
    return { status: r.status ?? 200, text: async () => r.text };
  };
  return { calls, fetchImpl };
}
const json = (body, status = 200) => ({ status, text: JSON.stringify(body) });
const VERIFY_OK = json({ isValid: true });
const SETTLE_OK = json({ success: true, transaction: "abc123" });
const okCheck = async () => ({ ok: true });

test("settle success:false with a transaction field is NOT settled", async () => {
  const { fetchImpl } = fakeRaw({
    "/verify": VERIFY_OK,
    "/settle": json({ success: false, transaction: "deadbeef", errorReason: "tx_failed" }),
  });
  const r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "settle");
  assert.equal(r.reason, "tx_failed");
  assert.notEqual(r.outcomeUnknown, true);
});

test("settle success:true without a tx hash is outcome-unknown, not settled", async () => {
  for (const body of [
    { success: true },
    { success: true, transaction: "" },
    { success: true, transaction: 12345 },
    { success: true, transaction: null },
  ]) {
    const { fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": json(body) });
    const r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl });
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(r.stage, "settle");
    assert.equal(r.outcomeUnknown, true, JSON.stringify(body));
    assert.equal(typeof r.reason, "string");
    assert.ok(r.reason.length > 0);
  }
});

test("settle transport error: outcome-unknown result, does not throw", async () => {
  const { fetchImpl } = fakeRaw({
    "/verify": VERIFY_OK,
    "/settle": { throw: new Error("socket hang up") },
  });
  const r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "settle");
  assert.equal(r.outcomeUnknown, true);
  assert.match(r.reason, /socket hang up/);
  assert.ok(r.verify, "verify response preserved for reconciliation");
});

test("settle non-JSON / missing success field: outcome-unknown", async () => {
  for (const settle of [
    { status: 502, text: "<html>bad gateway</html>" },
    json({}),
    json(null),
    json("ok"),
    json({ transaction: "abc123" }), // no success flag: not definitive
  ]) {
    const { fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": settle });
    const r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl });
    assert.equal(r.ok, false, settle.text);
    assert.equal(r.outcomeUnknown, true, settle.text);
  }
});

test("non-2xx with success-looking body is not trusted", async () => {
  // verify 500 claiming isValid: must not proceed to settle
  let f = fakeRaw({ "/verify": json({ isValid: true }, 500), "/settle": SETTLE_OK });
  let r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl: f.fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "verify");
  assert.deepEqual(f.calls, ["/verify"]);
  // settle 500 claiming success: outcome unknown, not settled
  f = fakeRaw({ "/verify": VERIFY_OK, "/settle": json({ success: true, transaction: "abc" }, 500) });
  r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl: f.fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.outcomeUnknown, true);
});

test("facilitator reason is always a non-empty string", async () => {
  for (const body of [
    { isValid: false, invalidReason: { code: 7 } },
    { isValid: false, invalidReason: "" },
    { isValid: false, error: ["boom"] },
    { isValid: "true" },
    {},
    null,
  ]) {
    const { fetchImpl } = fakeRaw({ "/verify": json(body), "/settle": SETTLE_OK });
    const r = await payViaFacilitator({ payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl });
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(typeof r.reason, "string", JSON.stringify(body));
    assert.ok(r.reason.length > 0, JSON.stringify(body));
  }
});

test("apiKey echoed by facilitator is redacted from result", async () => {
  const key = "sk-secret-key-123";
  const { fetchImpl } = fakeRaw({
    "/verify": { status: 200, text: `echo Authorization: Bearer ${key}` },
    "/settle": SETTLE_OK,
  });
  const r = await payViaFacilitator({
    payment: payment(), check: okCheck, facilitatorUrl: URL_, apiKey: key, fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.ok(!JSON.stringify(r).includes(key), "apiKey leaked in result");
});

test("malformed check() results fail closed with typed denial", async () => {
  for (const ret of [undefined, null, {}, { ok: "yes" }, { ok: false }, { ok: false, denied: "nope" }]) {
    const { calls, fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": SETTLE_OK });
    const r = await payViaFacilitator({
      payment: payment(), check: async () => ret, facilitatorUrl: URL_, fetchImpl,
    });
    assert.equal(r.ok, false, JSON.stringify(ret));
    assert.equal(r.stage, "preflight");
    assert.equal(typeof r.denied.code, "string");
    assert.equal(typeof r.denied.message, "string");
    assert.equal(typeof r.denied.fix, "string");
    assert.deepEqual(calls, [], "facilitator must not be contacted");
  }
});

test("malformed check() at re-check also fails closed, no settle", async () => {
  let n = 0;
  const { calls, fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": SETTLE_OK });
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => (++n === 1 ? { ok: true } : undefined),
    facilitatorUrl: URL_, fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "pre-settle");
  assert.equal(typeof r.denied.code, "string");
  assert.deepEqual(calls, ["/verify"]);
});

test("invalid inputs rejected before the policy check runs", async () => {
  const cases = [
    { payment: payment({ amountStroops: -5n }) },
    { payment: payment({ amountStroops: 0n }) },
    { payment: payment({ amountStroops: 5000000 }) }, // Number, not BigInt
    { payment: payment({ amountStroops: 1n << 200n }) }, // beyond i128
    { payment: payment(), facilitatorUrl: undefined },
    { payment: payment(), facilitatorUrl: "" },
    { payment: payment(), check: { not: "a function" } },
  ];
  for (const c of cases) {
    let checks = 0;
    const { calls, fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": SETTLE_OK });
    await assert.rejects(
      payViaFacilitator({
        facilitatorUrl: URL_,
        check: async () => { checks++; return { ok: true }; },
        fetchImpl,
        ...c,
      }),
    );
    assert.equal(checks, 0, "check ran before input validation");
    assert.deepEqual(calls, []);
  }
});

test("non-testnet network rejected instead of silently testnet-signed", () => {
  assert.throws(
    () => buildFacilitatorPayment(payment({ network: "stellar:pubnet" })),
    /testnet/,
  );
});

test("check() receives the payment payee/amount it must gate", async () => {
  const p = payment();
  const seen = [];
  const { fetchImpl } = fakeRaw({ "/verify": VERIFY_OK, "/settle": SETTLE_OK });
  const r = await payViaFacilitator({
    payment: p,
    check: async (arg) => { seen.push(arg); return { ok: true }; },
    facilitatorUrl: URL_, fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 2);
  for (const arg of seen) {
    assert.equal(arg.to, p.payTo);
    assert.equal(arg.amountStroops, p.amountStroops);
  }
});

// Seeded fuzz over hostile facilitator bodies: invariants only.
test("seeded fuzz: hostile facilitator bodies never fake a settlement", async () => {
  let seed = 0x5eed1234;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const junk = [true, false, "true", 1, 0, null, "", "abc123", {}, [], { x: 1 }, undefined];
  for (let i = 0; i < 300; i++) {
    const vBody = { isValid: pick(junk), invalidReason: pick(junk), error: pick(junk) };
    const sBody = { success: pick(junk), transaction: pick(junk), errorReason: pick(junk) };
    const vStatus = pick([200, 200, 200, 400, 500]);
    const sStatus = pick([200, 200, 200, 400, 502]);
    const { fetchImpl } = fakeRaw({
      "/verify": json(vBody, vStatus),
      "/settle": json(sBody, sStatus),
    });
    const r = await payViaFacilitator({
      payment: payment(), check: okCheck, facilitatorUrl: URL_, fetchImpl,
    });
    if (r.ok) {
      assert.equal(vStatus, 200);
      assert.equal(vBody.isValid, true);
      assert.equal(sStatus, 200);
      assert.equal(sBody.success, true);
      assert.equal(typeof r.transaction, "string");
      assert.ok(r.transaction.length > 0);
    } else {
      assert.ok(["preflight", "verify", "pre-settle", "settle"].includes(r.stage));
      if (r.stage === "verify" || r.stage === "settle") {
        assert.equal(typeof r.reason, "string", `iter ${i}`);
        assert.ok(r.reason.length > 0, `iter ${i}`);
      }
      // A settle that is not a definitive success:false must be
      // flagged unknown whenever settle was actually attempted.
      if (r.stage === "settle" && !(sStatus >= 200 && sStatus < 300 && sBody.success === false)) {
        assert.equal(r.outcomeUnknown, true, `iter ${i}: ${JSON.stringify(sBody)} @${sStatus}`);
      }
    }
  }
});
