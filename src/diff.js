// Policy diff: before the owner applies a policy change, show how
// much each guard loosened or tightened — the question lint.js
// (is this policy sound?) and simulate.js (what would spends do?)
// do not answer. A change can pass lint cleanly and still quietly
// remove the approval tier or double the window budget; this names
// every such move with a direction:
//
//   weakening   the agent can spend more, faster, longer, to more
//               merchants, with less owner oversight — or the
//               trust boundary itself (owner/agent) changed.
//   tightening  the opposite.
//   neutral     recorded so nothing changes silently (balance,
//               vault/token identity, unknown fields), never
//               counted as safe-by-itself if it needs review.
//
// Kill-switch state (paused/revoked, as simulate/MCP/dashboard carry
// it) is assessed too: lifting either is weakening, engaging either
// tightening, and a non-boolean value fails closed.
//
// Sentinel semantics mirror the contract (via lint.js): 0 means
// "no guard" for maxTxsPerWindow, approvalThreshold, merchantCaps
// and expiresLedger, so finite -> 0 is a removal (weakening), not a
// decrease. Derived guard death is reported too: lowering perTxCap
// to/below an unchanged approvalThreshold kills the approval tier
// (#5 PER_TX_CAP_EXCEEDED always beats #15) even though the cap
// change itself tightens.
//
// Effective ceiling reuses lintPolicy's summary — min(windowLimit,
// maxTxsPerWindow x perTxCap) — so raising windowLimit past the
// velocity ceiling correctly shows ratio 1, not a phantom loosening.
//
// Fail-closed: malformed input (non-object, unparseable amount, bad
// types, or either side failing lint with errors) returns
// { ok:false, verdict.level:"invalid", safeWithoutReview:false }
// instead of throwing or, worse, reporting a clean diff.
import { readTextFileBounded } from "./safe-read.js";
import { pathToFileURL } from "node:url";
import { lintPolicy, parseStroops, fmtStroops, showValue, termSafe, echoArg,
  sanitizeErrorText, errorMessageOf, snapshotPolicy, snapshotArgv,
  isRealmObjectPrototype, guardJsonTree }
  from "./lint.js";

const KNOWN = new Set(["perTxCap", "windowLimit", "windowLedgers",
  "maxTxsPerWindow", "approvalThreshold", "allowlist", "merchantCaps",
  "expiresLedger", "balance", "owner", "agent", "vault", "token",
  "startLedger", "paused", "revoked"]);

// Severity score only ranks weakening changes against each other so
// the verdict can name the worst; ratios scale logarithmically so a
// 10x cap raise outranks a 1.1x one but not an owner transfer.
const ratioScore = (base, ratio) =>
  base + (ratio > 1 ? Math.min(40, 20 * Math.log10(ratio)) : 0);

function normalize(policy, side, errors) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    errors.push(`${side} policy must be an object`);
    return null;
  }
  const amount = (field, required) => {
    if (policy[field] == null) {
      if (required) errors.push(`${side}.${field} is missing`);
      return required ? null : 0n;
    }
    try { return parseStroops(policy[field]); }
    catch (e) { errors.push(`${side}.${field}: ${sanitizeErrorText(e)}`); return null; }
  };
  const u32 = (field, required) => {
    const v = policy[field];
    if (v == null) {
      if (required) errors.push(`${side}.${field} is missing`);
      return required ? null : 0;
    }
    if (!Number.isInteger(v) || v < 0 || v > 4294967295) {
      errors.push(`${side}.${field} must be a u32 integer`);
      return null;
    }
    return v;
  };
  const allowlist = policy.allowlist ?? [];
  if (!Array.isArray(allowlist)
      || allowlist.some((a) => typeof a !== "string" || !a))
    errors.push(`${side}.allowlist must be an array of address strings`);
  const caps = policy.merchantCaps ?? {};
  if (typeof caps !== "object" || Array.isArray(caps))
    errors.push(`${side}.merchantCaps must map address to cap XLM`);
  const merchantCaps = new Map();
  if (typeof caps === "object" && !Array.isArray(caps))
    for (const [addr, v] of Object.entries(caps)) {
      try { merchantCaps.set(addr, parseStroops(v)); }
      catch (e) { errors.push(`${side}.merchantCaps.${sanitizeErrorText(termSafe(addr))}: ${sanitizeErrorText(e)}`); }
    }
  // Kill-switch state: absent means false (simulate semantics), but a
  // present non-boolean ("false" is truthy) must fail closed, never
  // be assessed as the state the owner typed.
  const bool = (field) => {
    const v = policy[field];
    if (v == null) return false;
    if (typeof v !== "boolean") {
      errors.push(`${side}.${field} must be a boolean, got ${showValue(v)}`);
      return false;
    }
    return v;
  };
  const n = {
    paused: bool("paused"), revoked: bool("revoked"),
    perTxCap: amount("perTxCap", true),
    windowLimit: amount("windowLimit", true),
    approvalThreshold: amount("approvalThreshold", false),
    balance: policy.balance == null ? null : amount("balance", false),
    windowLedgers: u32("windowLedgers", true),
    maxTxsPerWindow: u32("maxTxsPerWindow", false),
    expiresLedger: u32("expiresLedger", false),
    allowlist: new Set(Array.isArray(allowlist) ? allowlist : []),
    merchantCaps,
    owner: policy.owner ?? null, agent: policy.agent ?? null,
    vault: policy.vault ?? null, token: policy.token ?? null,
  };
  if ([n.perTxCap, n.windowLimit, n.approvalThreshold, n.windowLedgers,
       n.maxTxsPerWindow, n.expiresLedger].some((v) => v === null))
    return null;
  return n;
}

