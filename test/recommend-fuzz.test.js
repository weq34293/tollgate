// Deterministic fuzz over recommendPolicy(): a seeded PRNG generates
// randomised labelled traffic (legit/attack mixes, attack-only
// merchants, identity addresses in traffic, dust and huge amounts,
// clustered/window-spanning ledgers) plus randomised options
// (maxAttackLoss, weights, velocity, caller baselines — including
// baselines whose allowlist names attack-only, unseen or identity
// addresses). Every recommendation must satisfy the invariants the
// recommender claims in src/recommend.js:
//
//   1. Allowlist hygiene: <= 64 entries, unique, every entry seen in
//      legit traffic, never an attack-only merchant, never an
//      identity address. Same for a baseline reported eligible.
//   2. maxAttackLoss is hard: attack amount allowed (exact stroops,
//      via the simulate() cross-check) never exceeds it.
//   3. Cross-check: simulate(policy, traffic) reproduces every count
//      and amount in the report, and the score recomputes from the
//      documented objective. Same for the baseline comparison.
//   4. All-attack traffic => lockdown (empty allowlist, nothing lands).
//   5. Caps positive / sane: threshold <= per-tx cap and merchant
//      sub-budgets keyed by allowlisted merchants below the window
//      limit (grid/lockdown policies; a caller baseline is the
//      caller's own caps, checked only for positivity).
//   6. Score >= 0 (lockdown is always in the pool) and >= an eligible
//      baseline's score; deterministic; inputs not mutated.
//
// Regression pinned below: a caller baseline could win on velocity
// (maxTxsPerWindow far above the grid's) while allowlisting a
// merchant absent from the traffic and the owner's own address —
// eligibility only excluded attack-only merchants, so the
// recommendation broke invariant 1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendPolicy } from "../src/recommend.js";
import { simulate } from "../src/simulate.js";
import { toStroops, fromStroops } from "../src/vault.js";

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

const GROUPS = 40;
const IDENTITY = { owner: "GOWNER", agent: "GAGENT", vault: "CVAULT", token: "CTOKEN" };
// Integer stroops -> decimal string toStroops accepts (<= 7 dp).
const dec = (stroops) =>
  `${Math.floor(stroops / 1e7)}.${String(stroops % 1e7).padStart(7, "0")}`;
const AMOUNTS = [1, 100_000, 1_000_000, 2_000_000, 5_000_000,
  10_000_000, 20_000_000, 50_000_000, 1_234_567]; // 1 stroop .. 5 XLM

