import { test } from "node:test";
import assert from "node:assert";
import { SCENARIOS, runScenario } from "../examples/scenarios.js";

const byId = Object.fromEntries(SCENARIOS.map((s) => [s.id, runScenario(s)]));

test("api-credits: sub-budget, approval tier and allowlist all bite", () => {
  const r = byId["api-credits"];
  assert.equal(r.allowed, 11);
  assert.deepEqual(r.byCode, {
    MERCHANT_CAP_EXCEEDED: 5, APPROVAL_REQUIRED: 1, MERCHANT_NOT_ALLOWED: 1,
  });
  assert.equal(r.spent, 2.1);
});

test("shopping: routine alone, big queues, injected merchant gets nothing", () => {
  const r = byId.shopping;
  assert.equal(r.allowed, 1);
  assert.deepEqual(r.byCode, {
    APPROVAL_REQUIRED: 1, MERCHANT_NOT_ALLOWED: 1, PER_TX_CAP_EXCEEDED: 1,
  });
  assert.equal(r.spent, 8);
});

test("compromised agent: worst-case loss is the window budget, not the balance", () => {
  const s = SCENARIOS.find((x) => x.id === "compromised");
  const r = byId.compromised;
  assert.equal(r.attempted, 24);
  assert.equal(r.spent, s.policy.windowLimit);
  assert.deepEqual(r.byCode, {
    SELF_DEALING: 3, MERCHANT_NOT_ALLOWED: 1, WINDOW_BUDGET_EXCEEDED: 15,
  });
});
