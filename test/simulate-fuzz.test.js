// Deterministic fuzz over simulate(): a seeded PRNG generates random
// policies + traffic and every run must satisfy the invariants below.
// No dependencies; the seed is fixed so a failure reproduces exactly.
//
// The window bound (invariant 3/5) is the subtle one. The simulator
// (like the contract) keeps two buckets anchored at windowStart: an
// allowed spend at ledger l lands in the epoch [a, a+W) containing l,
// where a is the committed anchor; the previous epoch's total S_prev
// decays linearly, so a spend is allowed only if
//   S_epoch_before + amount + ceil(S_prev * remaining / W) <= limit,
// with remaining = W - (l - a). Hence every epoch total S <= limit.
// A trailing interval (t-W, t] spans W ledger values, so it can touch
// at most two consecutive epochs, say a-W (tail) and a (head, last
// spend at a+k, k < W). The head total Y obeys
//   Y <= limit - ceil(S_prev * (W-k) / W)     (remaining >= W-k)
// and the tail is at most S_prev. If the tail is non-empty then
// k <= W-2 (the interval starts at a+k-W+1 <= a-1), so
//   tail + Y <= limit + S_prev - ceil(2*S_prev / W)
//             <= 2*limit - 1 stroop           (S_prev <= limit, W >= 2;
//                                              W = 1 intervals hold one
//                                              ledger = one epoch <= limit)
// i.e. the weighted window does NOT cap a W-length trailing interval
// at `limit`: spending the full limit at the end of one epoch and
// almost the full limit again near the end of the next puts close to
// 2*limit inside one trailing interval (see the boundary test). The
// same argument applies per merchant bucket with its cap, since the
// bucket check has the identical two-bucket form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "../src/simulate.js";
import { toStroops } from "../src/vault.js";

// mulberry32: small deterministic PRNG, fixed seed => reproducible.
function mulberry32(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GROUPS = 400;
const MERCHANTS = ["GM1", "GM2", "GM3", "GM4"];
const STRANGERS = ["GX1", "GX2"];
const IDENTITY = { owner: "GOWNER", agent: "GAGENT", vault: "CVAULT", token: "CTOKEN" };

// Integer stroops -> decimal string toStroops accepts (<= 7 dp).
const dec = (stroops) =>
  `${Math.floor(stroops / 1e7)}.${String(stroops % 1e7).padStart(7, "0")}`;

function generate(rand) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const chance = (p) => rand() < p;

  // Boundary-biased groups (30%): one merchant, amounts near the
  // limit, ledgers clustered at epoch ends — the shape that pushes a
  // trailing interval past `limit` toward 2*limit. Without this bias
  // random traffic almost never exercises that part of invariant 3/5.
  if (chance(0.3)) {
    const W = pick([10, 20, 50, 100]);
    const limitS = int(10, 50) * 1_000_000;
    const policy = {
      perTxCap: dec(limitS),
      windowLimit: dec(limitS),
      windowLedgers: W,
      allowlist: ["GM1"],
      startLedger: 1000,
      ...IDENTITY,
    };
    if (chance(0.7)) policy.merchantCaps = { GM1: dec(limitS) };
    if (chance(0.3))
      policy.approvalThreshold = dec(Math.round(limitS * (0.5 + rand() * 0.4)));
    const traffic = [];
    let ledger = 1000 + W - 1; // end of the first epoch
    for (let i = 0, n = int(4, 12); i < n; i++) {
      traffic.push({
        to: chance(0.9) ? "GM1" : pick(STRANGERS),
        amount: dec(Math.round(limitS * (0.8 + rand() * 0.2))),
        ledger,
      });
      ledger += pick([0, 1, 2, W - 2, W - 1, W, W + 1]);
    }
    return { policy, traffic };
  }

  const W = pick([1, 5, 10, 20, 50, 100]);
  const capS = int(1, 50) * 1_000_000; // per-tx cap, 0.1..5 XLM in stroops
  const limitS = Math.max(1_000_000, Math.round(capS * (0.5 + rand() * 3.5)));
  const base = 1000;

  const allowlist = chance(0.05)
    ? []
    : MERCHANTS.filter(() => chance(0.75));
  if (chance(0.1)) allowlist.push(pick(Object.values(IDENTITY))); // fat-fingered
  if (chance(0.1)) allowlist.push(pick(STRANGERS));

  const policy = {
    perTxCap: dec(capS),
    windowLimit: dec(limitS),
    windowLedgers: W,
    allowlist,
    ...IDENTITY,
  };
  if (chance(0.8)) policy.startLedger = base - int(0, 3 * W);
  if (chance(0.4)) policy.maxTxsPerWindow = int(1, 8);
  if (chance(0.5)) {
    policy.merchantCaps = {};
    for (const m of MERCHANTS)
      if (chance(0.5))
        policy.merchantCaps[m] = chance(0.1)
          ? 0 // 0 = no cap
          : dec(Math.max(1_000_000, Math.round(limitS * (0.2 + rand() * 0.6))));
  }
  if (chance(0.5))
    policy.approvalThreshold = dec(Math.max(1, Math.round(capS * (0.3 + rand() * 0.6))));
  if (chance(0.25)) policy.balance = dec(limitS * int(1, 4));
  if (chance(0.15)) policy.expiresLedger = base + int(0, 4 * W);
  if (chance(0.03)) policy.revoked = true;
  else if (chance(0.03)) policy.paused = true;

  const recipients = [...MERCHANTS, ...MERCHANTS, ...STRANGERS,
    ...Object.values(IDENTITY)];
  const traffic = [];
  let ledger = base;
  const n = int(5, 70);
  for (let i = 0; i < n; i++) {
    const r = rand();
    ledger += r < 0.5 ? int(0, 3)
      : r < 0.7 ? int(0, W)
      : r < 0.85 ? pick([Math.max(0, W - 1), W, W + 1])
      : int(W, 3 * W);
    const a = rand();
    const amount = a < 0.55 ? dec(int(1, Math.round(capS * 1.2)))
      : a < 0.8 ? dec(int(Math.round(capS * 0.8), capS)) // near cap
      : a < 0.9 ? dec(int(1, 100_000)) // dust
      : pick(["0", "-1", "0.00000001", dec(capS * 2)]); // invalid / over cap
    traffic.push({ to: pick(recipients), amount, ledger });
  }
  return { policy, traffic };
}