function generate(rand) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const chance = (p) => rand() < p;
  // Per-group amount pool of 4: the candidate grid grows with the
  // number of distinct amounts, and 9 distinct values per group
  // makes each recommendPolicy call run thousands of simulate()s.
  const pool = [...AMOUNTS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  pool.length = 4;
  const amount = () => {
    const s = pick(pool);
    // Dust stays a string here for generator variety; the shared
    // amount.js parser accepts 1e-7 as a number too (vault.test.js).
    return s < 100_000 || chance(0.5) ? dec(s) : Number(dec(s));
  };

  const mode = rand();
  const windowLedgers = pick([10, 50, 500, 17_280]);
  const options = { windowLedgers };
  if (chance(0.35)) Object.assign(options, IDENTITY);
  if (chance(0.45)) options.maxAttackLoss = pick([0, "0.05", 0.5, 2, 100]);
  if (chance(0.4)) options.attackWeight = pick([0, 0.5, 2, 10]);
  if (chance(0.4)) options.approvalFriction = pick([0, 0.1, 0.5, 1]);
  if (chance(0.3)) options.countWeight = pick([0, 0.01, 0.1]);
  if (chance(0.3)) options.maxTxsPerWindow = pick([0, 1, 3, 100]);

  const traffic = [];
  let ledger = pick([0, 1000, 1_000_000]);
  const step = () => {
    ledger += pick([0, 0, 1, 2, 5, Math.floor(windowLedgers / 2),
      Math.max(0, windowLedgers - 1), windowLedgers, windowLedgers + 1,
      2 * windowLedgers]);
    return ledger;
  };
  const push = (to, kind) => {
    const p = { to, amount: amount(), ledger: step() };
    if (kind === "attack" || chance(0.9)) p.kind = kind; // omitted = legit
    traffic.push(p);
  };

  if (mode < 0.12) {
    // All-attack (sometimes a single payment / single merchant).
    const merchants = ["GX1", "GX2", "GX3"].slice(0, int(1, 3));
    for (let i = 0, n = int(1, 10); i < n; i++) push(pick(merchants), "attack");
  } else if (mode < 0.24) {
    // Many legit merchants: exercises the 64-entry allowlist cap.
    const n = int(60, 78);
    for (let i = 0; i < n; i++)
      traffic.push({ to: `GM${i}`, amount: pick([0.1, 0.5, 1]),
        ledger: step(), kind: "legit" });
    for (let i = 0, k = int(0, 4); i < k; i++) push(pick(["GX1", "GM0"]), "attack");
  } else {
    const legitMerchants = ["GM1", "GM2", "GM3", "GM4"].slice(0, int(1, 4));
    const attackMerchants = [...legitMerchants, "GX1", "GX2"];
    if (options.owner && chance(0.5)) {
      legitMerchants.push(pick(Object.values(IDENTITY))); // legit but identity
      attackMerchants.push(pick(Object.values(IDENTITY)));
    }
    const attackRatio = pick([0, 0.15, 0.35, 0.6]);
    for (let i = 0, n = int(4, 18); i < n; i++)
      if (rand() < attackRatio) push(pick(attackMerchants), "attack");
      else push(pick(legitMerchants), "legit");
  }
  if (chance(0.3)) traffic.reverse(); // recommender must sort by ledger

  if (chance(0.4)) {
    const legitMerchants = [...new Set(traffic
      .filter((p) => (p.kind ?? "legit") === "legit").map((p) => p.to))];
    const variant = rand();
    let allowlist = legitMerchants.filter(() => chance(0.8));
    if (variant < 0.2) allowlist = [...legitMerchants, "GX1"]; // attack-only (maybe)
    else if (variant < 0.4) allowlist = [...legitMerchants, "GSTRANGER"]; // unseen
    else if (variant < 0.55) allowlist = [...legitMerchants, "GOWNER"]; // identity
    else if (variant < 0.65 && legitMerchants.length)
      allowlist = [...legitMerchants, legitMerchants[0]]; // duplicate
    else if (variant < 0.8) allowlist = [...legitMerchants]; // all (may exceed 64)
    options.baselinePolicy = {
      perTxCap: pick([0.5, 2, 10, 100]),
      windowLimit: pick([1, 5, 50, 500]),
      approvalThreshold: pick([0, 0.25, 1]),
      allowlist,
      ...(chance(0.4) ? { maxTxsPerWindow: pick([3, 100]) } : {}),
      ...(chance(0.3) && legitMerchants.length
        ? { merchantCaps: { [pick(legitMerchants)]: pick([0.5, 2]) } } : {}),
    };
  }
  return { traffic, options };
}

// Traffic in the order recommendPolicy simulates it: ledger, then
// input order. simulate() requires non-decreasing ledgers.
const sortedTraffic = (traffic) => traffic
  .map((p, i) => ({ p, i }))
  .sort((a, b) => a.p.ledger - b.p.ledger || a.i - b.i)
  .map(({ p }) => p);

// Counts + exact stroop sums from a simulate() run, report-shaped.
function metricsOf(policy, traffic) {
  const { verdicts } = simulate(policy, sortedTraffic(traffic));
  const m = {
    legitAllowed: 0, legitDenied: 0, legitApprovalQueued: 0, legitTotal: 0,
    attackAllowed: 0, attackDenied: 0, attackApprovalQueued: 0, attackTotal: 0,
    legitAllowedStroops: 0n, legitApprovalQueuedStroops: 0n,
    attackAllowedStroops: 0n,
  };
  for (const v of verdicts) {
    const kind = v.kind ?? "legit";
    const s = toStroops(v.amount);
    if (kind === "attack") {
      m.attackTotal++;
      if (v.allowed) { m.attackAllowed++; m.attackAllowedStroops += s; }
      else if (v.code === "APPROVAL_REQUIRED") m.attackApprovalQueued++;
      else m.attackDenied++;
    } else {
      m.legitTotal++;
      if (v.allowed) { m.legitAllowed++; m.legitAllowedStroops += s; }
      else if (v.code === "APPROVAL_REQUIRED") {
        m.legitApprovalQueued++; m.legitApprovalQueuedStroops += s;
      } else m.legitDenied++;
    }
  }
  return m;
}

