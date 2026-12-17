// Differential parity audit: simulate() vs the contract's validate()
// (contracts/policy-vault/src/lib.rs). Each test pins either a fixed
// divergence or a checked-and-agreeing boundary, with the contract
// line it mirrors. validate() order: revoked, paused, expired,
// amount<=0, per-tx cap, self-dealing, allowlist empty, not allowed,
// window budget, merchant cap, velocity, balance, approval.
import { test } from "node:test";
import assert from "node:assert";
import { simulate } from "../src/simulate.js";

const P = { perTxCap: 2, windowLimit: 5, windowLedgers: 100, maxTxsPerWindow: 3, allowlist: ["GM"], startLedger: 1000 };
const one = (pol, amount, ledger = 1000, to = "GM") =>
  simulate(pol, [{ to, amount, ledger }]).verdicts[0];
const codes = (r) => r.verdicts.map((v) => v.allowed ? "ALLOW" : v.code);

test("amount representation does not change the verdict (i128 stroops on-chain)", () => {
  // JS prints one stroop as 1e-7 and huge amounts in exponent form;
  // toStroops rejected both, so they used to deny NON_POSITIVE_AMOUNT
  // even though the stroop count is positive and exact.
  assert.equal(one(P, 1e-7).allowed, true);
  assert.equal(one(P, "1e-7").allowed, true);
  assert.equal(one(P, 1e21).code, "PER_TX_CAP_EXCEEDED"); // huge positive, not #4
  assert.equal(one(P, ".5").allowed, true);
  assert.equal(one(P, "5.").code, "PER_TX_CAP_EXCEEDED"); // 5 > cap 2
  assert.equal(one(P, "1.00000000").allowed, true); // exactly 1 XLM, trailing zeros
  assert.equal(one(P, "+1").allowed, true);
  assert.equal(one(P, " 1 ").allowed, true);
  // Policy amounts in exponent form used to throw instead of simulating.
  assert.equal(one({ ...P, perTxCap: 1e21, windowLimit: 1e22 }, 1).allowed, true);
  assert.equal(one({ ...P, balance: 1e-7 }, "0.0000001").allowed, true);
  // Sub-stroop / junk amounts cannot be submitted as i128 stroops: #4.
  assert.equal(one(P, "0.00000001").code, "NON_POSITIVE_AMOUNT");
  assert.equal(one(P, 0.1 + 0.2).code, "NON_POSITIVE_AMOUNT"); // 0.30000000000000004
  assert.equal(one(P, "junk").code, "NON_POSITIVE_AMOUNT");
  assert.equal(one(P, "-1e2").code, "NON_POSITIVE_AMOUNT");
  // Exact stroop accounting through exponent forms.
  const r = simulate(P, [{ to: "GM", amount: 1e-7, ledger: 1000 }]);
  assert.equal(r.totalSpentStroops, "1");
});

test("signed i128 policy amounts follow validate() guards, not throw", () => {
  // merchant_cap > 0 guard (lib.rs validate): non-positive = no cap.
  // set_merchant_cap rejects negatives, but a snapshot policy with one
  // used to throw a generic parse error mid-simulation setup.
  assert.equal(one({ ...P, merchantCaps: { GM: -1 } }, 1).allowed, true);
  assert.equal(one({ ...P, merchantCaps: { GM: 0 } }, 1).allowed, true);
  // approval_threshold > 0 guard: non-positive = disabled.
  assert.equal(one({ ...P, approvalThreshold: -1 }, 2).allowed, true);
  assert.equal(one({ ...P, approvalThreshold: 0 }, 2).allowed, true);
  // balance < amount: a negative balance denies everything with #9.
  assert.equal(one({ ...P, balance: -5 }, 1).code, "INSUFFICIENT_VAULT_BALANCE");
  assert.equal(one({ ...P, balance: 0 }, "0.0000001").code, "INSUFFICIENT_VAULT_BALANCE");
  // amount > per_tx_cap / effective + amount > window_limit, as written.
  assert.equal(one({ ...P, perTxCap: -1 }, 1).code, "PER_TX_CAP_EXCEEDED");
  assert.equal(one({ ...P, windowLimit: -1 }, 1).code, "WINDOW_BUDGET_EXCEEDED");
  // Junk or out-of-i128 policy amounts are invalid input: throw up
  // front, even with empty traffic (balance/threshold used to throw
  // only if a payment happened to reach their check).
  assert.throws(() => simulate({ ...P, balance: "junk" }, []), /policy\.balance/);
  assert.throws(() => simulate({ ...P, approvalThreshold: "junk" }, []), /policy\.approvalThreshold/);
  assert.throws(() => simulate({ ...P, merchantCaps: { GM: "junk" } }, []), /merchantCaps\.GM/);
  assert.throws(() => simulate({ ...P, perTxCap: "1e100" }, []), /i128/);
});