const ratio = (oldV, newV) =>
  oldV === 0n ? (newV === 0n ? 1 : null)
    : Math.round(Number(newV * 10000n / oldV)) / 10000;

/** Human ceiling-ratio segment for the CLI and the dashboard
 *  preview. Only finite non-negative numbers render (a foreign/
 *  malformed diff object cannot inject markup, "nullx"/"Infinityx"
 *  or an impossible negative ceiling ratio like "-5x" through the
 *  ratio fields; zero is honest — new ceiling 0); a zero old
 *  ceiling is named unbounded instead. */
export function ceilingRatioText(ceiling) {
  const ok = (v) => Number.isFinite(v) && v >= 0;
  // Read once: the check and the render used to read separately,
  // so a flip ratio rendered a seed after passing as a number.
  let ratio, perLedgerRatio;
  try { ratio = ceiling?.ratio; perLedgerRatio = ceiling?.perLedgerRatio; }
  catch { ratio = perLedgerRatio = undefined; }
  const parts = [];
  if (ok(ratio)) parts.push(`${ratio}x`);
  if (ok(perLedgerRatio))
    parts.push(`per-ledger rate ${perLedgerRatio}x`);
  return parts.length ? parts.join(", ")
    : "from a zero ceiling — increase unbounded, no finite ratio";
}