function assertReportMatches(rep, m, ctx) {
  for (const k of ["legitAllowed", "legitDenied", "legitApprovalQueued",
    "legitTotal", "attackAllowed", "attackDenied", "attackApprovalQueued",
    "attackTotal"])
    assert.equal(rep[k], m[k], `${k}: ${ctx}`);
  assert.equal(rep.legitAllowedAmount,
    Number(fromStroops(m.legitAllowedStroops)), ctx);
  assert.equal(rep.legitApprovalQueuedAmount,
    Number(fromStroops(m.legitApprovalQueuedStroops)), ctx);
  assert.equal(rep.attackAllowedAmount,
    Number(fromStroops(m.attackAllowedStroops)), ctx);
  assert.equal(rep.legitPassRate,
    m.legitTotal ? m.legitAllowed / m.legitTotal : 0, ctx);
}

test(`fuzz: ${GROUPS} seeded traffic/option groups satisfy recommender invariants`, () => {
  const rand = mulberry32(0x7e57c0de);
  const stats = { attackOnly: 0, maxLoss: 0, baseline: 0, baselineIneligible: 0,
    lockdown: 0, allAttack: 0, overCapMerchants: 0, queued: 0,
    attackLanded: 0, identityInTraffic: 0 };

  for (let g = 0; g < GROUPS; g++) {
    const { traffic, options } = generate(rand);
    const ctx = `group ${g}: ${JSON.stringify({ traffic, options })}`;
    const trafficBefore = structuredClone(traffic);
    const optionsBefore = structuredClone(options);

    const { policy, report } = recommendPolicy(traffic, options);

    // (6) Determinism on a subset (each call runs a candidate grid),
    // and inputs are never mutated.
    if (g % 4 === 0)
      assert.deepEqual(recommendPolicy(traffic, options),
        { policy, report }, ctx);
    assert.deepEqual(traffic, trafficBefore, ctx);
    assert.deepEqual(options, optionsBefore, ctx);

    const legitMerchants = new Set(traffic
      .filter((p) => (p.kind ?? "legit") === "legit").map((p) => p.to));
    const attackMerchants = new Set(traffic
      .filter((p) => p.kind === "attack").map((p) => p.to));
    const attackOnly = [...attackMerchants]
      .filter((a) => !legitMerchants.has(a)).sort();
    const identity = new Set([options.owner, options.agent,
      options.vault, options.token].filter(Boolean));
    const allMerchants = [...new Set(traffic.map((p) => p.to))].sort();

    // (1) Allowlist hygiene, for the recommendation and for any
    // baseline the report calls eligible.
    const checkAllowlist = (allowlist, what) => {
      assert.ok(allowlist.length <= 64, `${what} >64: ${ctx}`);
      assert.equal(new Set(allowlist).size, allowlist.length,
        `${what} duplicates: ${ctx}`);
      for (const a of allowlist) {
        assert.ok(legitMerchants.has(a),
          `${what} contains non-legit ${a}: ${ctx}`);
        assert.ok(!attackOnly.includes(a), `${what} attack-only ${a}: ${ctx}`);
        assert.ok(!identity.has(a), `${what} identity ${a}: ${ctx}`);
      }
    };
    checkAllowlist(policy.allowlist, "allowlist");
    assert.deepEqual(report.allowlist, policy.allowlist, ctx);
    assert.deepEqual(report.attackOnlyMerchants, attackOnly, ctx);
    assert.deepEqual(report.excludedMerchants,
      allMerchants.filter((a) => !policy.allowlist.includes(a)), ctx);
    assert.equal(report.lockdown, policy.allowlist.length === 0, ctx);

    // (3) Cross-check the report against simulate() on the policy.
    const m = metricsOf(policy, traffic);
    assertReportMatches(report, m, ctx);

    // Score recomputes from the documented objective.
    const legitStroops = traffic
      .filter((p) => (p.kind ?? "legit") === "legit")
      .map((p) => toStroops(p.amount))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const median = legitStroops.length
      ? legitStroops[Math.floor((legitStroops.length - 1) / 2)] : 0n;
    const num = (s) => Number(fromStroops(s));
    const raw = num(m.legitAllowedStroops)
      + (1 - report.weights.approvalFriction) * num(m.legitApprovalQueuedStroops)
      + report.weights.countWeight * num(median) * m.legitAllowed
      - report.weights.attackWeight * num(m.attackAllowedStroops);
    assert.equal(report.score, Math.round(raw * 1e7) / 1e7, ctx);
    assert.ok(report.score >= 0, `score < lockdown 0: ${ctx}`); // (6)
    assert.ok(report.candidatesEvaluated >= 1, ctx);

    // (2) maxAttackLoss, exact stroops.
    if (options.maxAttackLoss != null) {
      stats.maxLoss++;
      assert.ok(m.attackAllowedStroops <= toStroops(options.maxAttackLoss),
        `attack loss over cap: ${ctx}`);
      assert.equal(report.maxAttackLoss, num(toStroops(options.maxAttackLoss)), ctx);
    } else assert.equal(report.maxAttackLoss, null, ctx);

    // (4) All-attack => lockdown, nothing lands.
    if (legitMerchants.size === 0) {
      stats.allAttack++;
      assert.deepEqual(policy.allowlist, [], ctx);
      assert.equal(report.lockdown, true, ctx);
      assert.equal(m.attackAllowedStroops, 0n, ctx);
      assert.equal(report.legitTotal, 0, ctx);
    }

    // (5) Caps: positive always; grid/lockdown bounds when the
    // caller supplied no baseline of their own.
    assert.ok(toStroops(policy.perTxCap) > 0n, ctx);
    assert.ok(toStroops(policy.windowLimit) > 0n, ctx);
    assert.ok(toStroops(policy.approvalThreshold ?? 0) >= 0n, ctx);
    for (const cap of Object.values(policy.merchantCaps ?? {}))
      assert.ok(toStroops(cap) > 0n, ctx);
    if (!options.baselinePolicy) {
      assert.equal(policy.windowLedgers, options.windowLedgers, ctx);
      assert.ok(toStroops(policy.approvalThreshold)
        <= toStroops(policy.perTxCap), ctx);
      for (const [addr, cap] of Object.entries(policy.merchantCaps ?? {})) {
        assert.ok(policy.allowlist.includes(addr), ctx);
        assert.ok(toStroops(cap) < toStroops(policy.windowLimit), ctx);
      }
      if (legitStroops.length)
        assert.ok(toStroops(policy.perTxCap)
          <= legitStroops[legitStroops.length - 1], ctx);
    }

    // Baseline comparison: metrics cross-check, feasibility is
    // exactly the maxAttackLoss test, eligible => hygiene + the
    // recommendation never scores below it.
    if (report.baseline) {
      const bm = metricsOf(report.baseline.policy, traffic);
      assertReportMatches(report.baseline, bm, ctx);
      assert.equal(report.baseline.feasible,
        options.maxAttackLoss == null
          || bm.attackAllowedStroops <= toStroops(options.maxAttackLoss), ctx);
      if (report.baseline.eligible) {
        checkAllowlist(report.baseline.policy.allowlist, "baseline allowlist");
        assert.ok(report.score >= report.baseline.score, ctx);
      } else stats.baselineIneligible++;
    }

    if (attackOnly.length) stats.attackOnly++;
    if (options.baselinePolicy) stats.baseline++;
    if (report.lockdown) stats.lockdown++;
    if (legitMerchants.size > 64) stats.overCapMerchants++;
    if (report.legitApprovalQueued > 0) stats.queued++;
    if (m.attackAllowedStroops > 0n) stats.attackLanded++;
    if (allMerchants.some((a) => identity.has(a))) stats.identityInTraffic++;
  }

  // Coverage: the interesting paths must actually be reached.
  assert.ok(stats.attackOnly >= 10, JSON.stringify(stats));
  assert.ok(stats.maxLoss >= 10, JSON.stringify(stats));
  assert.ok(stats.baseline >= 10, JSON.stringify(stats));
  assert.ok(stats.baselineIneligible >= 3, JSON.stringify(stats));
  assert.ok(stats.lockdown >= 3, JSON.stringify(stats));
  assert.ok(stats.allAttack >= 3, JSON.stringify(stats));
  assert.ok(stats.overCapMerchants >= 2, JSON.stringify(stats));
  assert.ok(stats.queued >= 5, JSON.stringify(stats));
  assert.ok(stats.attackLanded >= 3, JSON.stringify(stats));
});

