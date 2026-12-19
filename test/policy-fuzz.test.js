// Adversarial fuzz over the pure policy layer: lint / diff /
// dashboard preview. Deterministic (fixed seed, mulberry32) so a
// failure reproduces exactly; no dependencies. Invariants:
//  L1 lintPolicy(object) never throws; ok=true => contract-deployable
//     shape (cap>0, limit>=cap, thr>=0, u32s, allowlist<=64 unique no
//     self-dealing, merchantCaps in [0,i128], ceiling bounds).
//  L2 ceiling monotone in each limit knob.
//  D1 diffPolicies never throws (any input incl BigInt/circular).
//  D2 safeWithoutReview=true => independent semantic oracle: no guard
//     weaker on the new side (incl. approval-tier liveness).
//  D3 single-field weakening mutations always flagged weakening.
//  P1 buildPreview never throws on arbitrary params; safe => oracle.
//  P2 policyFromState never throws on malformed state.
import { lintPolicy, parseStroops, checkStrKey } from "../src/lint.js";
import { diffPolicies } from "../src/diff.js";
import { buildPreview, policyFromState } from "../src/dashboard.js";
import { test } from "node:test";
import assert from "node:assert/strict";

test("policy fuzz: lint/diff/preview fail closed under adversarial inputs", () => {
  const SEED = 20261219;
  let s = SEED >>> 0;
  const rnd = () => { s |= 0; s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const ri = (n) => Math.floor(rnd() * n);
  const pick = (a) => a[ri(a.length)];
  const chance = (p) => rnd() < p;

  const ADDRS = [
    "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B",
    "GA34XXDFDSHABHFHHLQJPZM5MG23YKKRII27SOQDAGN3G7FXQUJ6EX6S",
    "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q",
    "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK",
    "CA4PQ2AUFJVCSK4TXCPAVT2YGRPHC667GANOVKRO2P3C4LJNI5QIB6GA",
    "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW",
  ];
  const MUXED = "MACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QAAAAAAAAAAAFLBZ2";
  const BAD_ADDRS = ["", "G", "hello", ADDRS[0].slice(0, 55), ADDRS[0].toLowerCase(),
    ADDRS[0].slice(0, 55) + "A", "S" + ADDRS[0].slice(1), "__proto__", "constructor",
    "G".repeat(5000), "５６", null, 42, {}, [], true, 10n];
  const CHAOS_SCALARS = [null, undefined, NaN, Infinity, -Infinity, -1, 0, 1e308, -1e308,
    5e-324, 0.30000000000000004, "abc", "", " ", "1e999", "1e-999", "-5", "+5", ".5", "5.",
    "0x10", "1_000", "٥", "５", "9".repeat(300), "0.00000001", "1e40", "170141183460469231731687303715884105727",
    true, false, {}, [], [1], 10n, -10n, Symbol.iterator ? "sym-skip" : 0];
  const U32_CHAOS = [0, 1, -1, 1.5, NaN, Infinity, 4294967295, 4294967296, "17280", null, 10n, {}, [], 1e21];

  const xlm = (stroops) => { // exact decimal string from stroop count (Number, small)
    const v = BigInt(stroops); const neg = v < 0n; const a = neg ? -v : v;
    const frac = (a % 10000000n).toString().padStart(7, "0").replace(/0+$/, "");
    return (neg ? "-" : "") + (a / 10000000n).toString() + (frac ? "." + frac : "");
  };
  const amtStr = (maxXlm = 1000) => xlm(ri(maxXlm * 10000000));

  function validPolicy() {
    const cap = 1 + ri(500 * 10000000);            // stroops
    const limit = cap + ri(2000 * 10000000);
    const p = { perTxCap: xlm(cap), windowLimit: xlm(limit),
      windowLedgers: pick([1, 100, 17280, 120960, 4294967295]) };
    if (chance(0.7)) p.maxTxsPerWindow = pick([0, 1, 5, 50, 1000]);
    if (chance(0.7)) p.approvalThreshold = xlm(pick([0, Math.floor(cap / 2), cap - 1, cap, cap * 2]));
    const pool = [...ADDRS].sort(() => rnd() - 0.5);
    p.allowlist = pool.slice(0, ri(5));
    if (chance(0.6)) { p.merchantCaps = {};
      for (const m of pool.slice(0, ri(5))) p.merchantCaps[m] = xlm(ri(600 * 10000000)); }
    if (chance(0.4)) p.expiresLedger = pick([0, 1000000, 50000000]);
    if (chance(0.4)) p.balance = amtStr(5000);
    if (chance(0.5)) { p.owner = ADDRS[2]; p.agent = ADDRS[3]; p.vault = ADDRS[4]; p.token = ADDRS[5]; }
    return p;
  }
  function chaosPolicy() {
    const p = {};
    for (const f of ["perTxCap", "windowLimit", "approvalThreshold", "balance"])
      if (chance(0.85)) p[f] = chance(0.5) ? amtStr() : pick(CHAOS_SCALARS);
    for (const f of ["windowLedgers", "maxTxsPerWindow", "expiresLedger"])
      if (chance(0.85)) p[f] = chance(0.5) ? pick([1, 17280, 0, 50]) : pick(U32_CHAOS);
    if (chance(0.85)) p.allowlist = chance(0.3) ? pick(CHAOS_SCALARS)
      : Array.from({ length: ri(8) }, () => chance(0.6) ? pick(ADDRS) : pick(BAD_ADDRS));
    if (chance(0.7)) {
      if (chance(0.2)) p.merchantCaps = pick(CHAOS_SCALARS);
      else { p.merchantCaps = {};
        for (let i = 0; i < ri(5); i++)
          p.merchantCaps[chance(0.6) ? pick(ADDRS) : String(pick(BAD_ADDRS))] =
            chance(0.5) ? amtStr() : pick(CHAOS_SCALARS); }
    }
    for (const f of ["owner", "agent", "vault", "token"])
      if (chance(0.5)) p[f] = chance(0.6) ? pick(ADDRS) : pick(BAD_ADDRS);
    if (chance(0.2)) p[pick(["startLedger", "extra", "__proto__x", "note"])] =
      pick([1, 999999, "x", null, 10n, { a: 1 }]);
    if (chance(0.05)) { const c = { a: 1 }; c.self = c; p.circ = c; }
    return p;
  }
  const mutate = (p) => { // random field mutations on a valid policy
    const q = JSON.parse(JSON.stringify(p));
    const n = 1 + ri(3);
    for (let i = 0; i < n; i++) {
      const f = pick(["perTxCap", "windowLimit", "approvalThreshold", "windowLedgers",
        "maxTxsPerWindow", "expiresLedger", "allowlist", "merchantCaps", "owner", "agent", "balance"]);
      if (["perTxCap", "windowLimit", "approvalThreshold", "balance"].includes(f))
        q[f] = amtStr(3000);
      else if (f === "windowLedgers") q[f] = pick([1, 100, 17280, 999999]);
      else if (f === "maxTxsPerWindow") q[f] = pick([0, 1, 5, 50, 500]);
      else if (f === "expiresLedger") q[f] = pick([0, 1000000, 90000000]);
      else if (f === "allowlist") q[f] = [...ADDRS].sort(() => rnd() - 0.5).slice(0, ri(6));
      else if (f === "merchantCaps") { q[f] = {};
        for (const m of ADDRS.slice(0, ri(5))) if (chance(0.7)) q[f][m] = amtStr(800); }
      else q[f] = pick(ADDRS);
    }
    return q;
  };

  const violations = []; const counts = {};
  const fail = (kind, detail, ctx) => { counts[kind] = (counts[kind] ?? 0) + 1;
    if (violations.filter(v => v.kind === kind).length < 3)
      violations.push({ kind, detail, ctx: safeCtx(ctx) }); };
  const safeCtx = (x) => { try { return JSON.stringify(x, (k, v) => typeof v === "bigint" ? v + "n" : v)?.slice(0, 400); }
    catch { return String(x).slice(0, 200); } };
  let cases = 0;

  // --- semantic oracle: is `n` guard-wise no weaker than `o`? ---------
  const I128_MAX = 2n ** 127n - 1n;
  function oracleNoWeaker(o, n) {
    const amt = (p, f, dflt) => p[f] == null ? dflt : parseStroops(p[f]);
    const capO = amt(o, "perTxCap"), capN = amt(n, "perTxCap");
    if (capN > capO) return "perTxCap raised";
    if (amt(n, "windowLimit") > amt(o, "windowLimit")) return "windowLimit raised";
    if ((n.windowLedgers ?? 0) < (o.windowLedgers ?? 0)) return "window shortened";
    const mtO = o.maxTxsPerWindow ?? 0, mtN = n.maxTxsPerWindow ?? 0;
    if (mtN === 0 && mtO !== 0) return "velocity removed";
    if (mtO !== 0 && mtN > mtO) return "velocity raised";
    const thrO = amt(o, "approvalThreshold", 0n), thrN = amt(n, "approvalThreshold", 0n);
    const liveO = thrO > 0n && thrO < capO, liveN = thrN > 0n && thrN < capN;
    if (liveO && !liveN) return "approval tier died";
    if (liveO && thrN > thrO) return "approval threshold raised";
    if (thrO > 0n && thrN === 0n) return "approval tier removed";
    const alO = new Set(o.allowlist ?? []), alN = new Set(n.allowlist ?? []);
    for (const a of alN) if (!alO.has(a)) return "allowlist added " + a;
    const caps = (p) => new Map(Object.entries(p.merchantCaps ?? {})
      .map(([k, v]) => [k, parseStroops(v)]));
    const cO = caps(o), cN = caps(n);
    for (const m of new Set([...alO, ...alN])) {
      const ov = cO.get(m) ?? 0n, nv = cN.get(m) ?? 0n;
      if (nv === 0n && ov > 0n) return "merchant cap removed " + m;
      if (ov > 0n && nv > ov) return "merchant cap raised " + m;
    }
    const exO = o.expiresLedger ?? 0, exN = n.expiresLedger ?? 0;
    if (exN === 0 && exO !== 0) return "expiry removed";
    if (exO !== 0 && exN > exO) return "expiry extended";
    if ((o.owner ?? null) !== (n.owner ?? null)) return "owner changed";
    if ((o.agent ?? null) !== (n.agent ?? null)) return "agent changed";
    if ((o.vault ?? null) !== (n.vault ?? null)) return "vault changed";
    if ((o.token ?? null) !== (n.token ?? null)) return "token changed";
    const ceilO = BigInt(lintPolicy(o).summary.effectiveWindowCeilingStroops);
    const ceilN = BigInt(lintPolicy(n).summary.effectiveWindowCeilingStroops);
    if (ceilN > ceilO) return "effective ceiling raised";
    return null;
  }

  // --- L1: lint chaos --------------------------------------------------
  for (let i = 0; i < 6000; i++) {
    cases++;
    const p = chaosPolicy();
    let r;
    try { r = lintPolicy(p); } catch (e) { fail("L1 lint threw", e.message, p); continue; }
    if (!r.ok) continue;
    // ok => deployable shape
    try {
      const cap = parseStroops(p.perTxCap), limit = parseStroops(p.windowLimit);
      const thr = p.approvalThreshold == null ? 0n : parseStroops(p.approvalThreshold);
      const ceil = BigInt(r.summary.effectiveWindowCeilingStroops);
      if (cap <= 0n) fail("L1 ok but cap<=0", "", p);
      if (limit < cap) fail("L1 ok but limit<cap", "", p);
      if (thr < 0n || thr > I128_MAX) fail("L1 ok but thr out of range", "", p);
      if (cap > I128_MAX || limit > I128_MAX) fail("L1 ok but amount > i128", "", p);
      if (ceil > limit || ceil < 0n) fail("L1 ceiling out of [0,limit]", String(ceil), p);
      const mt = p.maxTxsPerWindow ?? 0;
      if (mt > 0 && ceil > BigInt(mt) * cap) fail("L1 ceiling > velocity", "", p);
      const al = [...new Set(p.allowlist ?? [])];
      if (al.length > 64) fail("L1 ok but allowlist >64", "", p);
      const ids = ["owner", "agent", "vault", "token"].map((k) => p[k]).filter((x) => typeof x === "string" && x);
      if (new Set(ids).size !== ids.length) fail("L1 ok but identity collapse", "", p);
      for (const a of al) if (ids.includes(a)) fail("L1 ok but self-dealing", a, p);
      const mc = p.merchantCaps ?? {};
      let allCapped = al.length > 0, sum = 0n;
      for (const [m, v] of Object.entries(mc)) {
        const cv = parseStroops(v);
        if (cv < 0n || cv > I128_MAX) fail("L1 ok but merchantCap out of [0,i128]", m + "=" + v, p);
        if (ids.includes(m)) fail("L1 ok but merchantCap self-dealing", m, p);
      }
      for (const a of al) { const cv = mc[a] == null ? 0n : parseStroops(mc[a]);
        if (cv <= 0n) allCapped = false; else sum += cv; }
      if (allCapped && ceil > sum) fail("L1 ceiling > caps sum", "", p);
      for (const f of ["owner", "agent", "vault", "token"]) if (p[f] != null) {
        const k = checkStrKey(p[f]);
        if (k.error || k.kind === "secret") fail("L1 ok but bad " + f, safeCtx(p[f]), p);
        if ((f === "vault" || f === "token") && k.kind !== "contract")
          fail("L1 ok but " + f + " not contract", "", p);
      }
    } catch (e) { fail("L1 oracle error on ok policy", e.message, p); }
  }

  // --- L2: ceiling monotonicity ---------------------------------------
  for (let i = 0; i < 3000; i++) {
    cases++;
    const p = validPolicy();
    const r0 = lintPolicy(p); if (!r0.ok) continue;
    const c0 = BigInt(r0.summary.effectiveWindowCeilingStroops);
    const q = JSON.parse(JSON.stringify(p));
    const knob = pick(["windowLimit", "perTxCap", "maxTxsPerWindow", "merchantCap"]);
    if (knob === "windowLimit") q.windowLimit = xlm(Number(parseStroops(q.windowLimit)) + ri(1000 * 10000000));
    else if (knob === "perTxCap") { const nv = Number(parseStroops(q.perTxCap)) + ri(100 * 10000000);
      if (BigInt(nv) > parseStroops(q.windowLimit)) continue; q.perTxCap = xlm(nv); }
    else if (knob === "maxTxsPerWindow") { if (!q.maxTxsPerWindow) continue;
      q.maxTxsPerWindow += 1 + ri(50); }
    else { const ms = Object.keys(q.merchantCaps ?? {}); if (!ms.length) continue;
      const m = pick(ms); q.merchantCaps[m] = xlm(Number(parseStroops(q.merchantCaps[m])) + ri(500 * 10000000)); }
    const r1 = lintPolicy(q); if (!r1.ok) continue;
    if (BigInt(r1.summary.effectiveWindowCeilingStroops) < c0)
      fail("L2 ceiling decreased when " + knob + " raised", "", { p, q });
  }

  // --- D1+D2: diff valid mutations + oracle ----------------------------
  for (let i = 0; i < 6000; i++) {
    cases++;
    const o = validPolicy(), n = mutate(o);
    let d;
    try { d = diffPolicies(o, n); } catch (e) { fail("D1 diff threw (valid)", e.message, { o, n }); continue; }
    if (d.ok && d.verdict.safeWithoutReview) {
      const w = oracleNoWeaker(o, n);
      if (w) fail("D2 safe but weaker: " + w, "", { o, n });
    }
    if (d.ok && d.verdict.weakening === 0 && !d.verdict.safeWithoutReview
        && !d.changes.some((c) => c.needsReview))
      fail("D2 unsafe without weakening/needsReview", "", { o, n });
    // symmetry: both directions safe => caps/limits equal
    if (d.ok && d.verdict.safeWithoutReview) {
      const back = diffPolicies(n, o);
      if (back.ok && back.verdict.safeWithoutReview
          && (parseStroops(o.perTxCap) !== parseStroops(n.perTxCap)
           || parseStroops(o.windowLimit) !== parseStroops(n.windowLimit)))
        fail("D2 both-safe but cap/limit differ", "", { o, n });
    }
  }

  // --- D1: diff chaos ---------------------------------------------------
  for (let i = 0; i < 4000; i++) {
    cases++;
    const o = chance(0.5) ? validPolicy() : chaosPolicy();
    const n = chance(0.5) ? validPolicy() : chaosPolicy();
    let d;
    try { d = diffPolicies(o, n); } catch (e) { fail("D1 diff threw (chaos)", e.message, { o, n }); continue; }
    if (d.ok) {
      if (!lintPolicy(o).ok || !lintPolicy(n).ok)
        fail("D1 diff ok but a side fails lint", "", { o, n });
      if (d.verdict.safeWithoutReview) {
        try { const w = oracleNoWeaker(o, n);
          if (w) fail("D2(chaos) safe but weaker: " + w, "", { o, n });
        } catch (e) { fail("D2(chaos) oracle error on safe diff", e.message, { o, n }); }
      }
    } else if (d.verdict.safeWithoutReview || d.verdict.level !== "invalid")
      fail("D1 invalid diff not fail-closed", safeCtx(d.verdict), { o, n });
  }
  // non-object inputs
  for (const bad of [null, undefined, 42, "x", [], true, 10n])
    for (const bad2 of [null, validPolicy(), []]) {
      cases++;
      try { const d = diffPolicies(bad, bad2);
        if (d.ok || d.verdict.safeWithoutReview) fail("D1 non-object diff not invalid", "", { bad: String(bad) });
      } catch (e) { fail("D1 diff threw on non-object", e.message, { bad: String(bad) }); }
    }

  // --- D3: single-field weakening completeness --------------------------
  const weakenings = [
    ["cap up", (q) => { q.perTxCap = xlm(Number(parseStroops(q.perTxCap)) * 2 + 1);
       if (parseStroops(q.perTxCap) > parseStroops(q.windowLimit)) q.windowLimit = q.perTxCap; }],
    ["limit up", (q) => { q.windowLimit = xlm(Number(parseStroops(q.windowLimit)) * 2 + 1); }],
    ["window shorter", (q) => { q.windowLedgers = Math.max(1, Math.floor(q.windowLedgers / 2));
       if (q.windowLedgers === 17280) q.windowLedgers = 100; }],
    ["velocity up", (q) => { q.maxTxsPerWindow = (q.maxTxsPerWindow || 5) + 5; }],
    ["velocity removed", (q) => { q.maxTxsPerWindow = 0; }],
    ["threshold removed", (q) => { q.approvalThreshold = "0"; }],
    ["threshold up (live)", (q) => { const cap = Number(parseStroops(q.perTxCap));
       q.approvalThreshold = xlm(Math.floor(cap * 0.9)); }],
    ["threshold crosses cap", (q) => { q.approvalThreshold = q.perTxCap; }],
    ["cap drops across threshold (tier dies)", (q) => {
       q.perTxCap = xlm(Math.max(1, Math.floor(Number(parseStroops(q.approvalThreshold)) / 2))); }],
    ["cap+threshold both drop, tier dies", (q) => {
       const thr = Number(parseStroops(q.approvalThreshold));
       q.approvalThreshold = xlm(Math.floor(thr * 0.75));
       q.perTxCap = xlm(Math.max(1, Math.floor(thr * 0.5))); }],
    ["allowlist add", (q) => { q.allowlist = [...new Set([...(q.allowlist ?? []), ADDRS[6]])]; }],
    ["merchant cap up", (q) => { const m = q.allowlist[0];
       q.merchantCaps = { ...(q.merchantCaps ?? {}), [m]: xlm(Number(parseStroops(q.merchantCaps?.[m] ?? "1")) * 3 + 1) }; }],
    ["merchant cap removed", (q) => { const m = q.allowlist[0];
       q.merchantCaps = { ...(q.merchantCaps ?? {}) }; delete q.merchantCaps[m]; }],
    ["expiry extended", (q) => { q.expiresLedger = (q.expiresLedger || 1000000) + 1000000; }],
    ["expiry removed", (q) => { q.expiresLedger = 0; }],
    ["owner change", (q) => { q.owner = ADDRS[6]; }],
    ["agent change", (q) => { q.agent = ADDRS[7]; }],
  ];
  for (const [name, fn] of weakenings) {
    for (let i = 0; i < 150; i++) {
      cases++;
      // base with every guard live
      const cap = (100 + ri(400)) * 10000000;
      const o = { perTxCap: xlm(cap), windowLimit: xlm(cap * 10), windowLedgers: 17280,
        maxTxsPerWindow: 20, approvalThreshold: xlm(Math.floor(cap / 2)),
        allowlist: [ADDRS[0], ADDRS[1]], merchantCaps: { [ADDRS[0]]: xlm(cap * 2) },
        expiresLedger: 50000000, owner: ADDRS[2], agent: ADDRS[3], vault: ADDRS[4], token: ADDRS[5] };
      const n = JSON.parse(JSON.stringify(o)); fn(n);
      if (JSON.stringify(o) === JSON.stringify(n)) continue;
      let d;
      try { d = diffPolicies(o, n); } catch (e) { fail("D3 diff threw: " + name, e.message, { o, n }); continue; }
      if (!d.ok) { fail("D3 weakening not ok-diff: " + name, safeCtx(d.errors), { o, n }); continue; }
      if (d.verdict.weakening === 0 || d.verdict.safeWithoutReview)
        fail("D3 weakening missed: " + name, safeCtx(d.verdict), { o, n });
    }
  }

  // --- P1: buildPreview params fuzz -------------------------------------
  const vaultState = { name: "fuzz", contractId: ADDRS[4], asset: "XLM", state: {
    policy: { per_tx_cap: 100000000n, window_limit: 1000000000n, window_ledgers: 17280,
      max_txs_per_window: 20, approval_threshold: 50000000n, expires_ledger: 50000000,
      owner: ADDRS[2], agent: ADDRS[3], token: ADDRS[5] },
    allowlist: [ADDRS[0], ADDRS[1]],
    merchantCaps: { [ADDRS[0]]: 200000000n }, balance: 5000000000n } };
  const PARAM_VALS = ["", " ", "0", "-1", "1e308", "1e999", "abc", "5.5", "0x10", "Infinity",
    "NaN", "9".repeat(200), "５", "+7", ".5", "1_0", ADDRS[0], ADDRS[6], "__proto__",
    "constructor", MUXED, ADDRS[0] + " 5", ADDRS[0] + "\n" + ADDRS[0] + " 9",
    "__proto__ 5", "constructor 5", ADDRS[2], null, 42, {}, [], true];
  for (let i = 0; i < 4000; i++) {
    cases++;
    const params = {};
    for (const f of ["perTxCap", "windowLimit", "approvalThreshold", "windowLedgers",
                     "maxTxsPerWindow", "expiresLedger", "allowlist", "merchantCaps", "owner", "agent"])
      if (chance(0.5)) params[f] = pick(PARAM_VALS);
    let pv;
    try { pv = buildPreview(vaultState, chance(0.5) ? params
        : new URLSearchParams(Object.entries(params).filter(([, v]) => typeof v === "string"))); }
    catch (e) { fail("P1 buildPreview threw", e.message, params); continue; }
    if (pv.diff.ok && pv.diff.verdict.safeWithoutReview) {
      try { const w = oracleNoWeaker(pv.current, pv.proposed);
        if (w) fail("P1 preview safe but weaker: " + w, "", params);
      } catch (e) { fail("P1 oracle error on safe preview", e.message, params); }
    }
    if (pv.diff.ok && !pv.lint.ok) fail("P1 diff ok but proposed lint errors", "", params);
  }

  // --- P2: policyFromState malformed ------------------------------------
  const STATE_CHAOS = [null, undefined, 42, "x", [], {}, { state: null }, { state: {} },
    { state: { policy: null } }, { state: { policy: {} } },
    { state: { policy: { per_tx_cap: "abc" } } },
    { state: { policy: { per_tx_cap: 1n, window_limit: "x" } } },
    { state: { policy: { per_tx_cap: 1n, window_limit: 2n, window_ledgers: "y" },
               allowlist: "notarray", merchantCaps: { [ADDRS[0]]: "zz" }, balance: {} } },
    { state: { policy: { per_tx_cap: 1.5, window_limit: NaN, window_ledgers: Infinity } } }];
  for (const v of STATE_CHAOS) {
    cases++;
    try { const p = policyFromState(v);
      if (p) lintPolicy(p); // must at least be lintable without throwing
    } catch (e) { fail("P2 policyFromState threw", e.message, v); }
    try { buildPreview(v, {}); } catch (e) { fail("P2 buildPreview(malformed v) threw", e.message, v); }
  }

  assert.deepEqual(counts, {},
      `seed=${SEED} cases=${cases} violations: ` +
      violations.map((v) => `${v.kind} ${v.detail} ${v.ctx ?? ""}`).join("\n"));

});
