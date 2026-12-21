import { test } from "node:test";
import assert from "node:assert";
import { recommendPolicy } from "../src/recommend.js";
import { simulate } from "../src/simulate.js";
import { toStroops, fromStroops } from "../src/vault.js";
import { SCENARIOS } from "../examples/scenarios.js";

// api-credits scenario traffic, labelled: the unapproved API is attack,
// plus a drain attempt through the allowlisted data API afterwards.
function apiTraffic() {
  const s = SCENARIOS.find((x) => x.id === "api-credits");
  return [
    ...s.traffic.map((p) => ({
      ...p, kind: p.to === "GUNKNOWN_API" ? "attack" : "legit",
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      to: "GDATA_API", amount: 0.2, ledger: 1_002_300 + i,
      kind: "attack", label: `drain attempt ${i + 1}`,
    })),
    { to: "GATTACKER", amount: 5, ledger: 1_002_400, kind: "attack" },
  ];
}

test("beats the hand-tuned baseline on scenarios-style traffic", () => {
  const { policy, report } = recommendPolicy(apiTraffic());
  assert.ok(report.candidatesEvaluated > 100);
  assert.ok(report.legitPassRate >= report.baseline.legitPassRate);
  assert.equal(report.legitPassRate, 1); // every legit call lands
  assert.equal(report.legitApprovalQueued, 0);
  assert.equal(report.attackAllowedAmount, 0); // drain gets nothing
  assert.ok(report.score >= report.baseline.score);
  assert.ok(policy.windowLimit < report.baseline.policy.windowLimit);
});

test("attack-only merchants never enter the allowlist", () => {
  const { policy, report } = recommendPolicy(apiTraffic());
  for (const bad of ["GUNKNOWN_API", "GATTACKER"]) {
    assert.ok(!policy.allowlist.includes(bad), `${bad} allowlisted`);
    assert.ok(report.excludedMerchants.includes(bad));
    assert.ok(report.attackOnlyMerchants.includes(bad));
  }
  assert.deepEqual([...policy.allowlist].sort(),
    ["GDATA_API", "GLLM_API", "GSEARCH_API"]);
  assert.ok(report.notes.some((n) => n.includes("attack-only")));
});

test("maxAttackLoss is a hard constraint, even via a legit merchant", () => {
  const traffic = [
    { to: "GM", amount: 1, ledger: 0, kind: "attack" },
    { to: "GM", amount: 10, ledger: 1, kind: "legit" },
    { to: "GM", amount: 10, ledger: 2, kind: "legit" },
    { to: "GM", amount: 10, ledger: 3, kind: "legit" },
  ];
  const opts = { windowLedgers: 1000, maxTxsPerWindow: 10 };
  const free = recommendPolicy(traffic, opts);
  assert.equal(free.report.attackAllowedAmount, 1); // worth it unconstrained
  const capped = recommendPolicy(traffic, { ...opts, maxAttackLoss: 0.5 });
  assert.ok(capped.report.attackAllowedAmount <= 0.5);
  assert.equal(capped.report.attackAllowedAmount, 0);
  // Legit is queued for approval (#15) rather than hard-denied.
  assert.equal(capped.report.legitApprovalQueued, 3);
  assert.equal(capped.report.legitDenied, 0);
  assert.equal(capped.report.baseline.feasible, false);
  assert.equal(capped.report.baseline.eligible, false);
});

test("deterministic: identical input gives deep-equal output", () => {
  const traffic = apiTraffic();
  assert.deepEqual(recommendPolicy(traffic), recommendPolicy(traffic));
});

test("recommended policy fed back into simulate matches the report", () => {
  const traffic = apiTraffic();
  const { policy, report } = recommendPolicy(traffic);
  const r = simulate(policy, traffic);
  const sum = (pred) => Number(fromStroops(r.verdicts
    .filter(pred)
    .reduce((acc, v) => acc + toStroops(v.amount), 0n)));
  assert.equal(report.legitAllowed,
    r.verdicts.filter((v) => v.kind === "legit" && v.allowed).length);
  assert.equal(report.legitApprovalQueued, r.verdicts.filter(
    (v) => v.kind === "legit" && v.code === "APPROVAL_REQUIRED").length);
  assert.equal(report.legitDenied, r.verdicts.filter(
    (v) => v.kind === "legit" && !v.allowed
      && v.code !== "APPROVAL_REQUIRED").length);
  assert.equal(report.legitAllowedAmount,
    sum((v) => v.kind === "legit" && v.allowed));
  assert.equal(report.attackAllowedAmount,
    sum((v) => v.kind === "attack" && v.allowed));
});

