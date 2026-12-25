import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { SCENARIOS, runScenario } from "../examples/scenarios.js";
import { lintPolicy } from "../src/lint.js";

const byId = Object.fromEntries(SCENARIOS.map((s) => [s.id, runScenario(s)]));

// Buyer policy templates (examples/policy-*.json) are the copyable form
// of the scenario policies: same numbers, real-format example/testnet
// addresses in place of the scenario labels. They must lint clean (no
// dead guard, no warning) and never drift from the scenario numbers.
function assertTemplate(file, scenarioId) {
  const tpl = JSON.parse(readFileSync(
    new URL(`../examples/${file}`, import.meta.url), "utf8"));
  const p = SCENARIOS.find((s) => s.id === scenarioId).policy;
  const r = lintPolicy(tpl);
  assert.equal(r.ok, true, `${file}: ${JSON.stringify(r.findings)}`);
  assert.deepEqual(r.findings, [], `${file} must lint with zero findings`);
  for (const k of ["perTxCap", "windowLimit", "approvalThreshold"])
    assert.equal(tpl[k], String(p[k]), `${file} ${k} drifts from scenario`);
  assert.equal(tpl.windowLedgers, p.windowLedgers, `${file} windowLedgers`);
  assert.equal(tpl.maxTxsPerWindow, p.maxTxsPerWindow, `${file} maxTxsPerWindow`);
  assert.equal(tpl.allowlist.length, p.allowlist.length, `${file} allowlist size`);
  assert.deepEqual(Object.values(tpl.merchantCaps ?? {}).sort(),
    Object.values(p.merchantCaps ?? {}).map(String).sort(),
    `${file} merchantCaps drift from scenario`);
}

test("api-credits: sub-budget, approval tier and allowlist all bite", () => {
  const r = byId["api-credits"];
  assert.equal(r.allowed, 11);
  assert.deepEqual(r.byCode, {
    MERCHANT_CAP_EXCEEDED: 5, APPROVAL_REQUIRED: 1, MERCHANT_NOT_ALLOWED: 1,
  });
  assert.equal(r.spent, 2.1);
  assertTemplate("policy-research.json", "api-credits");
});

test("shopping: routine alone, big queues, injected merchant gets nothing", () => {
  const r = byId.shopping;
  assert.equal(r.allowed, 1);
  assert.deepEqual(r.byCode, {
    APPROVAL_REQUIRED: 1, MERCHANT_NOT_ALLOWED: 1, PER_TX_CAP_EXCEEDED: 1,
  });
  assert.equal(r.spent, 8);
  assertTemplate("policy-shopping.json", "shopping");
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
