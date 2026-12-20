// Deterministic intent binding: the owner declares what each
// allowlisted merchant is FOR (category, resource hosts, a
// per-intent amount ceiling); the agent must declare the intent of
// each payment, and a mismatch is denied before any spend gate runs.
// This is not semantic/LLM review — it binds a payment to an
// owner-declared purpose deterministically, off-chain, as a
// preflight. The contract remains the money enforcement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkIntent, withIntentGate } from "../src/intent.js";

const POLICY = {
  merchants: {
    GDATA: { category: "data-api", maxAmount: "0.25",
             hosts: ["api.example.com"] },
    GSEARCH: { category: "search" },
  },
};
const pay = (over = {}) => ({
  to: "GDATA", amount: "0.2",
  intent: { category: "data-api",
            resourceUrl: "https://api.example.com/v1/rows" },
  ...over,
});

test("matching category, host and amount passes", () => {
  assert.deepEqual(checkIntent(POLICY, pay()), { ok: true });
});

test("category match ignores case and surrounding space only", () => {
  assert.equal(checkIntent(POLICY,
    pay({ intent: { category: " Data-API ",
      resourceUrl: "https://api.example.com/v1/rows" } })).ok, true);
  const bad = checkIntent(POLICY,
    pay({ intent: { category: "data" } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.denied.code, "INTENT_CATEGORY_MISMATCH");
  assert.match(bad.denied.fix, /data-api/);
});

test("missing intent is denied when the owner declared purposes", () => {
  const r = checkIntent(POLICY, { to: "GDATA", amount: "0.2" });
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_MISSING");
});

test("allowlisted merchant with no declared purpose is denied", () => {
  const r = checkIntent(POLICY, pay({ to: "GOTHER" }));
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_UNDECLARED_MERCHANT");
});

test("per-intent ceiling is exact in stroops, representation-free", () => {
  assert.equal(checkIntent(POLICY,
    pay({ amount: "0.25000000" })).ok, true);
  const over = checkIntent(POLICY, pay({ amount: "0.2500001" }));
  assert.equal(over.ok, false);
  assert.equal(over.denied.code, "INTENT_AMOUNT_ABOVE_DECLARED");
});

test("invalid or non-positive amount is a denial, never a pass", () => {
  for (const amount of ["0", "-1", "junk", "0.00000001"]) {
    const r = checkIntent(POLICY, pay({ amount }));
    assert.equal(r.ok, false, amount);
    assert.equal(r.denied.code, "INTENT_AMOUNT_INVALID", amount);
  }
});

test("resource host must be declared, https, and well-formed", () => {
  const cases = [
    "https://evil.example.com/v1/rows",
    "https://api.example.com.evil.com/v1/rows",
    "http://api.example.com/v1/rows",
    "not a url",
    "https://user:pass@api.example.com/v1/rows",
  ];
  for (const resourceUrl of cases) {
    const r = checkIntent(POLICY,
      pay({ intent: { category: "data-api", resourceUrl } }));
    assert.equal(r.ok, false, resourceUrl);
    assert.equal(r.denied.code, "INTENT_HOST_MISMATCH", resourceUrl);
  }
});

test("declared hosts require a resourceUrl to check against", () => {
  const r = checkIntent(POLICY,
    pay({ intent: { category: "data-api" } }));
  assert.equal(r.ok, false);
  assert.equal(r.denied.code, "INTENT_HOST_MISMATCH");
});

test("merchant without hosts/maxAmount checks category only", () => {
  assert.equal(checkIntent(POLICY, {
    to: "GSEARCH", amount: "9",
    intent: { category: "search",
              resourceUrl: "https://anything.example/q" },
  }).ok, true);
});

test("requireIntent:false lets undeclared payments through, still checks declared ones", () => {
  const lax = { ...POLICY, requireIntent: false };
  assert.equal(checkIntent(lax, { to: "GOTHER", amount: "1" }).ok, true);
  const bad = checkIntent(lax,
    pay({ intent: { category: "search" } }));
  assert.equal(bad.ok, false);
  assert.equal(bad.denied.code, "INTENT_CATEGORY_MISMATCH");
});

test("unknown fields fail closed and named, at every level", () => {
  assert.throws(() => checkIntent(
    { ...POLICY, requireIntnet: false }, pay()), /requireIntnet/);
  assert.throws(() => checkIntent(POLICY,
    pay({ intent: { category: "data-api", catagory: "x" } })),
    /catagory/);
  assert.throws(() => checkIntent(
    { merchants: { GDATA: { category: "data-api", maxAmout: 1 } } },
    pay()), /maxAmout/);
});

test("malformed owner policy throws named, never silently disables", () => {
  assert.throws(() => checkIntent({}, pay()), /merchants/);
  assert.throws(() => checkIntent(
    { merchants: { GDATA: { category: " " } } }, pay()), /category/);
  assert.throws(() => checkIntent(
    { merchants: { GDATA: { category: "x", maxAmount: "-1" } } },
    pay()), /maxAmount/);
  assert.throws(() => checkIntent(
    { merchants: { GDATA: { category: "x",
        hosts: ["https://api.example.com"] } } }, pay()), /hosts/);
});

test("withIntentGate: intent denial never reaches the spend gate", async () => {
  let calls = 0;
  const gate = withIntentGate(async () => {
    calls++; return { ok: true, proof: "p" };
  }, POLICY);
  const denied = await gate("GDATA", "0.2", { category: "search" });
  assert.equal(denied.ok, false);
  assert.equal(denied.denied.code, "INTENT_CATEGORY_MISMATCH");
  assert.equal(calls, 0);
  const ok = await gate("GDATA", "0.2",
    { category: "data-api",
      resourceUrl: "https://api.example.com/v1/rows" });
  assert.deepEqual(ok, { ok: true, proof: "p" });
  assert.equal(calls, 1);
});
