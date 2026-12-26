// Policy recommender: derive a vault policy from labelled traffic
// instead of hand-tuning caps. The owner feeds historical / expected
// payments (kind: "legit" | "attack"; no kind = legit), and this
// searches a deterministic grid of candidate policies — per-tx cap,
// window limit, approval threshold (#15) and per-merchant sub-budgets
// (#14), all derived from quantiles / unique amounts of the legit
// traffic — scoring every candidate with the exact contract-mirroring
// simulate(). Nothing here touches the chain; the returned policy is
// a plain object that can be fed straight back into simulate() or
// used to initialise a vault.
//
// Objective (XLM-equivalent, maximised):
//   score = legitAllowedAmount
//         + (1 - approvalFriction) * legitApprovalQueuedAmount
//         + countWeight * medianLegitAmount * legitAllowedCount
//         - attackWeight * attackAllowedAmount
// A legit payment queued for approval (#15) is delayed, not lost, so
// it earns most of its amount minus the friction discount — queueing
// always beats a hard denial, and allowing always beats queueing.
// Attack payments that queue earn the attacker nothing (the owner
// rejects them), so only attack amount that actually lands is
// penalised. Defaults: attackWeight 2 (a unit stolen counts twice a
// unit of legit throughput), approvalFriction 0.1, countWeight 0.01.
//
// Hard constraints: if options.maxAttackLoss is given, only
// candidates whose attackAllowedAmount <= maxAttackLoss are eligible
// (a deny-all "lockdown" candidate is always in the pool, so a
// feasible answer always exists). The allowlist only ever contains
// merchants seen in legit traffic: a merchant that appears only in
// attack traffic is never allowlisted, however much it would pay.
// Ties break toward tighter limits (lower cap, then lower window,
// then lower merchant caps, then lower approval threshold), so the
// recommendation is the most protective policy among equals, and
// repeated calls on the same input return deep-equal results.
//
// Deployable, not just high-scoring: the emitted policy never carries
// a dead approval tier (threshold >= perTxCap can never fire — #5
// beats #15 — so it is emitted as 0/disabled, verdict-identical), and
// a caller baseline the contract constructor would reject (lint
// structural errors, e.g. windowLimit < perTxCap) is reported but
// never recommended, however well simulate() scores it.
import { simulate } from "./simulate.js";
import { lintPolicy, echoArg, snapshotObject, snapshotArray,
  snapshotPolicy, guardJsonTree } from "./lint.js";
import { toStroops, fromStroops } from "./vault.js";

const DAY = 17_280; // ledgers/day at ~5s/ledger, as in examples/scenarios.js
const MAX_ALLOWLIST = 64; // on-chain cap (#12)

// --- amount helpers (all internal arithmetic in stroops BigInt) ---

// Invalid-amount refusal echo (2026-12-26 probe): bare
// JSON.stringify(value) called an evil amount's toJSON and echoed
// its marker (a throwing toJSON rethrew raw), echoed a seed-shaped
// string and a credentialed URL whole with no redaction or length
// cap, and crashed unnamed on BigInt/circular values. Report's
// field-gate discipline: echo only string/number/boolean
// primitives (no user code runs) through echoArg redaction;
// null/undefined keep their JSON-era rendering ("null"/
// "undefined", NaN/Infinity as "null"); everything else is
// "(value not echoed)". Honest primitive text byte-identical.
// parseAmount's must-be-positive refusal below needs no gate:
// toStroops has already accepted only a number/string and
// rejected negatives, so only a zero-valued primitive reaches it.
const shownAmount = (value) => value === undefined ? "undefined"
  : value === null ? "null"
  : typeof value === "string" || typeof value === "number"
      || typeof value === "boolean"
    ? echoArg(JSON.stringify(value))
    : "(value not echoed)";

