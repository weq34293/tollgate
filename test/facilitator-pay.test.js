import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { payViaFacilitator } from "../src/facilitator.js";

const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const DENIED = {
  errorCode: 14,
  code: "MERCHANT_CAP_EXCEEDED",
  message: "merchant sub-budget for this window exceeded",
  fix: "pay a different merchant, spend less, or wait for the window to roll",
};

function payment() {
  return {
    vaultId: VAULT,
    tokenId: TOKEN,
    payTo: StellarSdk.Keypair.random().publicKey(),
    amountStroops: 5_000_000n,
    agentKeypair: StellarSdk.Keypair.random(),
    currentLedger: 6_000_000,
  };
}

// Fake facilitator: records routes in order, answers per-route bodies.
function fakeFacilitator(bodies) {
  const calls = [];
  const fetchImpl = async (url) => {
    const route = url.endsWith("/verify") ? "/verify" : "/settle";
    calls.push(route);
    return { status: 200, text: async () => JSON.stringify(bodies[route]) };
  };
  return { calls, fetchImpl };
}

const OK_BODIES = {
  "/verify": { isValid: true },
  "/settle": { success: true, transaction: "abc123" },
};

test("preflight denial: typed, facilitator never contacted", async () => {
  const { calls, fetchImpl } = fakeFacilitator(OK_BODIES);
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => ({ ok: false, denied: DENIED }),
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "preflight");
  assert.deepEqual(r.denied, DENIED);
  assert.deepEqual(calls, []);
});

test("verify rejection: no settle attempted, reason surfaced", async () => {
  const { calls, fetchImpl } = fakeFacilitator({
    "/verify": { isValid: false, invalidReason: "expired" },
    "/settle": OK_BODIES["/settle"],
  });
  let checks = 0;
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => {
      checks++;
      return { ok: true };
    },
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "verify");
  assert.equal(r.reason, "expired");
  assert.deepEqual(calls, ["/verify"]);
  assert.equal(checks, 1);
});

test("verify/settle race: policy change caught at re-check, no settle sent", async () => {
  const { calls, fetchImpl } = fakeFacilitator(OK_BODIES);
  let checks = 0;
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () =>
      ++checks === 1 ? { ok: true } : { ok: false, denied: DENIED },
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "pre-settle");
  assert.deepEqual(r.denied, DENIED);
  assert.deepEqual(calls, ["/verify"]);
  assert.equal(checks, 2);
});

test("happy path: check -> verify -> re-check -> settle, in order", async () => {
  const order = [];
  const fetchImpl = async (url) => {
    const route = url.endsWith("/verify") ? "/verify" : "/settle";
    order.push(route);
    return { status: 200, text: async () => JSON.stringify(OK_BODIES[route]) };
  };
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => {
      order.push("check");
      return { ok: true };
    },
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.stage, "settled");
  assert.equal(r.transaction, "abc123");
  assert.deepEqual(order, ["check", "/verify", "check", "/settle"]);
});

test("settle rejection maps to stage settle with facilitator reason", async () => {
  const { fetchImpl } = fakeFacilitator({
    "/verify": { isValid: true },
    "/settle": { success: false, errorReason: "insufficient_funds" },
  });
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => ({ ok: true }),
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "settle");
  assert.equal(r.reason, "insufficient_funds");
});

test("no check supplied: both gates skipped, payment still settles", async () => {
  const { calls, fetchImpl } = fakeFacilitator(OK_BODIES);
  const r = await payViaFacilitator({
    payment: payment(),
    facilitatorUrl: "https://facilitator.example",
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ["/verify", "/settle"]);
});

test("plaintext http facilitatorUrl is refused before the policy check runs", async () => {
  let checks = 0;
  await assert.rejects(
    payViaFacilitator({
      payment: payment(),
      check: async () => { checks++; return { ok: true }; },
      facilitatorUrl: "http://facilitator.example",
      apiKey: "secret-key",
      fetchImpl: async () => { throw new Error("must not be called"); },
    }),
    /https/,
  );
  assert.equal(checks, 0);
});