// Max sum of `amounts` (BigInt stroops) over any trailing interval
// (t-W, t], evaluated at each spend's ledger t. spends: [{ledger, s}]
// in non-decreasing ledger order.
function maxTrailing(spends, W) {
  let best = 0n, sum = 0n, left = 0;
  for (let i = 0; i < spends.length; i++) {
    sum += spends[i].s;
    while (spends[left].ledger <= spends[i].ledger - W) sum -= spends[left++].s;
    if (sum > best) best = sum;
  }
  return best;
}

test(`fuzz: ${GROUPS} seeded policy/traffic groups satisfy simulator invariants`, () => {
  const rand = mulberry32(0xc0ffee);
  const stats = { allowed: 0, codes: {}, windowOverLimit: 0, merchantOverCap: 0 };

  for (let g = 0; g < GROUPS; g++) {
    const { policy, traffic } = generate(rand);
    const ctx = `group ${g}: ${JSON.stringify({ policy, traffic })}`;
    const policyBefore = structuredClone(policy);
    const trafficBefore = structuredClone(traffic);

    const r = simulate(policy, traffic);

    // (4) Determinism, and inputs are not mutated.
    assert.deepEqual(simulate(policy, traffic), r, ctx);
    assert.deepEqual(policy, policyBefore, ctx);
    assert.deepEqual(traffic, trafficBefore, ctx);

    assert.equal(r.allowed + r.denied, traffic.length, ctx);
    assert.equal(
      Object.values(r.byCode).reduce((a, b) => a + b, 0), r.denied, ctx);
    for (const [code, n] of Object.entries(r.byCode))
      stats.codes[code] = (stats.codes[code] ?? 0) + n;

    const cap = toStroops(policy.perTxCap);
    const limit = toStroops(policy.windowLimit);
    const selfDealing = new Set(Object.values(IDENTITY));
    const allowedSpends = [];
    let sum = 0n;
    for (const v of r.verdicts) {
      if (!v.allowed) continue;
      stats.allowed++;
      const s = toStroops(v.amount);
      // (1) Every allowed spend is allowlisted, within the per-tx cap,
      // positive, and not to a self-dealing identity address.
      assert.ok(policy.allowlist.includes(v.to), ctx);
      assert.ok(s > 0n && s <= cap, ctx);
      assert.ok(!selfDealing.has(v.to), ctx);
      sum += s;
      allowedSpends.push({ to: v.to, ledger: v.ledger, s });
    }
    // (2) Reported total is exactly the sum of allowed amounts.
    assert.equal(BigInt(r.totalSpentStroops), sum, ctx);

    // (3) Trailing-window bound derived in the header: < 2*limit,
    // i.e. <= 2*limit - 1 stroop (limit > 0 in every generated policy).
    const worst = maxTrailing(allowedSpends, policy.windowLedgers);
    assert.ok(worst <= 2n * limit - 1n,
      `trailing ${worst} > 2*limit-1 (${2n * limit - 1n}); ${ctx}`);
    if (worst > limit) stats.windowOverLimit++;

    // (5) Same bound per merchant with a positive sub-budget cap.
    for (const [addr, capXlm] of Object.entries(policy.merchantCaps ?? {})) {
      const mCap = toStroops(capXlm);
      if (mCap === 0n) continue; // 0 = no cap
      const mWorst = maxTrailing(
        allowedSpends.filter((x) => x.to === addr), policy.windowLedgers);
      assert.ok(mWorst <= 2n * mCap - 1n,
        `merchant ${addr} trailing ${mWorst} > 2*cap-1 (${2n * mCap - 1n}); ${ctx}`);
      if (mWorst > mCap) stats.merchantOverCap++;
    }

    // (6) Approval threshold: no allowed spend exceeds it, and the
    // FIRST APPROVAL_REQUIRED spend was valid in every other respect.
    // Only the first is asserted against a threshold-free rerun: in
    // that rerun earlier #15 spends become allowed and consume budget,
    // so later #15 spends may legitimately fail another check there.
    // Before the first #15, both runs see identical state and checks
    // (the threshold never fired), so verdicts must match exactly and
    // the rerun must allow that spend.
    if (policy.approvalThreshold != null) {
      const thr = toStroops(policy.approvalThreshold);
      assert.ok(thr > 0n, ctx);
      for (const x of allowedSpends) assert.ok(x.s <= thr, ctx);
      const i = r.verdicts.findIndex((v) => v.code === "APPROVAL_REQUIRED");
      if (i >= 0) {
        assert.ok(toStroops(r.verdicts[i].amount) > thr, ctx);
        const noThr = { ...policy };
        delete noThr.approvalThreshold;
        const rerun = simulate(noThr, traffic);
        const shape = (vs) => vs.map((v) => [v.allowed, v.code ?? null]);
        assert.deepEqual(shape(rerun.verdicts.slice(0, i)),
          shape(r.verdicts.slice(0, i)), ctx);
        assert.equal(rerun.verdicts[i].allowed, true, ctx);
      }
    }
  }

  // Coverage: the fuzz must actually reach the interesting paths, and
  // the trailing bound must be exercised beyond the trivial <= limit
  // case, otherwise invariants 3/5 would prove nothing.
  assert.ok(stats.allowed > 1000, JSON.stringify(stats));
  for (const code of ["WINDOW_BUDGET_EXCEEDED", "MERCHANT_CAP_EXCEEDED",
    "APPROVAL_REQUIRED", "SELF_DEALING", "PER_TX_CAP_EXCEEDED",
    "MERCHANT_NOT_ALLOWED", "VELOCITY_EXCEEDED"])
    assert.ok(stats.codes[code] > 0, `${code} never hit: ${JSON.stringify(stats)}`);
  assert.ok(stats.windowOverLimit > 0,
    `trailing sum never exceeded limit: ${JSON.stringify(stats)}`);
  assert.ok(stats.merchantOverCap > 0,
    `merchant trailing sum never exceeded cap: ${JSON.stringify(stats)}`);
});