test("regression: baseline allowlisting unseen/identity addresses is never recommended", () => {
  // Attack dust consumes the grid's velocity budget (max legit count
  // per window = 3) before the legit payments, so the loose caller
  // baseline outscores every grid candidate — but its allowlist
  // names a merchant absent from the traffic and the owner. It must
  // be reported, marked ineligible, and not recommended.
  const traffic = [
    { to: "GM", amount: 0.01, ledger: 0, kind: "attack" },
    { to: "GM", amount: 0.01, ledger: 0, kind: "attack" },
    { to: "GM", amount: 0.01, ledger: 0, kind: "attack" },
    { to: "GM", amount: 1, ledger: 1, kind: "legit" },
    { to: "GM", amount: 1, ledger: 2, kind: "legit" },
    { to: "GM", amount: 1, ledger: 3, kind: "legit" },
  ];
  for (const extra of ["GSTRANGER", "GOWNER"]) {
    const { policy, report } = recommendPolicy(traffic, {
      windowLedgers: 1000, owner: "GOWNER",
      baselinePolicy: {
        perTxCap: 10, windowLimit: 100, approvalThreshold: 0,
        maxTxsPerWindow: 100, allowlist: ["GM", extra],
      },
    });
    assert.equal(report.baseline.eligible, false, extra);
    assert.ok(report.baseline.score > report.score, extra); // it would have won
    assert.deepEqual(policy.allowlist, ["GM"], extra);
  }
  // Same for a baseline allowlisting more than the on-chain 64 cap.
  const many = Array.from({ length: 70 }, (_, i) => ({
    to: `GM${i}`, amount: 1, ledger: i, kind: "legit",
  }));
  const { policy, report } = recommendPolicy(many, {
    windowLedgers: 1000,
    baselinePolicy: {
      perTxCap: 10, windowLimit: 1000, approvalThreshold: 0,
      maxTxsPerWindow: 1000,
      allowlist: many.map((p) => p.to),
    },
  });
  assert.equal(report.baseline.eligible, false);
  assert.ok(policy.allowlist.length <= 64);
});