test("u32 fields reject negative/fractional/oversized instead of mis-simulating", () => {
  // max_txs_per_window / expires_ledger / window_ledgers / ledgers are
  // u32 in the contract. Negatives used to silently deny everything
  // (velocity/expired), fractions behaved arbitrarily, fractional
  // traffic ledgers threw a cryptic BigInt RangeError.
  for (const bad of [-1, 2.5, 4294967296, NaN]) {
    assert.throws(() => simulate({ ...P, maxTxsPerWindow: bad }, []), /maxTxsPerWindow/);
    assert.throws(() => simulate({ ...P, expiresLedger: bad }, []), /expiresLedger/);
    assert.throws(() => simulate({ ...P, startLedger: bad }, []), /startLedger/);
  }
  assert.throws(() => simulate({ ...P, windowLedgers: 4294967296 }, []), /windowLedgers/);
  assert.throws(() => simulate(P, [{ to: "GM", amount: 1, ledger: 1000.5 }]), /traffic\[0\]\.ledger/);
  assert.throws(() => simulate(P, [{ to: "GM", amount: 1, ledger: -1 }]), /traffic\[0\]\.ledger/);
  // maxTxsPerWindow = 0 = unlimited, expiresLedger = 0 = never: agree.
  const many = simulate({ ...P, maxTxsPerWindow: 0, windowLimit: 100, perTxCap: 100 },
    Array.from({ length: 20 }, (_, i) => ({ to: "GM", amount: 1, ledger: 1000 + i })));
  assert.equal(many.allowed, 20);
  assert.equal(one({ ...P, expiresLedger: 0 }, 1, 4294967295).allowed, true);
  // Expiry is now > expires_ledger: the expiry ledger itself allows.
  assert.equal(one({ ...P, expiresLedger: 1000 }, 1, 1000).allowed, true);
  assert.equal(one({ ...P, expiresLedger: 1000 }, 1, 1001).code, "EXPIRED");
});

test("allowlist must be an array; duplicates are inert", () => {
  // A string allowlist used to substring-match ("GM".includes("G")).
  assert.throws(() => simulate({ ...P, allowlist: "GM" }, []), /allowlist/);
  assert.throws(() => simulate({ ...P, merchantCaps: [] }, []), /merchantCaps/);
  // Contract dedupes at write time; duplicates change no verdict.
  assert.equal(one({ ...P, allowlist: ["GM", "GM", "GM"] }, 1).allowed, true);
  assert.equal(one({ ...P, allowlist: ["GX", "GX"] }, 1).code, "MERCHANT_NOT_ALLOWED");
});

test("window roll boundaries: exactly +W decays in full, exactly +2W jumps fresh", () => {
  const Q = { perTxCap: 10, windowLimit: 10, windowLedgers: 100, allowlist: ["GM"], startLedger: 1000 };
  const r = simulate(Q, [
    { to: "GM", amount: 10, ledger: 1000 },
    { to: "GM", amount: "0.0000001", ledger: 1100 }, // prev counts in full
    { to: "GM", amount: 10, ledger: 1200 },          // >= anchor+2W: fresh
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "WINDOW_BUDGET_EXCEEDED", "ALLOW"]);
});

test("roll thresholds saturate at u32max like saturating_add", () => {
  // Anchor near u32max: start + 2W saturates to u32max on-chain, so
  // at ledger u32max the window jumps fresh. Plain JS arithmetic
  // (start + 2W > u32max) used to keep the old window and deny.
  const Q = { perTxCap: 10, windowLimit: 10, windowLedgers: 17280, allowlist: ["GM"], startLedger: 4294960000 };
  const r = simulate(Q, [
    { to: "GM", amount: 10, ledger: 4294960000 },
    { to: "GM", amount: 10, ledger: 4294967295 },
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "ALLOW"]);
});

test("velocity decay is exact ceil at the boundary", () => {
  // effective_tx_count: tx + ceil(prev_tx * remaining / W). prev=3,
  // W=100: remaining 67 -> ceil(201/100)=3 (still full), 66 ->
  // ceil(198/100)=2 (one slot back). Exact-integer formula; the old
  // float Math.ceil form agrees here but is off by one for
  // prev ~ W ~ 2^31 (unreachable via traffic length, fixed anyway).
  const Q = { perTxCap: 10, windowLimit: 1000, windowLedgers: 100, maxTxsPerWindow: 3, allowlist: ["GM"], startLedger: 1000 };
  const r = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },
    { to: "GM", amount: 1, ledger: 1001 },
    { to: "GM", amount: 1, ledger: 1002 },
    { to: "GM", amount: 1, ledger: 1100 }, // prev in full: 3 >= 3
    { to: "GM", amount: 1, ledger: 1133 }, // remaining 67: still 3
    { to: "GM", amount: 1, ledger: 1134 }, // remaining 66: decays to 2
  ]);
  assert.deepEqual(codes(r),
    ["ALLOW", "ALLOW", "ALLOW", "VELOCITY_EXCEEDED", "VELOCITY_EXCEEDED", "ALLOW"]);
});

