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
test("window roll restores budget in simulation", () => {
  const r = simulate(P, [
    { to: "GM", amount: 2, ledger: 1000 },
    { to: "GM", amount: 2, ledger: 1001 },
    { to: "GM", amount: 2, ledger: 1100 },
  ]);
  assert.equal(r.allowed, 3);
});
test("empty allowlist denies all", () => {
  const r = simulate({ ...P, allowlist: [] }, [{ to: "GM", amount: 1, ledger: 1000 }]);
  assert.equal(r.byCode.ALLOWLIST_EMPTY, 1);
});