export function diffPolicies(oldPolicy, newPolicy) {
  const errors = [];
  // One snapshot per side for normalize + lint + the unknown-field
  // compare: the passes used to re-read the caller's objects, so
  // a flip getter normalized one cap and linted another (and a
  // throwing getter rode its seed out instead of failing closed
  // invalid, 2026-12-26 probe).
  const snapSide = (policy, side) => {
    if (!policy || typeof policy !== "object" || Array.isArray(policy))
      return policy;
    try { return snapshotPolicy(policy, `${side} policy`); }
    catch (e) { errors.push(e.message); return null; }
  };
  oldPolicy = snapSide(oldPolicy, "old");
  newPolicy = snapSide(newPolicy, "new");
  const o = normalize(oldPolicy, "old", errors);
  const n = normalize(newPolicy, "new", errors);
  // Either side contract-rejected (lint errors) => the diff cannot
  // be trusted as "safe": fail closed, but still list the errors.
  for (const [side, p] of [["old", oldPolicy], ["new", newPolicy]])
    if (p && typeof p === "object" && !Array.isArray(p))
      for (const f of lintPolicy(p).findings)
        if (f.severity === "error")
          errors.push(`${side} policy lint ${f.code} (${f.field}): ${f.message}`);
  if (!o || !n || errors.length)
    return guardJsonTree({ ok: false,
      // Errors interpolate policy-derived names (merchantCaps keys);
      // termSafe so the CLI ERROR lines cannot be forged.
      errors: [...new Set(errors.map(termSafe))], changes: [],
      ceiling: null,
      verdict: { level: "invalid", safeWithoutReview: false,
        weakening: 0, tightening: 0, neutral: 0, worst: null,
        summary: "invalid policy input — diff not trustworthy, do not apply" } });

  const changes = [];
  // field/detail interpolate policy-derived names (unknown field
  // names, merchantCaps keys, addresses): termSafe at construction
  // so CLI lines and the verdict summary (which embeds the worst
  // detail) cannot carry forged lines or ANSI/CR overwrites.
  const add = (field, direction, detail, score = 0, extra = {}) =>
    // termSafe first (visible escapes), then the shared redaction:
      // a seed owner/merchant/unknown-field name rode detail whole.
    changes.push({ field: sanitizeErrorText(termSafe(field)), direction,
      detail: sanitizeErrorText(termSafe(detail)),
      ...(direction === "weakening" ? { score: Math.round(score) } : {}),
      ...extra });

  // Amount guards where more = weaker.
  for (const [field, base] of [["perTxCap", 50], ["windowLimit", 50]]) {
    if (o[field] === n[field]) continue;
    const up = n[field] > o[field];
    add(field, up ? "weakening" : "tightening",
      `${field} ${fmtStroops(o[field])} -> ${fmtStroops(n[field])} XLM`,
      ratioScore(base, ratio(o[field], n[field]) ?? 10),
      { oldXlm: fmtStroops(o[field]), newXlm: fmtStroops(n[field]),
        ratio: ratio(o[field], n[field]) });
  }

  // Window length: same budget resetting sooner = faster spend rate.
  if (o.windowLedgers !== n.windowLedgers) {
    const faster = n.windowLedgers < o.windowLedgers;
    add("windowLedgers", faster ? "weakening" : "tightening",
      `windowLedgers ${o.windowLedgers} -> ${n.windowLedgers} ` +
      `(budget resets ${faster ? "sooner" : "later"})`,
      ratioScore(40, o.windowLedgers / n.windowLedgers),
      { old: o.windowLedgers, new: n.windowLedgers });
  }

  // Velocity: 0 = unlimited.
  if (o.maxTxsPerWindow !== n.maxTxsPerWindow) {
    const weaker = n.maxTxsPerWindow === 0
      || (o.maxTxsPerWindow !== 0 && n.maxTxsPerWindow > o.maxTxsPerWindow);
    add("maxTxsPerWindow", weaker ? "weakening" : "tightening",
      `maxTxsPerWindow ${o.maxTxsPerWindow || "unlimited"} -> ` +
      `${n.maxTxsPerWindow || "unlimited"}` +
      (n.maxTxsPerWindow === 0 ? " (velocity guard removed)" : ""),
      n.maxTxsPerWindow === 0 ? 70
        : ratioScore(40, n.maxTxsPerWindow / Math.max(1, o.maxTxsPerWindow)),
      { old: o.maxTxsPerWindow, new: n.maxTxsPerWindow });
  }

  // Approval tier: live iff 0 < threshold < perTxCap.
  const live = (p) => p.approvalThreshold > 0n && p.approvalThreshold < p.perTxCap;
  if (o.approvalThreshold !== n.approvalThreshold) {
    if (n.approvalThreshold === 0n)
      add("approvalThreshold", "weakening",
        `approvalThreshold ${fmtStroops(o.approvalThreshold)} -> 0 XLM: ` +
        `approval tier removed, no spend will ever queue for owner approval`, 90,
        { oldXlm: fmtStroops(o.approvalThreshold), newXlm: "0" });
    else if (o.approvalThreshold === 0n)
      add("approvalThreshold", live(n) ? "tightening" : "neutral",
        `approvalThreshold 0 -> ${fmtStroops(n.approvalThreshold)} XLM` +
        (live(n) ? " (live approval tier added)"
          : " (at/above perTxCap: tier can never fire, no protection added)"),
        0, { oldXlm: "0", newXlm: fmtStroops(n.approvalThreshold) });
    else {
      const up = n.approvalThreshold > o.approvalThreshold;
      const dies = live(o) && !live(n);
      // Tier death is weakening whichever way the threshold moved:
      // lowering it while lowering perTxCap further still kills the
      // tier, and must not hide inside two "tightening" changes.
      add("approvalThreshold", up || dies ? "weakening" : "tightening",
        `approvalThreshold ${fmtStroops(o.approvalThreshold)} -> ` +
        `${fmtStroops(n.approvalThreshold)} XLM` +
        (dies ? ": at/above perTxCap the tier is dead — #5 PER_TX_CAP_EXCEEDED " +
          "always beats #15, so approval can never fire" : ""),
        dies ? 90 : ratioScore(45, ratio(o.approvalThreshold, n.approvalThreshold) ?? 10),
        { oldXlm: fmtStroops(o.approvalThreshold),
          newXlm: fmtStroops(n.approvalThreshold) });
    }
  } else if (live(o) && !live(n)) {
    // Threshold untouched but perTxCap moved across it.
    add("approvalThreshold", "weakening",
      `approvalThreshold unchanged at ${fmtStroops(n.approvalThreshold)} XLM ` +
      `but perTxCap is now ${fmtStroops(n.perTxCap)}: the approval tier ` +
      `can never fire (#5 beats #15) — guard lost as a side effect`, 90,
      { oldXlm: fmtStroops(o.approvalThreshold),
        newXlm: fmtStroops(n.approvalThreshold) });
  }

  for (const a of n.allowlist) if (!o.allowlist.has(a))
    add("allowlist", "weakening", `allowlist + ${a} (new merchant can be paid)`,
      55, { address: a });
  for (const a of o.allowlist) if (!n.allowlist.has(a))
    add("allowlist", "tightening", `allowlist - ${a}`, 0, { address: a });

  const merchants = new Set([...o.merchantCaps.keys(), ...n.merchantCaps.keys()]);
  for (const m of merchants) {
    const ov = o.merchantCaps.get(m) ?? 0n;
    const nv = n.merchantCaps.get(m) ?? 0n;
    if (ov === nv) continue;
    const dormant = !o.allowlist.has(m) && !n.allowlist.has(m);
    const weaker = nv === 0n || (ov !== 0n && nv > ov);
    add(`merchantCaps.${m}`, dormant ? "neutral"
        : weaker ? "weakening" : "tightening",
      `merchant cap for ${m}: ${ov === 0n ? "none" : fmtStroops(ov)} -> ` +
      `${nv === 0n ? "none (sub-budget removed)" : fmtStroops(nv)} XLM` +
      (dormant ? " (merchant not allowlisted on either side: dormant)" : ""),
      nv === 0n ? 60 : ratioScore(40, ratio(ov, nv) ?? 10),
      { address: m, oldXlm: fmtStroops(ov), newXlm: fmtStroops(nv) });
  }

  // Expiry: 0 = never expires.
  if (o.expiresLedger !== n.expiresLedger) {
    const weaker = n.expiresLedger === 0
      || (o.expiresLedger !== 0 && n.expiresLedger > o.expiresLedger);
    add("expiresLedger", weaker ? "weakening" : "tightening",
      `expiresLedger ${o.expiresLedger || "never"} -> ${n.expiresLedger || "never"}` +
      (n.expiresLedger === 0 ? " (expiry removed: vault never expires)" : ""),
      n.expiresLedger === 0 ? 65 : 35,
      { old: o.expiresLedger, new: n.expiresLedger });
  }

  // Kill switch: while paused/revoked every spend denies (#2/#1)
  // before any amount guard, so lifting either re-enables the whole
  // ceiling at once — weakening near owner-transfer severity, never
  // an unassessed neutral. Engaging either tightens.
  for (const [field, score, on, off] of [
    ["revoked", 95, "revoked (one-way: agent rotation cannot un-revoke)",
      "not revoked"],
    ["paused", 85, "paused (kill switch engaged)", "not paused"]])
    if (o[field] !== n[field])
      add(field, n[field] ? "tightening" : "weakening",
        `${field} ${o[field] ? on : off} -> ${n[field] ? on : off}` +
        (n[field] ? ": every spend now denies before amount guards"
          : ": kill switch lifted, spends can land again up to the ceiling"),
        score, { old: o[field], new: n[field] });

  // Trust boundary: a new owner/agent is a new principal, not a tweak.
  for (const [field, score, what] of [
    ["owner", 100, "vault control transfers to a new owner"],
    ["agent", 80, "a new agent identity gains spend rights"]])
    if (o[field] !== n[field])
      add(field, "weakening",
        `${field} ${o[field] ?? "(unset)"} -> ${n[field] ?? "(unset)"}: ${what}`,
        score, { old: o[field], new: n[field] });
  for (const field of ["vault", "token"])
    if (o[field] !== n[field])
      add(field, "neutral",
        `${field} ${o[field] ?? "(unset)"} -> ${n[field] ?? "(unset)"}: ` +
        `different ${field === "token" ? "asset" : "vault"} — ceilings are not ` +
        `comparable across this change, review manually`, 0,
        { old: o[field], new: n[field], needsReview: true });
  if (o.balance !== n.balance)
    add("balance", "neutral",
      `balance ${o.balance == null ? "(unset)" : fmtStroops(o.balance)} -> ` +
      `${n.balance == null ? "(unset)" : fmtStroops(n.balance)} XLM (funding, not a guard)`);
  // startLedger is simulate.js's window anchor, not an on-chain
  // guard — but a change must never diff as "unchanged": the owner
  // may believe they moved the window. Flag for review.
  if (oldPolicy.startLedger !== newPolicy.startLedger)
    add("startLedger", "neutral",
      `startLedger ${showValue(oldPolicy.startLedger ?? null)} -> ` +
      `${showValue(newPolicy.startLedger ?? null)}: window anchor ` +
      `(simulate-only, not an on-chain guard) — review manually`, 0,
      { needsReview: true });
  // Unknown fields: strict deep-compare, not JSON.stringify — JSON
  // drops undefined/function/Symbol values and rewrites NaN/Infinity
  // to null, -0 to 0 and Dates to their ISO string, so a field
  // appearing or changing only in those shapes compared "same" and
  // verdicted unchanged + safeWithoutReview. BigInt stays
  // uncomparable (changed/review, as before); non-plain objects
  // compare by reference only; circular/deep/throwing-getter values
  // are changed, never an uncaught exception or a silent pass.
  const sameField = (a, b, depth = 0, seen = new Map()) => {
    try {
      if (typeof a === "bigint" || typeof b === "bigint") return false;
      if (Object.is(a, b)) return true;
      if (typeof a !== typeof b || !a || !b || typeof a !== "object")
        return false;
      if (depth > 100) return false;
      if (seen.get(a) === b) return true;
      seen.set(a, b);
      const aArr = Array.isArray(a), bArr = Array.isArray(b);
      if (aArr !== bArr) return false;
      // Width bound (2026-12-26 ownKeys probe): a giant nested
      // unknown field walked whole; past the snapshot bounds it
      // compares changed/review, never same.
      if (aArr)
        return a.length === b.length && a.length <= 100_000
          && a.every((v, i) =>
          (i in a) === (i in b) && sameField(v, b[i], depth + 1, seen));
      const plain = (v) => {
        const p = Object.getPrototypeOf(v);
        return p === null || isRealmObjectPrototype(p);
      };
      if (!plain(a) || !plain(b)) return false;
      const ka = Object.keys(a), kb = Object.keys(b);
      return ka.length === kb.length && ka.length <= 10_000
        && ka.every((k) =>
        Object.hasOwn(b, k) && sameField(a[k], b[k], depth + 1, seen));
    } catch { return false; }
  };
  for (const k of new Set([...Object.keys(oldPolicy), ...Object.keys(newPolicy)]))
    if (!KNOWN.has(k) && (Object.hasOwn(oldPolicy, k) !== Object.hasOwn(newPolicy, k)
        || !sameField(oldPolicy[k], newPolicy[k])))
      add(k, "neutral", `${k} changed (unknown field, not assessed)`, 0,
        { needsReview: true });

  // Effective ceiling via lint (velocity-aware), plus per-ledger rate.
  const ceil = (p) => BigInt(lintPolicy(p).summary.effectiveWindowCeilingStroops);
  const oldCeil = ceil(oldPolicy), newCeil = ceil(newPolicy);
  const ceiling = {
    oldStroops: oldCeil.toString(), newStroops: newCeil.toString(),
    oldXlm: fmtStroops(oldCeil), newXlm: fmtStroops(newCeil),
    ratio: ratio(oldCeil, newCeil),
    // Per-ledger rate ratio, exact in BigInt via ratio() so a zero
    // old ceiling (paused / empty allowlist) yields null (unbounded
    // increase) and both-zero yields 1 — the float form produced
    // Infinity/NaN, which JSON silently rewrote to null while the
    // CLI and preview page printed "Infinityx"/"NaNx"/"nullx".
    perLedgerRatio: ratio(oldCeil * BigInt(n.windowLedgers),
      newCeil * BigInt(o.windowLedgers)),
  };

  const weakening = changes.filter((c) => c.direction === "weakening");
  const tightening = changes.filter((c) => c.direction === "tightening");
  const neutral = changes.filter((c) => c.direction === "neutral");
  const worst = weakening.length
    ? weakening.reduce((a, b) => (b.score > a.score ? b : a)) : null;
  const needsReview = neutral.some((c) => c.needsReview);
  const level = !changes.length ? "unchanged"
    : weakening.length && tightening.length ? "mixed"
    : weakening.length ? "weakening"
    : tightening.length ? "tightening" : "neutral";
  return guardJsonTree({
    ok: true, errors: [], changes, ceiling,
    verdict: {
      level,
      safeWithoutReview: weakening.length === 0 && !needsReview,
      weakening: weakening.length, tightening: tightening.length,
      neutral: neutral.length, worst,
      summary: level === "unchanged" ? "no policy change"
        : weakening.length
          ? `${weakening.length} weakening change(s)` +
            (tightening.length ? `, ${tightening.length} tightening` : "") +
            `; worst: ${worst.detail}; effective window ceiling ` +
            `${ceiling.oldXlm} -> ${ceiling.newXlm} XLM` +
            (ceiling.ratio != null ? ` (${ceiling.ratio}x)` : "")
          : `${tightening.length} tightening change(s), no weakening; ` +
            `effective window ceiling ${ceiling.oldXlm} -> ${ceiling.newXlm} XLM`,
    },
  });
}

