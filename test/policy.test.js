import { test } from "node:test";
import assert from "node:assert";
import { createPolicy, evaluate, revoke } from "../src/policy.js";
const P = createPolicy({ id: "p1", owner: "GOWNER", agent: "GAGENT", dailyBudget: 10, perTxCap: 2, allowlist: ["GMERCHANT"], velocityPerHour: 3 });
const now = new Date("2026-12-13T12:00:00Z");
test("allows within limits", () => assert.equal(evaluate(P, [], { to: "GMERCHANT", amount: 1 }, now).allowed, true));
test("denies over per-tx cap", () => assert.match(evaluate(P, [], { to: "GMERCHANT", amount: 3 }, now).reason, /cap/));
test("denies non-allowlisted merchant", () => assert.match(evaluate(P, [], { to: "GSTRANGER", amount: 1 }, now).reason, /allowlist/));
test("denies over daily budget", () => {
  const spends = [{ policyId: "p1", to: "GMERCHANT", amount: 9.5, at: now.toISOString() }];
  assert.match(evaluate(P, spends, { to: "GMERCHANT", amount: 1 }, now).reason, /daily/);
});
test("yesterday does not count", () => {
  const spends = [{ policyId: "p1", to: "GMERCHANT", amount: 10, at: "2026-12-12T12:00:00Z" }];
  assert.equal(evaluate(P, spends, { to: "GMERCHANT", amount: 1 }, now).allowed, true);
});
test("velocity limit", () => {
  const spends = [0,1,2].map(() => ({ policyId: "p1", to: "GMERCHANT", amount: 0.1, at: now.toISOString() }));
  assert.match(evaluate(P, spends, { to: "GMERCHANT", amount: 0.1 }, now).reason, /velocity/);
});
test("revoked and expired deny", () => {
  assert.equal(evaluate(revoke(P), [], { to: "GMERCHANT", amount: 1 }, now).allowed, false);
  const E = createPolicy({ id: "p2", owner: "GOWNER2", agent: "GAGENT2", dailyBudget: 1, perTxCap: 1, expiresAt: "2026-12-01T00:00:00Z" });
  assert.equal(evaluate(E, [], { to: "GX", amount: 0.5 }, now).allowed, false);
});
test("empty allowlist denies everyone (default-deny)", () => {
  const E = createPolicy({ id: "p3", owner: "GOWNER2", agent: "GAGENT2", dailyBudget: 10, perTxCap: 2 });
  assert.match(evaluate(E, [], { to: "GMERCHANT", amount: 1 }, now).reason, /default-deny/);
});
test("createPolicy rejects owner == agent (self-dealing)", () => {
  assert.throws(
    () => createPolicy({ id: "px", owner: "GSAME", agent: "GSAME", dailyBudget: 10, perTxCap: 2 }),
    /self-dealing/);
});
test("evaluate denies paying agent or owner even if allowlisted", () => {
  const Q = createPolicy({ id: "p4", owner: "GOWNER", agent: "GAGENT", dailyBudget: 10, perTxCap: 2,
                           allowlist: ["GMERCHANT", "GAGENT", "GOWNER"] });
  assert.match(evaluate(Q, [], { to: "GAGENT", amount: 1 }, now).reason, /self-dealing.*itself/);
  assert.match(evaluate(Q, [], { to: "GOWNER", amount: 1 }, now).reason, /self-dealing.*owner/);
  assert.equal(evaluate(Q, [], { to: "GMERCHANT", amount: 1 }, now).allowed, true);
});
test("approval threshold: at/below auto, above needs owner (checked last)", () => {
  const Q = createPolicy({ id: "p5", owner: "GOWNER", agent: "GAGENT", dailyBudget: 10, perTxCap: 2.5,
                           allowlist: ["GMERCHANT"], approvalThreshold: 1 });
  assert.equal(evaluate(Q, [], { to: "GMERCHANT", amount: 1 }, now).allowed, true);
  const over = evaluate(Q, [], { to: "GMERCHANT", amount: 2 }, now);
  assert.equal(over.allowed, false);
  assert.equal(over.code, "APPROVAL_REQUIRED");
  assert.match(over.reason, /request_spend/);
  // Stranger over threshold is allowlist-denied first, never approval.
  assert.match(evaluate(Q, [], { to: "GSTRANGER", amount: 2 }, now).reason, /allowlist/);
  // Threshold 0/null disables: legacy auto behavior.
  const off = createPolicy({ id: "p6", owner: "GOWNER", agent: "GAGENT", dailyBudget: 10, perTxCap: 2.5,
                             allowlist: ["GMERCHANT"], approvalThreshold: 0 });
  assert.equal(evaluate(off, [], { to: "GMERCHANT", amount: 2.5 }, now).allowed, true);
  assert.throws(() => createPolicy({ id: "p7", owner: "GO", agent: "GA", dailyBudget: 10, perTxCap: 2,
                                     approvalThreshold: -1 }), /approvalThreshold/);
});