test("boundary: trailing interval can approach 2*limit, not just limit", () => {
  // Full limit at the end of epoch [0,100), then at ledger 198 the
  // previous epoch has decayed to ceil(10 * 2/100) = 0.2, so 9.8 more
  // fits: 19.8 inside the trailing interval (98, 198].
  const policy = {
    perTxCap: 10, windowLimit: 10, windowLedgers: 100,
    allowlist: ["GM"], startLedger: 0,
  };
  const r = simulate(policy, [
    { to: "GM", amount: 10, ledger: 99 },
    { to: "GM", amount: "9.8", ledger: 198 },
    { to: "GM", amount: "0.0000001", ledger: 198 }, // window now exactly full
  ]);
  assert.deepEqual(r.verdicts.map((v) => v.allowed), [true, true, false]);
  assert.equal(r.verdicts[2].code, "WINDOW_BUDGET_EXCEEDED");
  assert.equal(r.totalSpentStroops, toStroops("19.8").toString());

  // Same shape against a merchant sub-budget with a loose global limit.
  const m = simulate(
    { ...policy, windowLimit: 1000, merchantCaps: { GM: 10 } },
    [
      { to: "GM", amount: 10, ledger: 99 },
      { to: "GM", amount: "9.8", ledger: 198 },
      { to: "GM", amount: "0.0000001", ledger: 198 },
    ]);
  assert.deepEqual(m.verdicts.map((v) => v.allowed), [true, true, false]);
  assert.equal(m.verdicts[2].code, "MERCHANT_CAP_EXCEEDED");

  // W = 1: each ledger is its own epoch; a denial does not move the
  // anchor, so the spend two ledgers later jumps to a fresh window.
  const w1 = simulate(
    { perTxCap: 5, windowLimit: 5, windowLedgers: 1, allowlist: ["GM"], startLedger: 0 },
    [
      { to: "GM", amount: 5, ledger: 0 },
      { to: "GM", amount: 5, ledger: 1 },
      { to: "GM", amount: 5, ledger: 2 },
    ]);
  assert.deepEqual(w1.verdicts.map((v) => v.allowed), [true, false, true]);
});