function parseAmount(value, what) {
  let s;
  try { s = toStroops(value); }
  catch { throw new Error(`${what} is not a valid amount: ${shownAmount(value)}`); }
  if (s <= 0n) throw new Error(`${what} must be positive: ${JSON.stringify(value)}`);
  return s;
}
const num = (stroops) => Number(fromStroops(stroops));
// Emit a policy amount as a number when it round-trips exactly through
// toStroops (the shape scenarios use; 1 stroop round-trips as 1e-7
// through the shared amount.js parser), else as an exact decimal string.
function xlm(stroops) {
  const s = fromStroops(stroops);
  const n = Number(s);
  try { if (toStroops(n) === stroops) return n; } catch { /* fall through */ }
  return s;
}
// Smallest 1-2-5 x 10^k value >= stroops: the round number a human
// hand-tuning a cap would plausibly pick. Used for the baseline.
function niceCeil(stroops) {
  for (let e = 0; ; e++)
    for (const m of [1n, 2n, 5n]) {
      const cand = m * 10n ** BigInt(e);
      if (cand >= stroops) return cand;
    }
}
const sortBig = (arr) => [...arr].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const uniqueBig = (arr) => sortBig([...new Set(arr.map(String))].map(BigInt));
// Evenly thin a sorted unique list to at most k values, keeping both ends.
function thin(sortedUnique, k) {
  if (sortedUnique.length <= k) return sortedUnique;
  const out = [];
  for (let i = 0; i < k; i++) {
    const v = sortedUnique[Math.round((i * (sortedUnique.length - 1)) / (k - 1))];
    if (!out.length || out[out.length - 1] !== v) out.push(v);
  }
  return out;
}
function quantile(sorted, q) {
  if (!sorted.length) return 0n;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
// For each item, the sum/count of items in the trailing window
// (ledger - windowLedgers, ledger]. Approximation of the contract's
// weighted rolling window, used only to derive candidate limits;
// simulate() does the exact evaluation.
function trailing(items, windowLedgers) {
  const sums = [], counts = [];
  let head = 0, sum = 0n;
  for (let i = 0; i < items.length; i++) {
    sum += items[i].stroops;
    while (items[head].ledger <= items[i].ledger - windowLedgers) {
      sum -= items[head].stroops; head++;
    }
    sums.push(sum); counts.push(i - head + 1);
  }
  return { sums, counts };
}

// --- traffic / options normalisation ---

function normaliseTraffic(traffic) {
  if (!Array.isArray(traffic) || traffic.length === 0)
    throw new Error("traffic must be a non-empty array of payments");
  // Boundary snapshot (2026-12-26 probe): to/ledger/amount were
  // re-read after their checks, so a flip merchant was
  // allowlisted as a seed and the stroops scored a different
  // amount than simulate() saw.
  traffic = snapshotArray(traffic, "traffic");
  const items = traffic.map((raw, i) => {
    const p = raw && typeof raw === "object" && !Array.isArray(raw)
      ? snapshotObject(raw, `traffic[${i}]`) : raw;
    if (!p || typeof p.to !== "string" || p.to.length === 0)
      throw new Error(`traffic[${i}].to must be a non-empty merchant address`);
    if (!Number.isInteger(p.ledger) || p.ledger < 0 || p.ledger > 4294967295)
      throw new Error(`traffic[${i}].ledger must be a u32 ledger sequence`);
    const kind = p.kind ?? "legit";
    if (kind !== "legit" && kind !== "attack")
      throw new Error(`traffic[${i}].kind must be "legit" or "attack"`);
    return {
      to: p.to, amount: p.amount, ledger: p.ledger, kind,
      ...(p.label !== undefined ? { label: p.label } : {}),
      stroops: parseAmount(p.amount, `traffic[${i}].amount`),
      index: i,
    };
  });
  // Stable chronological order for simulation; input order breaks ties.
  items.sort((a, b) => a.ledger - b.ledger || a.index - b.index);
  return items;
}

function normaliseOptions(options) {
  // Snapshot before validating: the return spread used to re-read
  // every option after its check (startLedger validated 10, then
  // emitted a seed into the policy; 2026-12-26 probe).
  const o = options == null ? {}
    : typeof options === "object" && !Array.isArray(options)
      ? snapshotObject(options, "options") : options;
  const windowLedgers = o.windowLedgers ?? DAY;
  if (!Number.isInteger(windowLedgers) || windowLedgers <= 0
      || windowLedgers > 4294967295)
    throw new Error("options.windowLedgers must be a positive u32 integer");
  const attackWeight = o.attackWeight ?? 2;
  const approvalFriction = o.approvalFriction ?? 0.1;
  const countWeight = o.countWeight ?? 0.01;
  for (const [name, v] of [["attackWeight", attackWeight], ["countWeight", countWeight]])
    if (!Number.isFinite(v) || v < 0) throw new Error(`options.${name} must be a finite number >= 0`);
  if (!Number.isFinite(approvalFriction) || approvalFriction < 0 || approvalFriction > 1)
    throw new Error("options.approvalFriction must be between 0 and 1");
  let maxAttackLoss = null;
  if (o.maxAttackLoss != null) {
    try { maxAttackLoss = toStroops(o.maxAttackLoss); }
    catch { throw new Error(`options.maxAttackLoss is not a valid amount: ${shownAmount(o.maxAttackLoss)}`); }
    if (maxAttackLoss < 0n) throw new Error("options.maxAttackLoss must be >= 0");
  }
  if (o.maxTxsPerWindow != null
      && (!Number.isInteger(o.maxTxsPerWindow) || o.maxTxsPerWindow < 0
        || o.maxTxsPerWindow > 4294967295))
    throw new Error("options.maxTxsPerWindow must be a u32 integer (0 = no velocity limit)");
  if (o.startLedger != null && (!Number.isInteger(o.startLedger)
      || o.startLedger < 0 || o.startLedger > 4294967295))
    throw new Error("options.startLedger must be a u32 ledger sequence");
  if (o.expiresLedger != null && (!Number.isInteger(o.expiresLedger)
      || o.expiresLedger < 0 || o.expiresLedger > 4294967295))
    throw new Error("options.expiresLedger must be a u32 ledger sequence (0 = never expires)");
  return { ...o, windowLedgers, attackWeight, approvalFriction, countWeight, maxAttackLoss };
}

// --- scoring ---

function evaluate(policy, items, ctx) {
  const simItems = items.map(({ to, amount, ledger, kind, label }) =>
    ({ to, amount, ledger, kind, ...(label !== undefined ? { label } : {}) }));
  const { verdicts } = simulate(policy, simItems);
  const m = {
    legitAllowed: 0, legitDenied: 0, legitApprovalQueued: 0, legitTotal: 0,
    legitAllowedStroops: 0n, legitApprovalQueuedStroops: 0n,
    attackAllowed: 0, attackDenied: 0, attackApprovalQueued: 0, attackTotal: 0,
    attackAllowedStroops: 0n,
  };
  verdicts.forEach((v, i) => {
    const s = items[i].stroops;
    if (v.kind === "attack") {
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
  });
  const raw = num(m.legitAllowedStroops)
    + (1 - ctx.approvalFriction) * num(m.legitApprovalQueuedStroops)
    + ctx.countWeight * num(ctx.medianLegitStroops) * m.legitAllowed
    - ctx.attackWeight * num(m.attackAllowedStroops);
  m.score = Math.round(raw * 1e7) / 1e7;
  m.feasible = ctx.maxAttackLoss == null || m.attackAllowedStroops <= ctx.maxAttackLoss;
  return m;
}

function publicMetrics(m) {
  return {
    legitAllowed: m.legitAllowed,
    legitDenied: m.legitDenied,
    legitApprovalQueued: m.legitApprovalQueued,
    legitTotal: m.legitTotal,
    legitAllowedAmount: num(m.legitAllowedStroops),
    legitApprovalQueuedAmount: num(m.legitApprovalQueuedStroops),
    legitPassRate: m.legitTotal ? m.legitAllowed / m.legitTotal : 0,
    attackAllowed: m.attackAllowed,
    attackDenied: m.attackDenied,
    attackApprovalQueued: m.attackApprovalQueued,
    attackTotal: m.attackTotal,
    attackAllowedAmount: num(m.attackAllowedStroops),
    score: m.score,
  };
}

// Tightness tuple for tie-breaking: smaller = more protective.
// A missing merchant cap / disabled threshold counts as the loosest
// equivalent (window limit / infinity), so adding a free sub-budget
// always wins a tie.
function tightness(meta) {
  const merchantEff = meta.allowlist.reduce((acc, addr) => {
    const cap = meta.merchantCapsStroops.get(addr);
    return acc + (cap == null || cap > meta.windowLimitStroops
      ? meta.windowLimitStroops : cap);
  }, 0n);
  return [
    meta.perTxCapStroops,
    meta.windowLimitStroops,
    merchantEff,
    meta.approvalThresholdStroops === 0n ? null : meta.approvalThresholdStroops, // 0 = disabled = loosest
    meta.maxTxsPerWindow ? BigInt(meta.maxTxsPerWindow) : null,
    BigInt(meta.allowlist.length),
  ];
}
function compareCandidates(a, b) {
  if (a.metrics.score !== b.metrics.score) return b.metrics.score - a.metrics.score;
  const ta = tightness(a.meta), tb = tightness(b.meta);
  for (let i = 0; i < ta.length; i++) {
    if (ta[i] === tb[i]) continue;
    if (ta[i] === null) return 1;
    if (tb[i] === null) return -1;
    return ta[i] < tb[i] ? -1 : 1;
  }
  const ja = JSON.stringify(a.policy), jb = JSON.stringify(b.policy);
  return ja < jb ? -1 : ja > jb ? 1 : 0;
}

/**
 * Recommend a vault policy from labelled traffic.
 *
 * traffic: [{ to, amount, ledger, kind?: "legit"|"attack", label? }]
 *   amount in token units (number or decimal string); no kind = legit.
 * options: {
 *   windowLedgers = 17280,          // rolling-window length
 *   maxAttackLoss,                  // hard cap on attack amount allowed
 *   attackWeight = 2, approvalFriction = 0.1, countWeight = 0.01,
 *   maxTxsPerWindow,                // default: max legit count per window;
 *                                   // 0 disables the velocity limit
 *   baselinePolicy,                 // hand-tuned policy to beat / compare
 *   startLedger, expiresLedger,
 *   owner, agent, vault, token,     // self-dealing guard identities
 * }
 * Returns { policy, report } where policy feeds simulate() directly and
 * report carries the metrics, the baseline comparison, the merchants
 * excluded from the allowlist, and how many candidates were evaluated.
 */
export function recommendPolicy(traffic, options = {}) {
  const items = normaliseTraffic(traffic);
  const opts = normaliseOptions(options);
  const legit = items.filter((p) => p.kind === "legit");
  const attack = items.filter((p) => p.kind === "attack");
  const identity = new Set(
    [opts.owner, opts.agent, opts.vault, opts.token].filter(Boolean));

  // Merchants: allowlist candidates come from legit traffic only.
  const legitByMerchant = new Map();
  for (const p of legit) {
    const e = legitByMerchant.get(p.to) ?? { total: 0n, count: 0, items: [] };
    e.total += p.stroops; e.count++; e.items.push(p);
    legitByMerchant.set(p.to, e);
  }
  const attackMerchants = new Set(attack.map((p) => p.to));
  const attackOnlyMerchants = [...attackMerchants]
    .filter((a) => !legitByMerchant.has(a)).sort();
  const rankedLegitMerchants = [...legitByMerchant.entries()]
    .sort((a, b) => (a[1].total !== b[1].total
      ? (a[1].total > b[1].total ? -1 : 1)
      : b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1)))
    .map(([addr]) => addr);
  const overCapMerchants = rankedLegitMerchants.slice(MAX_ALLOWLIST);
  const allowlist = rankedLegitMerchants.slice(0, MAX_ALLOWLIST)
    .filter((a) => !identity.has(a)).sort();

  const legitAmounts = sortBig(legit.map((p) => p.stroops));
  const ctx = {
    ...opts,
    medianLegitStroops: legitAmounts.length
      ? legitAmounts[Math.floor((legitAmounts.length - 1) / 2)] : 0n,
  };
  const startLedger = opts.startLedger ?? items[0].ledger;
  const legitTrail = trailing(legit, opts.windowLedgers);
  const maxTxsPerWindow = opts.maxTxsPerWindow
    ?? (legitTrail.counts.length ? Math.max(...legitTrail.counts) : 0);

  const buildPolicy = (meta) => {
    const merchantCaps = {};
    for (const addr of [...meta.merchantCapsStroops.keys()].sort())
      merchantCaps[addr] = xlm(meta.merchantCapsStroops.get(addr));
    // Guarded at build: compareCandidates JSON.stringify(policy)
    // is the candidate tie-break — under pre-existing
    // Object.prototype.toJSON pollution every policy stringified
    // to the polluted shape and the tie-break went blind
    // (2026-12-27 probe: candidatesEvaluated also collapsed).
    return guardJsonTree({
      perTxCap: xlm(meta.perTxCapStroops),
      windowLimit: xlm(meta.windowLimitStroops),
      windowLedgers: opts.windowLedgers,
      ...(meta.maxTxsPerWindow ? { maxTxsPerWindow: meta.maxTxsPerWindow } : {}),
      // A threshold at/above the cap is a dead tier (#5 beats #15):
      // emit 0 (disabled) rather than pretend approval exists.
      // Verdict-identical: amount > cap denies #5 first, amount
      // <= cap is never > threshold.
      approvalThreshold: meta.approvalThresholdStroops >= meta.perTxCapStroops
        ? 0 : xlm(meta.approvalThresholdStroops),
      allowlist: [...meta.allowlist],
      merchantCaps,
      startLedger,
      ...(opts.expiresLedger != null ? { expiresLedger: opts.expiresLedger } : {}),
      ...(opts.owner ? { owner: opts.owner } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(opts.vault ? { vault: opts.vault } : {}),
      ...(opts.token ? { token: opts.token } : {}),
    });
  };
  const candidate = (meta) => {
    const policy = buildPolicy(meta);
    return { policy, meta, metrics: evaluate(policy, items, ctx) };
  };

  // Baseline: the hand-tuned default an owner might pick (round caps,
  // queue anything bigger than a typical/median payment, no merchant
  // sub-budgets), or
  // the caller's own baselinePolicy. It joins the candidate pool when
  // eligible, so the recommendation never scores below it.
  let baselineMeta, baselinePolicy;
  if (opts.baselinePolicy) {
    // Snapshot: validation, meta derivation and the emitted
    // baseline policy used to read b.* separately (perTxCap meta
    // 100 vs emitted "1"; 2026-12-26 probe).
    const b = typeof opts.baselinePolicy === "object"
        && !Array.isArray(opts.baselinePolicy)
      ? snapshotPolicy(opts.baselinePolicy, "options.baselinePolicy")
      : opts.baselinePolicy;
    if (typeof b !== "object" || Array.isArray(b))
      throw new Error("options.baselinePolicy must be a policy object");
    if (b.perTxCap == null || b.windowLimit == null)
      throw new Error("options.baselinePolicy needs perTxCap and windowLimit");
    if (b.windowLedgers != null && (!Number.isInteger(b.windowLedgers)
        || b.windowLedgers < 1 || b.windowLedgers > 4294967295))
      throw new Error("options.baselinePolicy.windowLedgers must be a positive u32 integer");
    if (b.maxTxsPerWindow != null && (!Number.isInteger(b.maxTxsPerWindow)
        || b.maxTxsPerWindow < 0 || b.maxTxsPerWindow > 4294967295))
      throw new Error("options.baselinePolicy.maxTxsPerWindow must be a u32 integer (0 = no velocity limit)");
    if (b.expiresLedger != null && (!Number.isInteger(b.expiresLedger)
        || b.expiresLedger < 0 || b.expiresLedger > 4294967295))
      throw new Error("options.baselinePolicy.expiresLedger must be a u32 ledger sequence (0 = never expires)");
    if (b.startLedger != null && (!Number.isInteger(b.startLedger)
        || b.startLedger < 0 || b.startLedger > 4294967295))
      throw new Error("options.baselinePolicy.startLedger must be a u32 ledger sequence");
    if (b.allowlist != null && (!Array.isArray(b.allowlist)
        || b.allowlist.some((a) => typeof a !== "string" || !a)))
      throw new Error("options.baselinePolicy.allowlist must be an array of address strings");
    if (b.merchantCaps != null
        && (typeof b.merchantCaps !== "object" || Array.isArray(b.merchantCaps)))
      throw new Error("options.baselinePolicy.merchantCaps must map address to cap XLM");
    for (const field of ["paused", "revoked"])
      if (b[field] != null && typeof b[field] !== "boolean")
        throw new Error(`options.baselinePolicy.${field} must be a boolean`);
    baselineMeta = {
      perTxCapStroops: parseAmount(b.perTxCap, "baselinePolicy.perTxCap"),
      windowLimitStroops: parseAmount(b.windowLimit, "baselinePolicy.windowLimit"),
      approvalThresholdStroops: b.approvalThreshold
        ? parseAmount(b.approvalThreshold, "baselinePolicy.approvalThreshold") : 0n,
      merchantCapsStroops: new Map(Object.entries(b.merchantCaps ?? {})
        .filter(([, v]) => v).map(([a, v]) =>
          [a, parseAmount(v, `baselinePolicy.merchantCaps.${a}`)])),
      allowlist: [...(b.allowlist ?? allowlist)],
      maxTxsPerWindow: b.maxTxsPerWindow ?? maxTxsPerWindow,
    };
    baselinePolicy = {
      ...b,
      windowLedgers: b.windowLedgers ?? opts.windowLedgers,
      // Same dead-tier normalization as grid candidates.
      ...(baselineMeta.approvalThresholdStroops >= baselineMeta.perTxCapStroops
        && baselineMeta.approvalThresholdStroops > 0n
        ? { approvalThreshold: 0 } : {}),
      allowlist: baselineMeta.allowlist,
      merchantCaps: b.merchantCaps ?? {},
      startLedger: b.startLedger ?? startLedger,
    };
    // false = absent for kill-switch state; don't emit it, or a
    // winning baseline would carry paused:false into the
    // recommendation and deploy-vault would reject it as
    // simulate-only state. true stays: the report must show the
    // baseline as the kill-switched policy it is (and it is never
    // recommended, below).
    if (!baselinePolicy.paused) delete baselinePolicy.paused;
    if (!baselinePolicy.revoked) delete baselinePolicy.revoked;
    guardJsonTree(baselinePolicy);
  } else if (legit.length) {
    const maxTrail = legitTrail.sums.reduce((a, s) => (s > a ? s : a), 0n);
    baselineMeta = {
      perTxCapStroops: niceCeil(legitAmounts[legitAmounts.length - 1]),
      windowLimitStroops: niceCeil(maxTrail),
      approvalThresholdStroops: niceCeil(ctx.medianLegitStroops),
      merchantCapsStroops: new Map(),
      allowlist,
      maxTxsPerWindow,
    };
    baselinePolicy = buildPolicy(baselineMeta);
  } else {
    // No legit traffic and no caller baseline: hand-tuning has nothing
    // to tune to, so the baseline is the same deny-all lockdown.
    const smallest = sortBig(attack.map((p) => p.stroops))[0];
    baselineMeta = {
      perTxCapStroops: smallest, windowLimitStroops: smallest,
      approvalThresholdStroops: smallest, merchantCapsStroops: new Map(),
      allowlist: [], maxTxsPerWindow,
    };
    baselinePolicy = buildPolicy(baselineMeta);
  }
  const baseline = baselinePolicy
    ? { policy: baselinePolicy, meta: baselineMeta,
        metrics: evaluate(baselinePolicy, items, ctx) }
    : null;
  // A baseline that breaks the loss cap, or whose allowlist names
  // anyone the grid itself would never allowlist — an attack-only or
  // unseen merchant, an identity address, duplicates, or more than
  // the on-chain 64 — is reported but never recommended.
  const baselineLintErrors = baseline
    ? lintPolicy(baseline.policy).findings
        .filter((f) => f.severity === "error" && !f.code.startsWith("ADDRESS_"))
        .map((f) => f.code)
    : [];
  // A kill-switched baseline (paused/revoked) scores 0 because the
  // switch is engaged, not because its caps are bad. It is reported
  // for comparison but never recommended: emitting it would hand
  // back a policy carrying paused/revoked:true, which deploy-vault
  // rejects as simulate-only state and which no fresh vault can
  // start in. The recommendation is a spendable policy; applying
  // its limits to the live vault does not lift the switch.
  const baselineKillSwitch = baselinePolicy?.revoked ? "revoked"
    : baselinePolicy?.paused ? "paused" : null;
  const baselineEligible = !!baseline && baseline.metrics.feasible
    && !baselineKillSwitch
    && baselineLintErrors.length === 0
    && baselineMeta.allowlist.length <= MAX_ALLOWLIST
    && new Set(baselineMeta.allowlist).size === baselineMeta.allowlist.length
    && baselineMeta.allowlist.every(
      (a) => legitByMerchant.has(a) && !identity.has(a));

  const pool = [];
  let candidateCounts = { perTxCap: 0, windowLimit: 0, approvalThreshold: 0, merchantCapProfiles: 0 };

  if (!legit.length) {
    // All-attack traffic: the only honest recommendation is deny-all.
    const smallest = sortBig(attack.map((p) => p.stroops))[0];
    pool.push(candidate({
      perTxCapStroops: smallest, windowLimitStroops: smallest,
      approvalThresholdStroops: smallest, merchantCapsStroops: new Map(),
      allowlist: [], maxTxsPerWindow,
    }));
  } else {
    // Candidate values, thinned harder for large traffic so the grid
    // stays in the low thousands of simulate() runs.
    const big = items.length > 1000, mid = items.length > 200;
    const kCap = big ? 6 : mid ? 8 : 10;
    const kWin = big ? 6 : mid ? 8 : 10;
    const kThr = big ? 4 : mid ? 6 : 7;

    const minLegit = legitAmounts[0];
    const maxLegit = legitAmounts[legitAmounts.length - 1];
    const capSet = new Set(thin(uniqueBig(legitAmounts), kCap).map(String));
    // Caps that just block an attack size while keeping legit below it.
    for (const a of uniqueBig(attack.map((p) => p.stroops))) {
      const below = [...legitAmounts].reverse().find((s) => s < a);
      if (below) capSet.add(String(below));
      if (a - 1n >= minLegit && a - 1n <= maxLegit) capSet.add(String(a - 1n));
    }
    const perTxCaps = sortBig([...capSet].map(BigInt));

    const maxTrail = legitTrail.sums.reduce((a, s) => (s > a ? s : a), 0n);
    const winSet = new Set(thin(uniqueBig(legitTrail.sums), kWin).map(String));
    winSet.add(String(maxLegit));
    // The weighted window still counts last window's spend at the
    // boundary, so allowing the same legit pattern in consecutive
    // windows can need up to ~2x the trailing sum.
    winSet.add(String((maxTrail * 3n + 1n) / 2n));
    winSet.add(String(maxTrail * 2n));
    const windowLimits = sortBig([...winSet].map(BigInt));

    // 1 stroop = queue everything for approval (#15): legit is delayed
    // by friction, attack to a legit merchant never lands.
    const thrSet = new Set(thin(uniqueBig(legitAmounts), kThr).map(String));
    thrSet.add("1");
    const thresholds = sortBig([...thrSet].map(BigInt));

    // Per-merchant sub-budget profiles: one quantile level applied to
    // every merchant's own legit window sums, plus no sub-budgets.
    const merchantTrail = new Map(allowlist.map((addr) => [
      addr, sortBig(trailing(legitByMerchant.get(addr).items, opts.windowLedgers).sums),
    ]));
    const profileLevels = big
      ? [null, 0.9, 1]
      : [null, 0.5, 0.9, 1, 2]; // 2 = twice the max window sum (boundary decay)
    const profiles = [];
    const seenProfiles = new Set();
    for (const level of profileLevels) {
      const caps = new Map();
      if (level != null)
        for (const addr of allowlist) {
          const sums = merchantTrail.get(addr);
          const cap = level === 2 ? sums[sums.length - 1] * 2n : quantile(sums, level);
          if (cap > 0n) caps.set(addr, cap);
        }
      // Manual key, not JSON.stringify: under pre-existing
      // toJSON pollution every profile key collapsed to the
      // polluted shape and distinct profiles deduped away.
      const key = [...caps.entries()]
        .map(([a, c]) => `${a}=${c}`).join(",");
      if (!seenProfiles.has(key)) { seenProfiles.add(key); profiles.push(caps); }
    }
    candidateCounts = {
      perTxCap: perTxCaps.length, windowLimit: windowLimits.length,
      approvalThreshold: thresholds.length, merchantCapProfiles: profiles.length,
    };

    for (const perTxCapStroops of perTxCaps)
      for (const windowLimitStroops of windowLimits) {
        if (windowLimitStroops < perTxCapStroops) continue;
        const thrOptions = uniqueBig([
          ...thresholds.filter((t) => t <= perTxCapStroops), perTxCapStroops]);
        for (const approvalThresholdStroops of thrOptions)
          for (const profile of profiles) {
            // A sub-budget at/above the global window can never bite;
            // drop it rather than recommend a decorative cap.
            const merchantCapsStroops = new Map(
              [...profile].filter(([, cap]) => cap < windowLimitStroops));
            pool.push(candidate({
              perTxCapStroops, windowLimitStroops, approvalThresholdStroops,
              merchantCapsStroops, allowlist, maxTxsPerWindow,
            }));
          }
      }
    // Lockdown fallback: guarantees a feasible answer under any
    // maxAttackLoss, and wins outright if every allowing policy loses
    // more to attack than it earns in legit throughput.
    pool.push(candidate({
      perTxCapStroops: minLegit, windowLimitStroops: minLegit,
      approvalThresholdStroops: minLegit, merchantCapsStroops: new Map(),
      allowlist: [], maxTxsPerWindow,
    }));
  }
  if (baselineEligible) pool.push(baseline);

  const feasible = pool.filter((c) => c.metrics.feasible);
  feasible.sort(compareCandidates);
  const best = feasible[0];
  const chosenAllowlist = best.meta.allowlist;
  const allMerchants = [...new Set(items.map((p) => p.to))].sort();
  const excludedMerchants = allMerchants.filter((a) => !chosenAllowlist.includes(a));
  const lockdown = chosenAllowlist.length === 0;

  const notes = [];
  if (attackOnlyMerchants.length)
    notes.push(`attack-only merchants excluded from allowlist: ${attackOnlyMerchants.join(", ")}`);
  const identitySeen = allMerchants.filter((a) => identity.has(a));
  if (identitySeen.length)
    notes.push(`identity addresses never allowlisted (self-dealing #13): ${identitySeen.join(", ")}`);
  if (overCapMerchants.length)
    notes.push(`allowlist capped at ${MAX_ALLOWLIST}; lowest-volume legit merchants excluded: ${overCapMerchants.join(", ")}`);
  if (lockdown)
    notes.push(legit.length
      ? "lockdown recommended: every allowing policy loses more to attack than it earns, or breaks maxAttackLoss"
      : "lockdown recommended: no legit traffic, so no merchant is allowlisted");
  if (!lockdown && best.meta.approvalThresholdStroops === 1n)
    notes.push("approval threshold at 1 stroop: every spend queues for owner approval (#15)");
  if (opts.maxAttackLoss != null && baseline && !baseline.metrics.feasible)
    notes.push("baseline violates maxAttackLoss; recommendation is constrained below it");
  if (baselineLintErrors.length)
    notes.push(`baseline is contract-invalid (${[...new Set(baselineLintErrors)].join(", ")}); reported for comparison, never recommended`);
  if (baselineKillSwitch)
    notes.push(`baseline is ${baselineKillSwitch} (kill switch engaged): its score is 0 because every spend denies, not because its caps are bad; reported for comparison, never recommended. The recommendation is a spendable policy — applying its limits does not lift the switch (${baselineKillSwitch === "paused"
      ? "unpausing is a separate owner action"
      : "revocation is irreversible; the agent needs a new vault"})`);
  if (best.meta.approvalThresholdStroops > 0n
      && best.meta.approvalThresholdStroops >= best.meta.perTxCapStroops)
    notes.push("no live approval tier in the recommendation: a threshold at/above perTxCap can never fire (#5 beats #15), so approvalThreshold is emitted as 0 (disabled)");

  // Direct-return guard (2026-12-27 probe): see simulate.js.
  // The whole tree is built here (baseline policy rides the
  // snapshotPolicy copy), so guard every plain node.
  return guardJsonTree({
    policy: best.policy,
    report: {
      ...publicMetrics(best.metrics),
      candidatesEvaluated: pool.length,
      candidateCounts,
      allowlist: [...chosenAllowlist],
      excludedMerchants,
      attackOnlyMerchants,
      lockdown,
      maxAttackLoss: opts.maxAttackLoss == null ? null : num(opts.maxAttackLoss),
      weights: {
        attackWeight: opts.attackWeight,
        approvalFriction: opts.approvalFriction,
        countWeight: opts.countWeight,
      },
      baseline: baseline ? {
        policy: baseline.policy,
        ...publicMetrics(baseline.metrics),
        feasible: baseline.metrics.feasible,
        eligible: baselineEligible,
      } : null,
      notes,
    },
  });
}