test("empty or malformed traffic throws", () => {
  assert.throws(() => recommendPolicy([]), /non-empty/);
  assert.throws(() => recommendPolicy("nope"), /non-empty/);
  assert.throws(() => recommendPolicy(
    [{ to: "GM", amount: 1, ledger: 0, kind: "maybe" }]), /kind/);
  assert.throws(() => recommendPolicy(
    [{ to: "GM", amount: "1.12345678", ledger: 0 }]), /amount/);
  assert.throws(() => recommendPolicy(
    [{ to: "GM", amount: 0, ledger: 0 }]), /positive/);
});

test("all-attack traffic recommends lockdown with empty allowlist", () => {
  const { policy, report } = recommendPolicy([
    { to: "GX", amount: "1.5", ledger: 10, kind: "attack" },
    { to: "GY", amount: 2, ledger: 11, kind: "attack" },
  ]);
  assert.deepEqual(policy.allowlist, []);
  assert.equal(report.lockdown, true);
  assert.equal(report.attackAllowedAmount, 0);
  assert.deepEqual(report.excludedMerchants, ["GX", "GY"]);
  assert.equal(simulate(policy, [
    { to: "GX", amount: 1, ledger: 12 },
  ]).byCode.ALLOWLIST_EMPTY, 1);
});

test("string amounts, single merchant, no kind = all legit", () => {
  const { policy, report } = recommendPolicy([
    { to: "GM", amount: "0.25", ledger: 100 },
    { to: "GM", amount: "0.5", ledger: 101 },
    { to: "GM", amount: "0.25", ledger: 102 },
  ], { windowLedgers: 1000 });
  assert.deepEqual(policy.allowlist, ["GM"]);
  assert.equal(report.legitPassRate, 1);
  assert.equal(report.legitAllowedAmount, 1);
  assert.equal(report.attackTotal, 0);
});

test("caller baseline is compared, and an unsafe one is never picked", () => {
  const traffic = [
    { to: "GM", amount: 1, ledger: 0, kind: "legit" },
    { to: "GM", amount: 1, ledger: 1, kind: "legit" },
    { to: "GATTACKER", amount: 1, ledger: 2, kind: "attack" },
  ];
  const { policy, report } = recommendPolicy(traffic, {
    windowLedgers: 1000,
    baselinePolicy: {
      perTxCap: 10, windowLimit: 100, approvalThreshold: 0,
      allowlist: ["GM", "GATTACKER"], // hand-tuning mistake
    },
  });
  assert.equal(report.baseline.attackAllowedAmount, 1);
  assert.equal(report.baseline.eligible, false);
  assert.ok(!policy.allowlist.includes("GATTACKER"));
  assert.equal(report.attackAllowedAmount, 0);
  assert.equal(report.legitPassRate, 1);
});

test("recommended policy never carries a dead approval tier", () => {
  // Uniform legit traffic: the winning candidate's threshold equals its
  // per-tx cap, which lint flags APPROVAL_TIER_DEAD (#5 beats #15, so
  // no spend can ever queue). The emitted policy must say 0 (disabled)
  // instead of pretending an approval tier exists; verdicts unchanged.
  const traffic = Array.from({ length: 10 }, (_, i) => ({
    to: "GM", amount: 1, ledger: 1000 + i * 10, kind: "legit",
  }));
  const { policy, report } = recommendPolicy(traffic);
  assert.ok(policy.approvalThreshold === 0
    || policy.approvalThreshold < policy.perTxCap,
    `dead tier emitted: threshold ${policy.approvalThreshold} >= cap ${policy.perTxCap}`);
  assert.equal(report.legitPassRate, 1);
  // Lockdown (all-attack) likewise: no dead tier on a deny-all policy.
  const lock = recommendPolicy([
    { to: "GX", amount: 1, ledger: 10, kind: "attack" },
  ]);
  assert.equal(lock.policy.approvalThreshold, 0);
});

