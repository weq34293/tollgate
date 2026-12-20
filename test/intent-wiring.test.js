// Intent binding wired into the real buyer paths: payViaFacilitator
// and VaultClient. Owner optionally wires an intentPolicy; the agent
// declares intent per payment; a mismatch is a typed INTENT_* denial
// before any policy-check RPC, facilitator call, or chain call.
// No intentPolicy + no intent = byte-for-byte the old behavior.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { payViaFacilitator } from "../src/facilitator.js";
import { VaultClient } from "../src/vault.js";
import { checkIntent } from "../src/intent.js";

const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const MERCHANT = StellarSdk.Keypair.random().publicKey();

const POLICY = {
  merchants: {
    [MERCHANT]: {
      category: "data-api",
      maxAmount: "0.5",
      hosts: ["api.example.com"],
    },
  },
};

function payment(over = {}) {
  return {
    vaultId: VAULT,
    tokenId: TOKEN,
    payTo: MERCHANT,
    amountStroops: 5_000_000n, // exactly the 0.5 ceiling
    agentKeypair: StellarSdk.Keypair.random(),
    currentLedger: 6_000_000,
    resource: {
      url: "https://api.example.com/v1/quote",
      description: "quote",
      mimeType: "application/json",
    },
    ...over,
  };
}

function fakeFacilitator() {
  const calls = [];
  const fetchImpl = async (url) => {
    const route = url.endsWith("/verify") ? "/verify" : "/settle";
    calls.push(route);
    const body = route === "/verify"
      ? { isValid: true }
      : { success: true, transaction: "abc123" };
    return { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetchImpl };
}

const URL_OK = "https://facilitator.example";

test("payViaFacilitator: category mismatch denied at intent stage, check+facilitator never called", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  let checks = 0;
  const r = await payViaFacilitator({
    payment: payment(),
    check: async () => { checks++; return { ok: true }; },
    facilitatorUrl: URL_OK,
    fetchImpl,
    intentPolicy: POLICY,
    intent: { category: "shopping" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "intent");
  assert.equal(r.denied.code, "INTENT_CATEGORY_MISMATCH");
  assert.equal(typeof r.denied.fix, "string");
  assert.equal(checks, 0);
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: policy wired but no intent declared -> INTENT_MISSING, nothing contacted", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  const r = await payViaFacilitator({
    payment: payment(),
    facilitatorUrl: URL_OK,
    fetchImpl,
    intentPolicy: POLICY,
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "intent");
  assert.equal(r.denied.code, "INTENT_MISSING");
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: matching intent settles; resourceUrl defaults from payment.resource.url", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  const r = await payViaFacilitator({
    payment: payment(),
    facilitatorUrl: URL_OK,
    fetchImpl,
    intentPolicy: POLICY,
    intent: { category: "data-api" }, // host checked against resource.url
  });
  assert.equal(r.ok, true);
  assert.equal(r.stage, "settled");
  assert.deepEqual(calls, ["/verify", "/settle"]);
});

test("payViaFacilitator: lookalike resource host in the quote denied before verify", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  const r = await payViaFacilitator({
    payment: payment({
      resource: {
        url: "https://api.example.com.evil.com/v1/quote",
        description: "quote",
        mimeType: "application/json",
      },
    }),
    facilitatorUrl: URL_OK,
    fetchImpl,
    intentPolicy: POLICY,
    intent: { category: "data-api" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "intent");
  assert.equal(r.denied.code, "INTENT_HOST_MISMATCH");
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: 1 stroop above declared ceiling denied (exact stroops)", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  const r = await payViaFacilitator({
    payment: payment({ amountStroops: 5_000_001n }),
    facilitatorUrl: URL_OK,
    fetchImpl,
    intentPolicy: POLICY,
    intent: { category: "data-api" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_AMOUNT_ABOVE_DECLARED");
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: malformed intentPolicy throws named before check/fetch", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  let checks = 0;
  await assert.rejects(
    payViaFacilitator({
      payment: payment(),
      check: async () => { checks++; return { ok: true }; },
      facilitatorUrl: URL_OK,
      fetchImpl,
      intentPolicy: { merchants: { [MERCHANT]: { category: "" } } },
      intent: { category: "data-api" },
    }),
    /intentPolicy\.merchants\..*\.category/);
  assert.equal(checks, 0);
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: intent without intentPolicy throws named (never silently ignored)", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  await assert.rejects(
    payViaFacilitator({
      payment: payment(),
      facilitatorUrl: URL_OK,
      fetchImpl,
      intent: { category: "data-api" },
    }),
    /intent.*intentPolicy/);
  assert.deepEqual(calls, []);
});

test("payViaFacilitator: no intent fields = old behavior, settles", async () => {
  const { calls, fetchImpl } = fakeFacilitator();
  const r = await payViaFacilitator({
    payment: payment(),
    facilitatorUrl: URL_OK,
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ["/verify", "/settle"]);
});

function vault(over = {}) {
  return new VaultClient({
    contractId: VAULT,
    agentKeypair: StellarSdk.Keypair.random(),
    ...over,
  });
}

test("VaultClient: malformed intentPolicy throws named at wiring (constructor)", () => {
  assert.throws(
    () => vault({ intentPolicy: { merchants: { [MERCHANT]: { category: "x", hosts: ["https://api.example.com"] } } } }),
    /hosts/);
});

test("VaultClient.spend: category mismatch returns typed denial, no chain call", async () => {
  const r = await vault({ intentPolicy: POLICY }).spend({
    to: MERCHANT,
    amountXlm: "0.1",
    intent: { category: "shopping", resourceUrl: "https://api.example.com/v1" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_CATEGORY_MISMATCH");
});

test("VaultClient.checkSpend: policy wired, intent missing -> INTENT_MISSING before RPC", async () => {
  const r = await vault({ intentPolicy: POLICY }).checkSpend({
    to: MERCHANT,
    amountXlm: "0.1",
  });
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_MISSING");
});

test("VaultClient.requestSpend: undeclared merchant denied before chain call", async () => {
  const other = StellarSdk.Keypair.random().publicKey();
  const r = await vault({ intentPolicy: POLICY }).requestSpend({
    to: other,
    amountXlm: "0.1",
    intent: { category: "data-api" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_UNDECLARED_MERCHANT");
});

test("VaultClient.spend: intent without intentPolicy throws named", async () => {
  await assert.rejects(
    vault().spend({
      to: MERCHANT,
      amountXlm: "0.1",
      intent: { category: "data-api" },
    }),
    /intent.*intentPolicy/);
});

test("checkIntent: amountStroops bigint accepted; both amount forms throw; non-bigint denied", () => {
  const ok = checkIntent(POLICY, {
    to: MERCHANT,
    amountStroops: 5_000_000n,
    intent: { category: "data-api", resourceUrl: "https://api.example.com/v1" },
  });
  assert.deepEqual(ok, { ok: true });
  assert.throws(
    () => checkIntent(POLICY, {
      to: MERCHANT, amount: "0.5", amountStroops: 5_000_000n,
      intent: { category: "data-api" },
    }),
    /amount/);
  const bad = checkIntent(POLICY, {
    to: MERCHANT, amountStroops: 5000000,
    intent: { category: "data-api" },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.denied.code, "INTENT_AMOUNT_INVALID");
});
