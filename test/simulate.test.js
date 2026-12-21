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
test("merchant sub-budget denies one merchant while global has room", () => {
  const Q = { ...P, allowlist: ["GM", "G2"], merchantCaps: { GM: 1 } };
  const r = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },   // exactly at sub-budget
    { to: "GM", amount: 0.1, ledger: 1001 }, // #14: global only 1/5 used
    { to: "G2", amount: 2, ledger: 1002 },   // other merchant unaffected
    { to: "G2", amount: 2, ledger: 1003 },   // global window now full (5)
    { to: "GM", amount: 0.1, ledger: 1004 }, // global checked before merchant
  ]);
  assert.equal(r.allowed, 3);
  assert.deepEqual(r.byCode, { MERCHANT_CAP_EXCEEDED: 1, WINDOW_BUDGET_EXCEEDED: 1 });
  // Cap 0 = no sub-budget (global window only), as on-chain.
  const uncapped = simulate({ ...P, merchantCaps: { GM: 0 } }, [
    { to: "GM", amount: 2, ledger: 1000 },
    { to: "GM", amount: 2, ledger: 1001 },
    { to: "GM", amount: 1, ledger: 1002 },
  ]);
  assert.equal(uncapped.allowed, 3);
  // Merchant cap is checked before velocity, mirroring validate().
  const vel = simulate({ ...P, merchantCaps: { GM: 0.3 } }, [
    { to: "GM", amount: 0.1, ledger: 1000 },
    { to: "GM", amount: 0.1, ledger: 1001 },
    { to: "GM", amount: 0.1, ledger: 1002 },
    { to: "GM", amount: 0.1, ledger: 1003 }, // cap and velocity both full
  ]);
  assert.deepEqual(vel.byCode, { MERCHANT_CAP_EXCEEDED: 1 });
});
test("merchant bucket decays with the rolling window", () => {
  const Q = { ...P, merchantCaps: { GM: 2 } };
  const r = simulate(Q, [
    { to: "GM", amount: 2, ledger: 1000 },
    { to: "GM", amount: 0.1, ledger: 1001 }, // sub-budget full
    { to: "GM", amount: 0.1, ledger: 1100 }, // boundary: prev counts in full
    { to: "GM", amount: 1, ledger: 1150 },   // half decayed: quota back
    { to: "GM", amount: 0.1, ledger: 1151 }, // full again (1 + decayed 1)
  ]);
  assert.equal(r.allowed, 2);
  assert.deepEqual(r.byCode, { MERCHANT_CAP_EXCEEDED: 3 });
});
test("approval threshold denies direct spend #15 last, consumes no budget", () => {
  const Q = { ...P, perTxCap: 2.5, approvalThreshold: 1 };
  const r = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },   // at threshold: automatic
    { to: "GM", amount: 2, ledger: 1001 },   // valid but needs human: #15
    { to: "GX", amount: 2, ledger: 1002 },   // stranger wins over #15
    { to: "GM", amount: 1, ledger: 1003 },   // #15 consumed no budget
  ]);
  assert.equal(r.allowed, 2);
  assert.deepEqual(r.byCode, { APPROVAL_REQUIRED: 1, MERCHANT_NOT_ALLOWED: 1 });
  assert.equal(r.totalSpentStroops, "20000000");
  // Threshold 0 = disabled, legacy behavior.
  const off = simulate({ ...Q, approvalThreshold: 0 }, [
    { to: "GM", amount: 2.5, ledger: 1000 },
  ]);
  assert.equal(off.allowed, 1);
});
test("denied payment does not move the window anchor (failed tx persists nothing)", () => {
  // Audit counterexample: anchor must stay at first ALLOW, not first attempt.
  const Q = { perTxCap: 10, windowLimit: 10, windowLedgers: 100,
              allowlist: ["GM"], startLedger: 200 };
  const r = simulate(Q, [
    { to: "GX", amount: 1, ledger: 250 },   // denied stranger
    { to: "GM", amount: 10, ledger: 340 },  // fills window anchored 340
    { to: "GM", amount: 0.5, ledger: 355 }, // still inside: #7
  ]);
  assert.equal(r.allowed, 1);
  assert.deepEqual(r.byCode, { MERCHANT_NOT_ALLOWED: 1, WINDOW_BUDGET_EXCEEDED: 1 });
});
test("negative amount denies #4, invalid policy/traffic throws", () => {
  const r = simulate(P, [{ to: "GM", amount: -1, ledger: 1000 },
                         { to: "GM", amount: 0, ledger: 1001 }]);
  assert.equal(r.byCode.NON_POSITIVE_AMOUNT, 2);
  assert.throws(() => simulate({ ...P, windowLedgers: 0 }, []));
  assert.throws(() => simulate(P, [
    { to: "GM", amount: 1, ledger: 1001 },
    { to: "GM", amount: 1, ledger: 1000 }]));
  const bal = simulate({ ...P, balance: 1 }, [
    { to: "GM", amount: 1, ledger: 1000 },
    { to: "GM", amount: 0.5, ledger: 1001 }]);
  assert.equal(bal.byCode.INSUFFICIENT_VAULT_BALANCE, 1);
});

test("non-boolean kill-switch state throws instead of truthy-coercing", () => {
  // paused:"false" used to deny PAUSED (truthy) while paused:"" / 0
  // silently allowed — neither is a state the contract's bool can
  // hold. diff already fails closed on these; simulate must too.
  const t = [{ to: "GM", amount: 1, ledger: 1000 }];
  for (const over of [{ paused: "false" }, { paused: "" }, { revoked: 1 }])
    assert.throws(() => simulate({ ...P, ...over }, t),
      /policy\.(paused|revoked) must be a boolean/, JSON.stringify(over));
  assert.equal(simulate({ ...P, paused: false, revoked: null }, t).allowed, 1);
  assert.equal(simulate({ ...P, paused: true }, t).byCode.PAUSED, 1);
});