const USAGE = `usage: npm run diff -- [--json] [--strict] old.json new.json

Diffs two policy JSONs before the change goes on-chain: every
change is weakening/tightening/neutral, lifting paused/revoked
diffs as weakening, and --strict fails unless the change is safe
without review. Try: npm run diff -- examples/policy.json
examples/policy-proposed.json`;

export function parseDiffArgs(argv) {
  // Deploy convention: argv is an array of strings. Unvalidated, an
  // element object with startsWith() => false became the file and
  // `${f}: ${e.message}` called its toString in main's catch
  // (2026-12-26 probe); a null element crashed here unnamed.
  // Bounded snapshot first (2026-12-26 spread probe): the
  // for-of below ran a custom iterator in place of the index
  // shape some() had checked.
  argv = snapshotArgv(argv, "parseDiffArgs argument argv");
  const out = { oldFile: null, newFile: null, json: false, strict: false };
  for (const a of argv) {
    if (a === "--json") out.json = true;
    else if (a === "--strict") out.strict = true;
    else if (a.startsWith("--"))
      throw new Error(`unknown argument ${echoArg(a)}\n${USAGE}`);
    else if (out.oldFile == null) out.oldFile = a;
    else if (out.newFile == null) out.newFile = a;
    else throw new Error(`unexpected argument ${echoArg(a)}\n${USAGE}`);
  }
  if (!out.oldFile || !out.newFile) throw new Error(USAGE);
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  argv = snapshotArgv(argv, "parseDiffArgs argument argv");
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return null;
  }
  const args = parseDiffArgs(argv);
  const read = (f) => {
    let raw;
    try { raw = readTextFileBounded(f, "policy file",
        { followSymlink: true }); }
    // errorMessageOf before termSafe: extraction first, then the
    // same termSafe-then-sanitize order honest bytes always had.
    catch (e) {
      throw new Error(sanitizeErrorText(termSafe(
        `${f}: ${errorMessageOf(e) ?? "unknown error"}`)));
    }
    // No V8 detail: its excerpt echoes the file's first bytes.
    try { return JSON.parse(raw); }
    catch { throw new Error(`${sanitizeErrorText(f)}: policy JSON does not parse`); }
  };
  const r = diffPolicies(read(args.oldFile), read(args.newFile));
  if (args.json) {
    console.log(JSON.stringify(r, null, 2));
  } else if (!r.ok) {
    for (const e of r.errors) console.log(`ERROR ${e}`);
    console.log(r.verdict.summary);
  } else {
    for (const c of r.changes)
      console.log(`${c.direction.toUpperCase()} ${c.field}: ${c.detail}`);
    console.log(`effective window ceiling ${r.ceiling.oldXlm} -> ` +
      `${r.ceiling.newXlm} XLM (${ceilingRatioText(r.ceiling)})`);
    console.log(`verdict: ${r.verdict.summary}`);
  }
  if (!r.ok) process.exitCode = 2;
  else if (args.strict && !r.verdict.safeWithoutReview) process.exitCode = 1;
  return r;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e) => { console.error(sanitizeErrorText(e)); process.exit(2); });