test("edge shapes: empty, single payment, dust, huge amounts", () => {
  assert.throws(() => recommendPolicy([]), /non-empty/);
  assert.throws(() => recommendPolicy(), /non-empty/);

  const single = recommendPolicy(
    [{ to: "GM", amount: 1, ledger: 5 }], { windowLedgers: 100 });
  assert.deepEqual(single.policy.allowlist, ["GM"]);
  assert.equal(single.report.legitPassRate, 1);

  // 1-stroop legit traffic: caps must round-trip through simulate().
  const dust = recommendPolicy([
    { to: "GM", amount: "0.0000001", ledger: 0, kind: "legit" },
    { to: "GM", amount: "0.0000001", ledger: 1, kind: "legit" },
    { to: "GX", amount: "0.0000001", ledger: 2, kind: "attack" },
  ], { windowLedgers: 100, maxAttackLoss: 0 });
  assert.equal(dust.report.attackAllowedAmount, 0);
  assert.equal(metricsOf(dust.policy, [
    { to: "GM", amount: "0.0000001", ledger: 0, kind: "legit" },
    { to: "GM", amount: "0.0000001", ledger: 1, kind: "legit" },
    { to: "GX", amount: "0.0000001", ledger: 2, kind: "attack" },
  ]).legitTotal, 2);

  // Huge amounts (1e8 XLM = 1e15 stroops): exact stroop accounting
  // in the cross-check, maxAttackLoss honoured exactly.
  const hugeTraffic = [
    { to: "GM", amount: "100000000", ledger: 0, kind: "legit" },
    { to: "GM", amount: "50000000.1234567", ledger: 1, kind: "legit" },
    { to: "GM", amount: "99999999", ledger: 2, kind: "attack" },
    { to: "GX", amount: "100000000", ledger: 3, kind: "attack" },
  ];
  const huge = recommendPolicy(hugeTraffic,
    { windowLedgers: 1000, maxAttackLoss: "1000000" });
  const hm = metricsOf(huge.policy, hugeTraffic);
  assertReportMatches(huge.report, hm, "huge");
  assert.ok(hm.attackAllowedStroops <= toStroops("1000000"));
  assert.ok(!huge.policy.allowlist.includes("GX"));
});