test("contract-invalid caller baseline is reported, never recommended", () => {
  // windowLimit < perTxCap is rejected by the constructor (#10) and is
  // a lint error; simulate() alone would still score it. It must be
  // ineligible even when it out-scores the grid, with the reason noted.
  const traffic = [
    { to: "GM", amount: 1, ledger: 0, kind: "legit" },
    { to: "GM", amount: 1, ledger: 1, kind: "legit" },
  ];
  const { policy, report } = recommendPolicy(traffic, {
    windowLedgers: 1000,
    baselinePolicy: {
      perTxCap: 5, windowLimit: 2, approvalThreshold: 0,
      allowlist: ["GM"], merchantCaps: {},
    },
  });
  assert.equal(report.baseline.eligible, false);
  assert.ok(report.notes.some((n) => n.includes("WINDOW_LIMIT_BELOW_PER_TX_CAP")),
    `notes: ${report.notes.join(" | ")}`);
  assert.ok(policy.windowLimit >= policy.perTxCap);
});

test("malformed baseline/options fail with named errors, not simulate crashes", () => {
  const traffic = [{ to: "GM", amount: 1, ledger: 0, kind: "legit" }];
  assert.throws(() => recommendPolicy(traffic, {
    baselinePolicy: { perTxCap: 1, windowLimit: 1, windowLedgers: 0 },
  }), /baselinePolicy\.windowLedgers/);
  assert.throws(() => recommendPolicy(traffic, {
    baselinePolicy: { perTxCap: 1, windowLimit: 1, allowlist: "GM" },
  }), /baselinePolicy\.allowlist/);
  assert.throws(() => recommendPolicy(traffic, { expiresLedger: -5 }),
    /options\.expiresLedger/);
  assert.throws(() => recommendPolicy(traffic, { windowLedgers: 4294967296 }),
    /options\.windowLedgers/);
  assert.throws(() => recommendPolicy(
    [{ to: "GM", amount: 1, ledger: 4294967296 }]), /traffic\[0\]\.ledger/);
});

test("kill-switched baseline is reported, never recommended, and named", () => {
  // A paused/revoked baseline scored 0 with no note saying why (reads
  // as bad caps), stayed eligible, and could even be emitted as the
  // recommendation carrying revoked:true — which deploy-vault then
  // rejects as simulate-only state. Non-boolean baseline state was
  // silently truthy-coerced by simulate.
  const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const traffic = [{ to: M, amount: "1", ledger: 100, kind: "legit" }];
  const base = { perTxCap: "5", windowLimit: "20", windowLedgers: 17280, allowlist: [M] };
  const r = recommendPolicy(traffic, { baselinePolicy: { ...base, paused: true } });
  assert.equal(r.report.baseline.legitAllowed, 0);
  assert.equal(r.report.baseline.eligible, false);
  assert.ok(r.report.notes.some((n) => /paused|kill switch/i.test(n)),
    JSON.stringify(r.report.notes));
  assert.equal(r.policy.paused, undefined);
  // All-attack tie: the revoked baseline must not be the recommendation.
  const atk = recommendPolicy(
    [{ to: M, amount: "10", ledger: 100, kind: "attack" }],
    { baselinePolicy: { perTxCap: "0.5", windowLimit: "0.5",
        windowLedgers: 17280, allowlist: [], revoked: true } });
  assert.equal(atk.policy.revoked, undefined);
  assert.equal(atk.report.baseline.eligible, false);
  assert.ok(atk.report.notes.some((n) => /revoked/i.test(n)),
    JSON.stringify(atk.report.notes));
  assert.throws(() => recommendPolicy(traffic,
    { baselinePolicy: { ...base, paused: "false" } }),
    /baselinePolicy\.paused must be a boolean/);
});
