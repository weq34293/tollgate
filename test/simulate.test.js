import { test } from "node:test";
import assert from "node:assert";
import { simulate } from "../src/simulate.js";
const P = { perTxCap: 2, windowLimit: 5, windowLedgers: 100, maxTxsPerWindow: 3, allowlist: ["GM"], startLedger: 1000 };
test("replays contract check order", () => {
  const r = simulate(P, [
    { to: "GM", amount: 1.5, ledger: 1000 },
    { to: "GM", amount: 3, ledger: 1001 },
    { to: "GX", amount: 0.5, ledger: 1002 },
    { to: "GM", amount: 2, ledger: 1003 },
    { to: "GM", amount: 1.5, ledger: 1004 },
    { to: "GM", amount: 0.1, ledger: 1005 },
  ]);
  assert.equal(r.allowed, 3);
  assert.deepEqual(r.byCode, { PER_TX_CAP_EXCEEDED: 1, MERCHANT_NOT_ALLOWED: 1, WINDOW_BUDGET_EXCEEDED: 1 });
  assert.equal(r.totalSpentStroops, "50000000");
});
test("rolling window decays instead of resetting at the boundary", () => {
  const r = simulate(P, [
    { to: "GM", amount: 2, ledger: 1000 },
    { to: "GM", amount: 2, ledger: 1001 },
    { to: "GM", amount: 2, ledger: 1100 }, // prev 4 XLM still counts in full: denied
    { to: "GM", amount: 2, ledger: 1150 }, // half decayed (eff. 2): allowed
  ]);
  assert.equal(r.allowed, 3);
  assert.equal(r.byCode.WINDOW_BUDGET_EXCEEDED, 1);
});
test("empty allowlist denies all", () => {
  const r = simulate({ ...P, allowlist: [] }, [{ to: "GM", amount: 1, ledger: 1000 }]);
  assert.equal(r.byCode.ALLOWLIST_EMPTY, 1);
});
test("self-dealing denied after cap, before allowlist", () => {
  // Allowlist (fat-fingered) even contains the agent: still denied.
  const Q = { ...P, owner: "GOWNER", agent: "GAGENT", vault: "CVAULT", token: "CTOKEN",
              allowlist: ["GM", "GAGENT", "GOWNER", "CVAULT", "CTOKEN"] };
  const r = simulate(Q, [
    { to: "GAGENT", amount: 1, ledger: 1000 },
    { to: "GOWNER", amount: 1, ledger: 1001 },
    { to: "CVAULT", amount: 1, ledger: 1002 },
    { to: "CTOKEN", amount: 1, ledger: 1003 },
    { to: "GAGENT", amount: 3, ledger: 1004 }, // over cap wins (checked first)
    { to: "GM", amount: 1, ledger: 1005 },
  ]);
  assert.equal(r.byCode.SELF_DEALING, 4);
  assert.equal(r.byCode.PER_TX_CAP_EXCEEDED, 1);
  assert.equal(r.allowed, 1);
  // Before ALLOWLIST_EMPTY too, mirroring the contract order.
  const empty = simulate({ ...Q, allowlist: [] }, [{ to: "GAGENT", amount: 1, ledger: 1000 }]);
  assert.equal(empty.byCode.SELF_DEALING, 1);
  // Identity fields are optional: without them, old behavior stands.
  const legacy = simulate(P, [{ to: "GAGENT", amount: 1, ledger: 1000 }]);
  assert.equal(legacy.byCode.MERCHANT_NOT_ALLOWED, 1);
});