test("merchant bucket anchors to the rolled global phase, then rolls independently", () => {
  // New merchant mid-epoch: bucket phase is the global window's, not
  // the first-spend ledger. G2 first spends at 1150 (epoch [1100,
  // 1200)); at 1250 its prev 2 has decayed by half, so 1 more fits.
  // Anchored at 1150 instead, 1250 would be a fresh epoch boundary
  // with prev counting in full and the spend would deny.
  const Q = { perTxCap: 10, windowLimit: 1000, windowLedgers: 100,
              allowlist: ["GM", "G2"], merchantCaps: { G2: 2 }, startLedger: 1000 };
  const r = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },
    { to: "G2", amount: 2, ledger: 1150 },
    { to: "G2", amount: 1, ledger: 1250 },
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "ALLOW", "ALLOW"]);
  // New merchant after a >= 2W global jump anchors at the jump ledger.
  const jump = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },
    { to: "G2", amount: 2, ledger: 1350 },
    { to: "G2", amount: "0.0000001", ledger: 1450 }, // prev in full
    { to: "G2", amount: 1, ledger: 1500 },            // half decayed
  ]);
  assert.deepEqual(codes(jump), ["ALLOW", "ALLOW", "MERCHANT_CAP_EXCEEDED", "ALLOW"]);
  // Existing bucket idle across epochs rolls from its own stored
  // anchor (>= anchor+2W jumps fresh), it does not follow the global
  // anchor other merchants advanced meanwhile.
  const idle = simulate({ ...Q, merchantCaps: { GM: 2 } }, [
    { to: "GM", amount: 2, ledger: 1000 },
    { to: "G2", amount: 1, ledger: 1100 },
    { to: "G2", amount: 1, ledger: 1200 },
    { to: "GM", amount: 2, ledger: 1250 },
  ]);
  assert.deepEqual(codes(idle), ["ALLOW", "ALLOW", "ALLOW", "ALLOW"]);
});

test("balance: exact balance allows, only allowed spends draw it down", () => {
  const Q = { ...P, perTxCap: 10, windowLimit: 100, maxTxsPerWindow: 0, balance: 3 };
  const r = simulate(Q, [
    { to: "GM", amount: 3, ledger: 1000 },   // exactly the balance
    { to: "GM", amount: "0.0000001", ledger: 1001 },
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "INSUFFICIENT_VAULT_BALANCE"]);
  // An APPROVAL_REQUIRED denial consumes no balance (denied spend()
  // persists nothing), and balance is checked before approval: an
  // over-threshold spend the vault cannot cover denies #9, not #15.
  const a = simulate({ ...Q, balance: 5, approvalThreshold: 1 }, [
    { to: "GM", amount: 2, ledger: 1000 },   // #15, balance untouched
    { to: "GM", amount: 1, ledger: 1001 },   // still covered
    { to: "GM", amount: 2, ledger: 1002 },   // #15 again
  ]);
  assert.deepEqual(codes(a), ["APPROVAL_REQUIRED", "ALLOW", "APPROVAL_REQUIRED"]);
  assert.equal(one({ ...Q, balance: 1, approvalThreshold: 0.5 }, 2).code,
    "INSUFFICIENT_VAULT_BALANCE");
});

test("check-order pairs not covered elsewhere match validate()", () => {
  // Expired before non-positive amount; revoked before paused.
  assert.equal(one({ ...P, expiresLedger: 999 }, -1).code, "EXPIRED");
  assert.equal(one({ ...P, revoked: true, paused: true }, 1).code, "REVOKED");
  assert.equal(one({ ...P, paused: true, expiresLedger: 999 }, 1).code, "PAUSED");
  // Velocity before balance: both exhausted -> #8, not #9.
  const Q = { perTxCap: 10, windowLimit: 1000, windowLedgers: 100,
              maxTxsPerWindow: 1, allowlist: ["GM"], startLedger: 1000, balance: 1 };
  const r = simulate(Q, [
    { to: "GM", amount: 1, ledger: 1000 },
    { to: "GM", amount: 1, ledger: 1001 },
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "VELOCITY_EXCEEDED"]);
  // Equality allows everywhere: amount == cap == window limit ==
  // merchant cap, amount == approval threshold is automatic.
  const eq = { perTxCap: 2, windowLimit: 2, windowLedgers: 100, allowlist: ["GM"],
               merchantCaps: { GM: 2 }, approvalThreshold: 2, startLedger: 1000 };
  assert.equal(one(eq, 2).allowed, true);
});

test("startLedger after the traffic counts pre-anchor spends in the first window", () => {
  // Unreachable on-chain (anchor <= now always); documented simulator
  // choice, pinned so it cannot drift silently. Elapsed clamps at 0,
  // so the previous epoch never decays by more than its total.
  const Q = { perTxCap: 10, windowLimit: 10, windowLedgers: 100, allowlist: ["GM"], startLedger: 2000 };
  const r = simulate(Q, [
    { to: "GM", amount: 10, ledger: 1000 },
    { to: "GM", amount: 1, ledger: 1050 },
    { to: "GM", amount: 5, ledger: 2150 }, // prev 10 half-decayed
  ]);
  assert.deepEqual(codes(r), ["ALLOW", "WINDOW_BUDGET_EXCEEDED", "ALLOW"]);
});
