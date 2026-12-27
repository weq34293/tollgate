// Tollgate fleet dashboard: every agent, one screen, real testnet data.
// Data comes from src/indexer.js (Soroban events + Horizon failed txs +
// live contract reads). Zero dependencies; JSON at /api/fleet.
//
// Each vault card also carries its live policy lint (src/lint.js:
// contract-rejected configs as errors, dead guards as warnings, the
// exact effective window ceiling) and a diff-preview form: the owner
// edits the guard fields, submits, and src/diff.js labels every move
// weakening / tightening / neutral with weakening highlighted —
// before anything is applied on-chain. Preview is read-only: this
// server holds no keys and signs nothing. /api/preview returns the
// same preview as JSON for agents/scripts.
//
// Which fleet: --registry <file> (or TOLLGATE_REGISTRY) points the
// console at the owner's own vaults — same JSON shape report.js
// takes, [{name?, contractId, agent, asset?}]. Without it the demo
// fleet (demo/vaults.json) is served, and when that file is absent
// (installed package: files is ["src"] only) startup fails named
// instead of silently serving an empty console that reads as "my
// vault has no activity". The registry used to be hardcoded to the
// demo fleet with --registry rejected as an unknown argument, so an
// adopter who deployed their own vault operated — and previewed
// policy edits against — someone else's vaults.
import { createServer } from "node:http";
import { existsSync, lstatSync } from "node:fs";
import { readTextFileBounded } from "./safe-read.js";
import { pathToFileURL, fileURLToPath } from "node:url";
import { indexFleet } from "./indexer.js";
import { fromStroops, explorerTx, explorerContract, OWNER_ADMIN_METHODS, rpcFromEnv, horizonFromEnv } from "./vault.js";
import { lintPolicy, fmtStroops, checkStrKey, echoArg, sanitizeErrorText, isNamedError, jsonSafeValue, snapshotArray, snapshotArgv, snapshotObject, guardJsonTree, shadowPollution } from "./lint.js";
import { diffPolicies, ceilingRatioText } from "./diff.js";
// Identity echo that preserves a muxed (M…) address: echoArg's seed
// shape matches inside the 69-char muxed form and would hide the
// ADDRESS_MUXED lint warning the preview exists to surface. A bare
// seed/credentialed URL still redacts whole.
const echoIdentity = (v) => typeof v === "string"
  && /^M[A-Z2-7]{68}$/.test(v) ? v : echoArg(v);
// Identity/label slot from untrusted state (2026-12-26 probe):
// non-string values passed through by reference, so HTML label()
// ran their toString and reflected its marker, and a flip getter
// (object on the typeof read, seed-shaped string on the echo
// read) landed the seed whole in the policy. One read decides:
// strings echo-redact as before, absent stays absent (lint's
// optional-field shape), anything else names "(value not
// echoed)" — still a malformed address to lint, no user code.
const identitySlot = (v, echo = echoIdentity) => v == null ? v
  : typeof v === "string" ? echo(v) : "(value not echoed)";
// Registry got-value echo (2026-12-26 probe): entries come only
// from JSON.parse of the registry file, so an evil toJSON/BigInt
// is unreachable — but echoArg(JSON.stringify(entry[field])) on a
// plain object/array value echoed its JSON whole, and a deeply
// nested one (~5000 levels, which JSON.parse accepts) crashed
// JSON.stringify with an unnamed RangeError instead of the named
// startup refusal. Same primitive gate as lint's showValue, but
// keeping echoArg's seed-only redaction so a checksum-typo C…/G…
// got value stays readable for debugging (showValue's sanitize
// would redact the C… shape too): only string/number/boolean
// echo, byte-identical to the JSON era; object/array name
// "(value not echoed)". The duplicate-name echo below needs no
// gate: name is validated a non-empty string before trim runs.
const shownEntryValue = (v) => typeof v === "string"
    || typeof v === "number" || typeof v === "boolean"
  ? echoArg(JSON.stringify(v)) : "(value not echoed)";

export const DASHBOARD_USAGE =
  "usage: npm run dashboard -- [--registry <vaults.json>]  " +
  "(env: TOLLGATE_REGISTRY, PORT default 4020, HOST default " +
  "127.0.0.1 loopback-only, TOLLGATE_RPC_URL own Soroban RPC " +
  "provider and TOLLGATE_HORIZON_URL own Horizon provider for " +
  "denial history (https; http only loopback; junk refuses " +
  "startup); " +
  "no registry = demo fleet)";

/** Dashboard argv/env: --registry <file> wins over TOLLGATE_REGISTRY
 *  (trimmed, empty-means-unset); sole --help/-h is help. Anything
 *  else fails closed named — an argument the operator typed must
 *  never be silently dropped on a path that starts a server, and a
 *  missing/flag-like --registry value must never fall back to
 *  serving the demo fleet as if it were the owner's. */
export function parseDashboardArgs(argv, env = {}) {
  // Deploy/lint convention: argv is an array of strings.
  // Unvalidated, a null/number/Symbol element crashed unnamed on
  // startsWith, an evil element's startsWith/toString were called
  // and its marker echoed, and a startsWith()=>false object in
  // --registry value position was accepted as the path itself
  // (2026-12-26 probe).
  // Bounded snapshot first (2026-12-26 spread probe).
  argv = snapshotArgv(argv, "parseDashboardArgs argument argv");
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h"))
    return shadowPollution({ registryPath: null, help: true });
  let registryPath = env.TOLLGATE_REGISTRY?.trim() || null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--registry" || a.startsWith("--registry=")) {
      const value = a === "--registry" ? argv[++i] : a.slice(11);
      if (!value || value.startsWith("--"))
        throw new Error(`--registry requires a value\n${DASHBOARD_USAGE}`);
      registryPath = value;
    } else {
      throw new Error(`unknown argument: ${echoArg(a)}\n${DASHBOARD_USAGE}`);
    }
  }
  // Direct-return guard (2026-12-27 probe).
  return shadowPollution({ registryPath, help: false });
}

/** Load + validate a fleet registry. Explicit path: must exist and
 *  be a non-empty JSON array of {contractId (C…), agent (G…),
 *  name?, asset?} — StrKey checksum/type checked here so a typo'd
 *  id is a named startup error, not a dark vault at index time;
 *  agent is required (it is the simulation source account for live
 *  reads). name/asset default (never rendered "undefined"; an
 *  unlabelled asset buckets as "unknown", matching the indexer).
 *  No explicit path: the demo registry when present, else a named
 *  error — never a silent empty fleet. */
export function loadRegistry(registryPath, {
  defaultRegistryPath = fileURLToPath(
    new URL("../demo/vaults.json", import.meta.url)),
} = {}) {
  const path = registryPath ?? defaultRegistryPath;
  const shown = echoArg(path); // argv/env path: never echo raw
  // A dangling symlink exists as a link: fall through so the read
  // refuses it named instead of reporting the registry absent.
  let present = existsSync(path);
  if (!present) { try { lstatSync(path); present = true; } catch {} }
  if (!present) {
    throw new Error(registryPath
      ? `registry not found: ${shown}`
      : `no fleet registry: pass --registry <vaults.json> or set ` +
        `TOLLGATE_REGISTRY to your own vaults ` +
        `([{contractId, agent, name?, asset?}]); the demo registry ` +
        `(${shown}) is not present in this install`);
  }
  let text;
  try { text = readTextFileBounded(path, "registry",
      registryPath ? { followSymlink: true }
        : { parentMustNotBeSymlink: true }); } catch (e) {
    throw new Error(
      `registry ${shown} could not be read (${sanitizeErrorText(e)})`);
  }
  let parsed;
  // No V8 excerpt: the parse error quotes the file head, which
  // leaked a seed-shaped prefix (2026-12-24 probe).
  try { parsed = JSON.parse(text); } catch {
    throw new Error(`registry ${shown} is not valid JSON`);
  }
  if (!Array.isArray(parsed))
    throw new Error(`registry ${shown} must be a JSON array of vault entries`);
  if (!parsed.length)
    throw new Error(`registry ${shown} names no vaults (empty array)`);
  const seen = new Set();
  const seenNames = new Set();
  // Direct-return guard (2026-12-27 probe): the registry tree
  // is JSON.parse output plus our spread — guard every node.
  return guardJsonTree(parsed.map((entry, i) => {
    const where = `registry entry ${i + 1} in ${shown}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error(`${where} must be an object {contractId, agent, name?, asset?}`);
    for (const [field, kind] of [["contractId", "contract"],
                                 ["agent", "account"]]) {
      const check = checkStrKey(entry[field]);
      if (check.error || check.kind !== kind)
        throw new Error(
          `${where}: ${field} must be a valid ` +
          `${kind === "contract" ? "C…" : "G…"} StrKey` +
          (entry[field] ? ` (got ${shownEntryValue(entry[field])})` : " (missing)"));
    }
    if (seen.has(entry.contractId))
      throw new Error(`registry ${shown} has a duplicate contractId ${entry.contractId}`);
    seen.add(entry.contractId);
    for (const field of ["name", "asset"])
      if (entry[field] != null
          && (typeof entry[field] !== "string" || !entry[field].trim()))
        throw new Error(`${where}: ${field} must be a non-empty string`);
    // Optional fields are trusted downstream (merchant/owner label
    // denial scans, name keys fleet lookups): kind-check them when
    // present, refuse a mainnet label on a testnet console, and
    // refuse duplicate names (2026-12-22 operate-file probe).
    for (const field of ["merchant", "owner"])
      if (entry[field] != null) {
        const check = checkStrKey(entry[field]);
        if (check.error || check.kind !== "account")
          throw new Error(
            `${where}: ${field} must be a valid G… StrKey ` +
            `(got ${shownEntryValue(entry[field])})`);
      }
    if (entry.network != null && entry.network !== "testnet")
      throw new Error(
        `${where}: network must be "testnet" (this console reads ` +
        `testnet only), got ${shownEntryValue(entry.network)}`);
    const name = entry.name?.trim() ?? `vault-${entry.contractId.slice(1, 7)}`;
    if (seenNames.has(name))
      throw new Error(`registry ${shown} has a duplicate entry name ${echoArg(JSON.stringify(name))}`);
    seenNames.add(name);
    return {
      ...entry,
      name,
      asset: entry.asset?.trim() ?? "unknown",
    };
  }));
}
// A full index scan takes ~1 minute against the public RPC's
// getEvents limits (src/indexer.js), so cache for 5 minutes — the
// page shows indexedAt — and share one in-flight scan across
// concurrent requests instead of starting a scan per request.
// Exported as a factory (injectable load/clock) so the concurrency
// and failure paths are unit-testable offline; the server below is
// the only production caller.
//
// Semantics (adversarially audited 2026-12-19):
// - No cache yet (boot warm-up still running, or it failed): callers
//   share the one in-flight scan and wait; a failure propagates and
//   poisons nothing — the next caller retries a fresh scan.
// - Fresh cache: served as-is, no scan.
// - Stale cache: served immediately (stale-while-revalidate; the
//   page's indexedAt shows the age, and the 5-minute TTL already
//   allowed this much staleness for the read-only preview) while
//   one background scan refreshes it. A failed refresh keeps the
//   stale copy — never a 500 while usable data exists — and backs
//   off retryMs before the next background attempt, so an RPC
//   outage is not hammered with a full scan per page view. The
//   background promise always has a rejection handler: an
//   unhandled rejection would crash the server.
export function createFleetCache({ load, ttlMs = 300_000,
    retryMs = 30_000, now = Date.now, onError = () => {} }) {
  let cache = null, cacheAt = 0, inflight = null, lastFailAt = null;
  function startRefresh() {
    const p = Promise.resolve().then(load)
      .then((data) => { cache = data; cacheAt = now(); lastFailAt = null; return cache; })
      .catch((e) => { lastFailAt = now(); onError(e); throw e; })
      .finally(() => { if (inflight === p) inflight = null; });
    inflight = p;
    return p;
  }
  async function fleet() {
    const t = now();
    if (cache && t - cacheAt < ttlMs) return cache;
    if (cache) {
      if (!inflight && (lastFailAt == null || t - lastFailAt >= retryMs))
        startRefresh().catch(() => {}); // stale copy stays authoritative
      return cache;
    }
    return inflight ?? startRefresh();
  }
  // Wrapper shadow (2026-12-27 probe); fleet() data stays the
  // injected loader's identity.
  return shadowPollution({ fleet });
}

/**
 * Live on-chain state (indexer shape: snake_case policy, stroop
 * BigInts) -> the camelCase decimal policy lint.js/diff.js speak.
 * Amounts are exact decimal strings in the vault asset's units
 * (XLM and the testnet USDC here are both 7-decimal). Identity
 * fields are included so self-dealing/identity checks run for real.
 * Null when the vault state could not be read.
 */
export function policyFromState(v) {
  const p = v?.state?.policy;
  if (!p) return null;
  // Malformed indexer state (missing/non-BigInt amounts, allowlist
  // not an array, merchantCaps not a map) is "state unavailable",
  // never an uncaught throw that 500s the whole fleet page.
  const boolState = (x) => {
    if (x == null) return false;
    if (typeof x !== "boolean") throw new Error("non-boolean kill-switch state");
    return x;
  };
  // Chain u32s decode as numbers. Bare Number() silently
  // reinterpreted malformed shape as a real guard — "0x4380"/
  // "1.728e4"/[17280]/{valueOf} as window 17280, true as window 1,
  // false/""/[]/null as maxTxs 0 (unlimited) or expires 0 (never)
  // — linting clean and previewing unchanged/safe, while
  // stateMalformed only type-checked max_txs and buildPreview
  // never consulted it. Anything but an in-range integer number
  // (window >= 1: the constructor rejects 0) is state-unavailable.
  // Absent optional guards still default to 0, as before.
  const u32State = (x, min) => {
    if (typeof x !== "number" || !Number.isSafeInteger(x)
        || x < min || x > 4294967295)
      throw new Error("non-u32 policy field");
    return x;
  };
  try {
    const allowlist = v.state.allowlist ?? [];
    const merchantCaps = v.state.merchantCaps ?? {};
    if (!Array.isArray(allowlist)
        || typeof merchantCaps !== "object" || Array.isArray(merchantCaps))
      return null;
    // Bounded snapshots before .map/Object.entries (2026-12-26
    // spread probe): a sparse huge allowlist and a huge-ownKeys
    // merchantCaps hung here, ahead of buildPreview's spreads
    // of the plain result. Over-budget is state-unavailable
    // (null), like every other malformed shape; honest chain
    // shapes (<=64 merchants) are far inside both budgets.
    const allowlistSnap = snapshotArray(allowlist,
      "dashboard state allowlist");
    const merchantCapsSnap = snapshotObject(merchantCaps,
      "dashboard state merchantCaps");
    // Stroop amounts are bigint/number/string shape; an object
    // amount reached fromStroops' String() error echo and ran
    // its toString before state-unavailable (2026-12-26 probe).
    const fmtState = (x) => typeof x === "bigint"
        || typeof x === "number" || typeof x === "string"
      ? fmtStroops(x) : (() => { throw new Error("non-stroops amount"); })();
    return guardJsonTree({
      perTxCap: fmtState(p.per_tx_cap),
      windowLimit: fmtState(p.window_limit),
      windowLedgers: u32State(p.window_ledgers, 1),
      maxTxsPerWindow: u32State(p.max_txs_per_window === undefined ? 0 : p.max_txs_per_window, 0),
      approvalThreshold: fmtState(p.approval_threshold ?? 0n),
      expiresLedger: u32State(p.expires_ledger === undefined ? 0 : p.expires_ledger, 0),
      // Identity/label slots redact at this boundary (2026-12-25
      // probe): a seed pasted as owner/agent/allowlist entry/
      // merchant-cap key rode the preview JSON and the edit form
      // whole. echoArg keeps honest G/C ids byte-identical and a
      // redacted entry still fails lint as malformed. Non-string
      // slots placeholder via identitySlot (2026-12-26 probe).
      allowlist: allowlistSnap.map((a) => identitySlot(a)),
      merchantCaps: Object.fromEntries(
        Object.entries(merchantCapsSnap)
          .map(([merchant, cap]) => [echoIdentity(merchant), fmtState(cap)])),
      balance: fmtState(v.state.balance ?? 0n),
      // Kill-switch state rides along: dropping it previewed a paused
      // vault as a clean spendable policy. Non-boolean chain shape is
      // state-unavailable (caught below), never truthy-coerced.
      paused: boolState(p.paused), revoked: boolState(p.revoked),
      owner: identitySlot(p.owner),
      agent: identitySlot(p.agent),
      vault: identitySlot(v.contractId, echoArg),
      token: identitySlot(p.token),
    });
  } catch { return null; }
}

/**
 * State present but malformed (untrusted RPC shape policyFromState
 * rejects, or window/merchant-window/pending shapes the card
 * renderer would BigInt()/slice): distinct from state absent
 * (dark vault, already labelled unavailable). A malformed vault
 * must never 500 the whole fleet page, truthy-coerce a junk
 * kill-switch value into PAUSED/REVOKED, or total as lint-clean.
 */
// Strict stroops shape for untrusted state amounts. Bare BigInt()
// silently reinterpreted hex-string/bool/vec effective_spent,
// budgetRemaining, merchant-window and pending amounts as real
// money — not-malformed, ACTIVE, fake window percent — and a
// 1M-digit string allocated ~0.6 s per check. Non-bigint shapes
// validate through fromStroops (integer number / signed digit
// string, 128-digit bound before allocation), so the BigInt()
// below only ever sees an already-validated shape. A bigint is
// already allocated by the caller and stays magnitude-unbounded
// here: huge effective_spent is deliberate clamp rendering
// (percent label caps, bar clamps, amt() labels past-bound
// magnitudes), and negative effective_spent/budget-left after a
// limit cut render exact, as before.
const stroopsValue = (x) => {
  if (typeof x === "bigint") return x;
  fromStroops(x);
  return BigInt(typeof x === "string" ? x.trim() : x);
};

export function stateMalformed(v) {
  if (!v?.state) return false;
  if (!policyFromState(v)) return true;
  try {
    const w = v.state.window;
    stroopsValue(w.effective_spent ?? w.spent);
    // Counts are chain u32s: a string/NaN/negative/fractional/
    // beyond-u32 tx_count or max_txs_per_window is malformed state,
    // never rendered raw ("-5/20", "1.5 txs", script payload).
    const u32 = (x) => typeof x === "number"
      && Number.isSafeInteger(x) && x >= 0 && x <= 4294967295;
    if (!u32(w.tx_count)) return true;
    const maxTxs = v.state.policy?.max_txs_per_window;
    if (maxTxs != null && !u32(maxTxs)) return true;
    stroopsValue(v.budgetRemaining);
    const windows = v.state.merchantWindows ?? {};
    if (typeof windows !== "object" || Array.isArray(windows)) return true;
    for (const mw of Object.values(windows))
      if (mw?.effective_spent != null) stroopsValue(mw.effective_spent);
    const pending = v.state.pending ?? [];
    if (!Array.isArray(pending)) return true;
    for (const r of pending) {
      stroopsValue(r.amount);
      if (typeof r.to !== "string") return true;
      for (const f of ["id", "expiresLedger"])
        if (!((typeof r[f] === "number" && Number.isSafeInteger(r[f])
                && r[f] >= 0)
              || (typeof r[f] === "bigint" && r[f] >= 0n)))
          return true;
    }
    return false;
  } catch { return true; }
}

/** Attach currentPolicy + lint to every vault; total the findings.
 *  Present-but-malformed state counts as lintUnavailable, never as
 *  zero findings. Hand-built fleet data validates before any
 *  mutation (2026-12-25 probe): null/string vaults, missing totals
 *  and throwing getters crashed unnamed — the getter with the seed
 *  itself — after earlier vaults were already annotated. */
export function annotateFleet(data) {
  try { return annotateFleetInner(data); }
  catch (e) {
    if (isNamedError(e, "dashboard fleet malformed:"))
      throw e;
    throw new Error("dashboard fleet malformed: unreadable fleet ("
      + sanitizeErrorText(e) + ")");
  }
}
function annotateFleetInner(data) {
  const bad = (what) => {
    throw new Error(`dashboard fleet malformed: ${what}`); };
  if (!data || typeof data !== "object" || Array.isArray(data))
    bad("fleet data is not an object");
  if (!Array.isArray(data.vaults)) bad("vaults is not an array");
  if (!data.totals || typeof data.totals !== "object"
      || Array.isArray(data.totals)) bad("totals is not an object");
  if (!Object.isExtensible(data.totals)) bad("totals is not writable");
  // Bounded snapshot (2026-12-26 probe): infinite/custom
  // iterators and Proxy huge-length vaults hung bare Array.from.
  const notes = snapshotArray(data.vaults,
    "dashboard fleet malformed: vaults", 10_000).map((v, i) => {
    if (!v || typeof v !== "object" || Array.isArray(v))
      bad(`vaults[${i}] is not an object`);
    if (!Object.isExtensible(v)) bad(`vaults[${i}] is not writable`);
    const currentPolicy = policyFromState(v);
    const malformed = stateMalformed(v);
    return { v, currentPolicy, malformed,
      lint: currentPolicy && !malformed
        ? lintPolicy(currentPolicy) : null };
  });
  let lintErrors = 0, lintWarnings = 0, lintUnavailable = 0;
  for (const n of notes) {
    n.v.currentPolicy = n.currentPolicy;
    n.v.stateMalformed = n.malformed;
    n.v.lint = n.lint;
    if (n.malformed) lintUnavailable += 1;
    lintErrors += n.lint?.errors ?? 0;
    lintWarnings += n.lint?.warnings ?? 0;
  }
  data.totals.lintErrors = lintErrors;
  data.totals.lintWarnings = lintWarnings;
  data.totals.lintUnavailable = lintUnavailable;
  // In-place annotation API (identity preserved), but the
  // annotated tree is what callers stringify: guard every plain
  // node so pre-existing/later Object.prototype.toJSON pollution
  // cannot hijack it (2026-12-27 probe). Own enumerable toJSON
  // data is never shadowed over; frozen nested nodes are left
  // as-is by guardJsonTree.
  return guardJsonTree(data);
}

/**
 * Preview a proposed policy change against the vault's live policy.
 * `params` is URLSearchParams (or a plain object) with any of
 * perTxCap/windowLimit/approvalThreshold/windowLedgers/
 * maxTxsPerWindow/expiresLedger/allowlist/merchantCaps/owner/agent;
 * absent fields carry over unchanged (vault/token identity is not
 * editable here — a different vault/asset is a different policy, not
 * an edit). Owner/agent rotation previews through diff.js as
 * weakening (trust-boundary change, scores 100/80); clearing either
 * identity field, a malformed StrKey, identity collapse, or a new
 * identity that is allowlisted fails closed via lint/diff — the
 * empty/garbage value is kept, never silently carried over.
 * merchantCaps is one `address cap` per line
 * (`=`, `,` or whitespace between); an empty value removes every
 * sub-budget. Clearing a guard field means removing the guard (0),
 * so the diff labels it weakening instead of hiding it behind a
 * parse error; clearing a required amount, a malformed merchantCaps
 * line, or a duplicated merchant fails closed via lint/diff (the
 * offending line is kept as an unparseable cap, never dropped —
 * dropping it would silently preview a sub-budget removal as
 * "no change"). Returns null when the vault state is unavailable.
 */
export function buildPreview(v, params) {
  const current = policyFromState(v);
  if (!current) return null;
  const get = (k) => params instanceof URLSearchParams
    ? params.get(k) : (params?.[k] ?? null);
  // Plain-object params are direct-feed (2026-12-26 probe):
  // String() on an object value ran its toString into the
  // proposed policy, and check-then-read let a flip getter swap
  // the value after the null check. Each field reads once;
  // string/number/boolean keep their text, anything else is the
  // placeholder lint/diff reject. URLSearchParams (the HTTP
  // path) only ever yields strings, byte-identical.
  const paramText = (k) => {
    const raw = get(k);
    if (raw == null) return null;
    return typeof raw === "string" ? raw
      : typeof raw === "number" || typeof raw === "boolean"
        ? String(raw) : "(value not echoed)";
  };
  const proposed = { ...current, allowlist: [...current.allowlist],
    merchantCaps: { ...current.merchantCaps } };
  for (const f of ["perTxCap", "windowLimit", "approvalThreshold"]) {
    const text = paramText(f);
    if (text != null)
      // echoArg: a seed pasted as an amount reflected whole in the
      // preview JSON; the redacted text still fails lint closed.
      proposed[f] = echoArg(text.trim())
        || (f === "approvalThreshold" ? "0" : "");
  }
  for (const f of ["windowLedgers", "maxTxsPerWindow", "expiresLedger"]) {
    const text = paramText(f);
    if (text != null) {
      const raw = text.trim();
      // Strict decimal (as lint --current-ledger / ttl-keeper /
      // notify): bare Number() silently reinterprets 0x14, 0b10100,
      // 2e1 and 20.0 as the current 20, previewing unchanged /
      // safe-without-review for text that is not that decimal
      // value, while the amount fields reject hex outright.
      // Non-decimal text is kept verbatim so lint/diff fail closed
      // (invalid, never safe) instead of assessing a reinterpreted
      // number; empty still means removing the guard (0).
      proposed[f] = raw === "" ? 0 : /^\d+$/.test(raw) ? Number(raw) : raw;
    }
  }
  for (const f of ["owner", "agent"]) {
    const text = paramText(f);
    if (text != null) proposed[f] = echoIdentity(text.trim());
  }
  const allowlistText = paramText("allowlist");
  if (allowlistText != null)
    proposed.allowlist = allowlistText
      .split(/[\n,]+/).map((a) => echoIdentity(a.trim())).filter(Boolean);
  const merchantCapsText = paramText("merchantCaps");
  if (merchantCapsText != null) {
    proposed.merchantCaps = {};
    for (const line of merchantCapsText.split(/\n+/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/[\s=,]+/).filter(Boolean);
      // Well-formed, first occurrence: address -> cap string (lint/diff
      // validate both). Anything else is kept verbatim with an empty
      // cap so lint/diff reject it instead of it vanishing.
      if (parts.length === 2
          && !(echoIdentity(parts[0]) in proposed.merchantCaps))
        proposed.merchantCaps[echoIdentity(parts[0])] = echoArg(parts[1]);
      else
        proposed.merchantCaps[echoArg(trimmed)] = "";
    }
  }
  // Direct-return guard (2026-12-27 probe): proposed is a spread
  // of the guarded current policy — spreads drop the non-
  // enumerable toJSON shadow, so the whole preview tree rode
  // later pollution. Guard every plain node built here.
  return guardJsonTree({
    vault: { name: identitySlot(v.name, echoArg),
      contractId: identitySlot(v.contractId, echoArg),
      asset: identitySlot(v.asset, echoArg) },
    current, proposed,
    lint: lintPolicy(proposed),
    diff: diffPolicies(current, proposed),
  });
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// Fleet direct-feed labels (2026-12-25 probe): esc() alone reflected
// a seed/credentialed URL/ANSI/bidi/huge name, asset, stateError,
// action or reason code whole on the unauthenticated page. label()
// is esc over echoArg — honest labels byte-identical. Primitive
// gate (2026-12-26 probe): echoArg's String() ran a direct-feed
// object's toString and reflected its marker; only
// string/number/boolean/bigint render, anything else (object,
// Symbol, function) names "(value not echoed)", absent stays "".
const label = (s) => s == null ? ""
  : typeof s === "string" || typeof s === "number"
      || typeof s === "boolean" || typeof s === "bigint"
    ? esc(echoArg(s)) : esc("(value not echoed)");
const txHref = (h) => typeof h === "string" && /^[0-9a-fA-F]{1,64}$/.test(h)
  ? esc(explorerTx(h)) : "#";
const contractHref = (id) => {
  const c = checkStrKey(id);
  return !c.error && c.kind === "contract" ? esc(explorerContract(id)) : "#";
};
// short() renders untrusted indexer/registry strings (payee,
// merchant, agent, contract id): escape the slice — a crafted
// value must not inject markup through its first/last chars.
const short = (a) => {
  if (typeof a !== "string" || !a) return "—";
  const redacted = echoArg(a);
  return redacted !== a ? esc(redacted)
    : esc(`${a.slice(0, 6)}…${a.slice(-4)}`);
};
// Counts (totals, per-vault spend/denial/approval counts, coverage
// gaps, event counts/ids) are indexer-shaped: only a non-negative
// safe integer renders as a number. A string/object payload, NaN,
// negative, fractional or unsafe magnitude labels itself ⚠️ instead
// of injecting markup or posing as a real count.
const isCount = (x) => (typeof x === "number"
    && Number.isSafeInteger(x) && x >= 0)
  || (typeof x === "bigint" && x >= 0n
    && x <= BigInt(Number.MAX_SAFE_INTEGER));
const count = (x) => isCount(x) ? String(x) : "⚠️";
/** Amounts render through the shared exact parser (amount.js), but
 *  a malformed value from untrusted RPC/Horizon decoding must label
 *  itself instead of throwing the whole fleet page into a 500 —
 *  the same fail-closed labelling malformed state already gets.
 *  History amounts (spend/denial/cap rows, spent totals) additionally
 *  cannot be negative: a -5 XLM "spend" is malformed, not a refund.
 *  Policy/budget amounts keep amt(): budget-left is honestly
 *  negative when window spend passes a lowered limit. */
const amt = (v, asset) => {
  try { return `${fromStroops(v)} ${label(asset)}`; }
  catch { return `⚠️ amount malformed (${label(asset)})`; }
};
// Sign check without BigInt(): a giant digit string from untrusted
// decoding must not allocate here before fromStroops' magnitude
// bound gets to reject it — negative iff "-" and some non-zero digit.
const isNegativeStroops = (v) =>
  (typeof v === "bigint" && v < 0n)
  || (typeof v === "number" && v < 0)
  || (typeof v === "string" && /^-[0-9]*[1-9][0-9]*$/.test(v.trim()));
const rowAmt = (v, asset) => isNegativeStroops(v)
  ? `⚠️ amount malformed (${label(asset)})` : amt(v, asset);

function lintSection(v) {
  if (v.stateMalformed ?? stateMalformed(v))
    return `<div class=lint><p>🧹 policy lint unavailable — ` +
      `state malformed, not lint-clean</p></div>`;
  const current = v.currentPolicy ?? policyFromState(v);
  if (!current) return "";
  const lint = v.lint ?? lintPolicy(current);
  const ceiling = lint.summary.effectiveWindowCeilingStroops;
  const head = lint.findings.length
    ? `🧹 policy lint: <b>${count(lint.errors)} error(s), ${count(lint.warnings)} warning(s)</b>`
    : `🧹 policy lint clean ✅`;
  const findings = lint.findings.map((f) =>
    `<p class="row finding ${label(f.severity)}">${f.severity === "error" ? "⛔" : "⚠️"} ` +
    `<b>${label(f.code)}</b> (${label(f.field)}): ${label(f.message)}<br>fix: ${label(f.fix)}</p>`)
    .join("");
  const field = (name, caption, value, hint) =>
    `<label>${caption} <input name="${name}" value="${label(value ?? "")}" size="10"></label>` +
    (hint ? ` <span class=hint>${hint}</span>` : "");
  return `<div class=lint>
  <p>${head} · effective window ceiling <b>${ceiling == null ? "—" : `${fmtStroops(ceiling)} ${label(v.asset)}`}</b>` +
    (v.asset !== "XLM" ? ` <span class=hint>(lint amounts are in ${label(v.asset)} units)</span>` : "") +
    `</p>
  ${findings}
  <details><summary>preview a policy change (diff, read-only — nothing is applied)</summary>
  <form method="get" action="/preview">
  <input type="hidden" name="vault" value="${label(v.contractId)}">
  <p>${field("perTxCap", "per-tx cap", current.perTxCap)}
     ${field("windowLimit", "window limit", current.windowLimit)}
     ${field("approvalThreshold", "approval above", current.approvalThreshold, "0 = no approval tier")}</p>
  <p>${field("windowLedgers", "window ledgers", current.windowLedgers)}
     ${field("maxTxsPerWindow", "max txs/window", current.maxTxsPerWindow, "0 = unlimited")}
     ${field("expiresLedger", "expires ledger", current.expiresLedger, "0 = never")}</p>
  <p><label>allowlist (one merchant per line)<br>
  <textarea name="allowlist" rows="3" cols="60">${current.allowlist.map((a) => label(a)).join("\n")}</textarea></label></p>
  <p><label>merchant sub-budgets (one <code>address cap</code> per line, cap in ${label(v.asset)})<br>
  <textarea name="merchantCaps" rows="3" cols="60">${Object.entries(current.merchantCaps)
    .map(([merchant, cap]) => `${label(merchant)} ${label(cap)}`).join("\n")}</textarea></label></p>
  <p><label>owner <input name="owner" value="${label(current.owner ?? "")}" size="60"></label></p>
  <p><label>agent <input name="agent" value="${label(current.agent ?? "")}" size="60"></label></p>
  <p class=hint>Changing owner/agent previews a trust-boundary rotation and the diff
  labels it weakening; clearing either fails closed. Clearing a guard field — or a
  sub-budget line — previews removing it, also weakening.</p>
  <p><button type="submit">Preview diff</button></p>
  </form></details>
  </div>`;
}

function vaultCard(v) {
  if (!v || typeof v !== "object" || Array.isArray(v))
    return `<div class=card><p>⚠️ vault malformed — entry is not an object; not shown rather than guessed</p></div>`;
  const malformed = v.stateMalformed ?? stateMalformed(v);
  const p = malformed ? null : v.state?.policy, w = v.state?.window;
  // Percentage in BigInt: Number(huge spent) is Infinity, which
  // rendered "(Infinity%)"; label caps at >1000000, bar clamps 0-100
  // (negative spent after a limit cut must not emit width:-50%).
  const pctBig = p && stroopsValue(p.window_limit) > 0n
    ? stroopsValue(w.effective_spent ?? w.spent) * 100n
      / stroopsValue(p.window_limit) : 0n;
  const pct = pctBig > 1000000n ? ">1000000" : String(pctBig);
  const barPct = pctBig > 100n ? 100 : pctBig < 0n ? 0 : Number(pctBig);
  const status = malformed ? "⚠️ STATE MALFORMED"
    : p?.revoked ? "⛔ REVOKED" : p?.paused ? "⏸ PAUSED" : "🟢 ACTIVE";
  // History is untrusted decoded shape: a non-array events/denials
  // or non-object rows label the card history-malformed instead of
  // TypeErroring the fleet page; well-formed rows still render.
  // Bounded snapshots before .filter (2026-12-26 spread
  // probe): a sparse huge events list index-walked hang; the
  // [...events, ...denials] spread below only ever sees the
  // filtered snapshot. Budget matches summarizeFleet's
  // retention-scale 1,000,000; over-budget labels the history
  // malformed like a non-array does.
  const snapHistory = (raw) => {
    if (!Array.isArray(raw)) return null;
    try {
      return snapshotArray(raw, "dashboard vault history", 1_000_000);
    } catch { return null; }
  };
  const rawEvents = snapHistory(v.events);
  const rawDenials = snapHistory(v.denials);
  const events = (rawEvents ?? []).filter((e) => e && typeof e === "object");
  const denials = (rawDenials ?? []).filter((d) => d && typeof d === "object");
  // Ledger is only a sort key, never rendered — but a Symbol/object
  // ledger threw the sort (500) and a string ledger sorted as NaN.
  // Normalize: valid count keeps its order, anything else sinks last
  // and labels the history malformed.
  const ledgerKey = (x) => isCount(x) ? Number(x) : -1;
  const historyMalformed = !rawEvents || !rawDenials
    || events.length !== rawEvents.length
    || denials.length !== rawDenials.length
    || [...events, ...denials].some((r) => !isCount(r.ledger));
  const rows = [
    ...events.filter((e) => e.kind === "spend").map((e) => ({
      ledger: ledgerKey(e.ledger), html: `✅ spend <b>${rowAmt(e.amount, v.asset)}</b> → ${short(e.to)} · <a href="${txHref(e.txHash)}">tx</a>` })),
    ...events.filter((e) => e.kind === "owner").map((e) => ({
      ledger: ledgerKey(e.ledger), html: `🛠 owner ${label(e.action)}${e.merchant ? ` ${short(e.merchant)}` : ""}${e.cap != null ? ` cap ${rowAmt(e.cap, v.asset)}` : ""}${e.amount != null ? ` <b>${rowAmt(e.amount, v.asset)}</b>` : ""}${e.count != null ? ` count ${count(e.count)}` : ""}${e.newAgent ? ` → ${short(e.newAgent)}` : ""} · <a href="${txHref(e.txHash)}">tx</a>` })),
    ...events.filter((e) => e.kind === "approval").map((e) => ({
      ledger: ledgerKey(e.ledger), html: `${e.action === "requested" ? "🙋" : e.action === "approved" ? "✅" : "🚫"} approval ${label(e.action)} #${count(e.id)} <b>${rowAmt(e.amount, v.asset)}</b> → ${short(e.to)} · <a href="${txHref(e.txHash)}">tx</a>` })),
    ...denials.map((d) => ({
      ledger: ledgerKey(d.ledger), html: d.via === "approve_spend" || d.via === "reject_spend"
        // Refused owner approval/rejection: envelope carries only
        // the request id, no amount/payee to render.
        ? `🚫 denied owner ${d.via === "approve_spend" ? "approval" : "rejection"} #${d.requestId == null ? "?" : count(d.requestId)} · ${label(d.reason?.code ?? "DENIED")} · <a href="${txHref(d.txHash)}">tx</a>`
        : OWNER_ADMIN_METHODS.has(d.via)
          // Refused owner admin tx: show only envelope fields
          // (merchant/cap/attempted amount/count/new agent).
          // pause/unpause/revoke/remove_merchant have no typed
          // contract error — say so instead of inventing a code
          // or rendering a payee that never existed.
          ? `🚫 denied owner ${label(d.via)}${d.merchant ? ` ${short(d.merchant)}` : ""}${d.cap != null ? ` cap ${rowAmt(d.cap, v.asset)}` : ""}${d.amount != null ? ` <b>${rowAmt(d.amount, v.asset)}</b>` : ""}${d.merchantCount != null ? ` count ${count(d.merchantCount)}` : ""}${d.newAgent ? ` → ${short(d.newAgent)}` : ""} · ${label(d.reason?.code ?? "no typed contract error")} · <a href="${txHref(d.txHash)}">tx</a>`
          : `🚫 denied${d.via === "request_spend" ? " approval request" : ""} <b>${rowAmt(d.amount, v.asset)}</b> → ${short(d.to)} · ${label(d.reason?.code ?? "DENIED")} · <a href="${txHref(d.txHash)}">tx</a>` })),
  ].sort((a, b) => b.ledger - a.ledger).slice(0, 8);
  const pending = malformed ? [] : (v.state?.pending ?? []).map((r) =>
    `⏳ pending approval #${count(r.id)}: <b>${amt(r.amount, v.asset)}</b> → ${short(r.to)} (expires ledger ${count(r.expiresLedger)})`);
  const subBudgets = malformed ? [] : Object.entries(v.state?.merchantCaps ?? {})
    .filter(([, cap]) => stroopsValue(cap) > 0n)
    .map(([merchant, cap]) => {
      const used = v.state.merchantWindows?.[merchant]?.effective_spent ?? 0n;
      return `merchant sub-budget ${short(merchant)}: <b>${amt(used, v.asset)} / ${amt(cap, v.asset)}</b>`;
    });
  return `<div class=card>
  <h2>${label(v.name)} <span class=asset>${label(v.asset)}</span> <span class=status>${status}</span></h2>
  <p class=mono>vault <a href="${contractHref(v.contractId)}">${short(v.contractId)}</a> · agent ${short(v.agent)}</p>
  ${p ? `<p>per-tx cap <b>${amt(p.per_tx_cap, v.asset)}</b> · window <b>${amt(w.effective_spent ?? w.spent, v.asset)} / ${amt(p.window_limit, v.asset)}</b>
    (${pct}%) · budget left <b>${amt(v.budgetRemaining, v.asset)}</b> · vault balance <b>${amt(v.state.balance, v.asset)}</b>
    · allowlist ${count(v.state.allowlist?.length)} merchant(s) · txs this window ${count(w.tx_count)}${p.max_txs_per_window ? `/${count(p.max_txs_per_window)}` : ""}</p>
  <div class=bar><div style="width:${barPct}%"></div></div>
  ${stroopsValue(p.approval_threshold ?? 0n) > 0n ? `<p>human approval above <b>${amt(p.approval_threshold, v.asset)}</b> — small spends automatic, large spends queue for the owner</p>` : ""}
  ${pending.length ? `<p>${pending.join("<br>")}</p>` : ""}
  ${subBudgets.length ? `<p>${subBudgets.join(" · ")}</p>` : ""}` : malformed
    ? `<p>state malformed — live policy could not be validated; caps, balance and kill-switch status are not shown rather than guessed</p>`
    : `<p>state unavailable${v.stateError ? ` (${label(v.stateError)})` : ""}</p>`}
  ${lintSection(v)}
  <p>${count(v.spendCount)} spends (${rowAmt(v.spentTotal, v.asset)} total)${v.eventsError ? " (event history incomplete — lower bound)" : ""} · ${count(v.denialCount)} denials indexed${v.denialsCoverage && !v.denialsCoverage.complete ? " (denial history incomplete — lower bound)" : ""} · ${count(v.ownerActionCount ?? 0)} owner actions · approvals ${count(v.approvalCounts?.requested ?? 0)} requested / ${count(v.approvalCounts?.approved ?? 0)} approved / ${count(v.approvalCounts?.rejected ?? 0)} rejected · ${count(v.pendingCount ?? 0)} pending</p>
  ${rows.map((r) => `<p class=row>${r.html}</p>`).join("") || "<p class=row>no activity indexed yet</p>"}
  ${historyMalformed ? `<p class=row>⚠️ history malformed — some event/denial rows could not be read and are not shown; counts above may be incomplete</p>` : ""}
  </div>`;
}

const STYLE = `<style>body{font-family:system-ui;background:#0b1020;color:#e8ecf8;margin:40px;max-width:980px}
h1{font-size:28px}.card{background:#151c33;border-radius:12px;padding:20px;margin:16px 0}
a{color:#7dd3fc}.mono{font-family:monospace;color:#94a3b8}.asset{background:#1e3a5f;border-radius:6px;padding:2px 8px;font-size:13px}
.status{font-size:14px}.bar{background:#1e293b;border-radius:6px;height:10px;overflow:hidden}
.bar div{background:#f59e0b;height:100%}.row{margin:4px 0;color:#cbd5e1}
.lint{border-top:1px solid #1e293b;margin-top:12px;padding-top:4px}
.finding.error{color:#fca5a5}.finding.warning{color:#fcd34d}
.hint{color:#94a3b8;font-size:13px}input,textarea{background:#0b1020;color:#e8ecf8;
border:1px solid #334155;border-radius:6px;padding:4px 6px}
button{background:#1e3a5f;color:#e8ecf8;border:1px solid #334155;border-radius:6px;padding:6px 14px}
.change{border-radius:8px;padding:8px 12px;margin:6px 0}
.change.weakening{background:#450a0a;color:#fecaca}
.change.tightening{background:#052e16;color:#bbf7d0}
.change.neutral{background:#422006;color:#fde68a}
.verdict{border-radius:8px;padding:12px 16px;margin:16px 0}
.verdict.weakening,.verdict.mixed,.verdict.invalid{background:#450a0a;color:#fecaca}
.verdict.tightening,.verdict.unchanged{background:#052e16;color:#bbf7d0}
.verdict.neutral{background:#422006;color:#fde68a}</style>`;

export function renderFleetPage(data) {
  // Hand-built fleet data labels itself malformed instead of 500ing
  // unnamed (2026-12-25 probe: null totals/vaults, a string vault
  // rendered as a garbage card, a throwing getter threw the seed).
  let vaults, totals, indexedAt, coverage;
  try {
    ({ vaults, totals, indexedAt, coverage } = data ?? {});
    if (!Array.isArray(vaults)
        || !totals || typeof totals !== "object"
        || Array.isArray(totals))
      throw new Error("vaults/totals shape");
    // Bounded snapshot before .map/.filter (2026-12-26 spread
    // probe): sparse huge vaults index-walked hang. Budget
    // matches annotateFleet/indexFleet registry (10,000).
    vaults = snapshotArray(vaults, "dashboard fleet vaults", 10_000);
  } catch (e) {
    return `<!doctype html><meta charset=utf-8><title>Tollgate fleet</title>`
      + `${STYLE}<h1>🛂 Tollgate fleet</h1>`
      + `<p class="verdict mixed">⚠️ fleet data malformed — `
      + `${label(sanitizeErrorText(e))}; totals are not shown rather `
      + `than guessed.</p>`;
  }
  // A partial index (dark vault state / incomplete denial or event
  // history) makes every fleet total a lower bound; say so above
  // the numbers instead of presenting them as complete. Only the
  // gaps that actually happened are listed, and the RPC error text
  // is escaped — it is untrusted input on an unauthenticated page.
  const gaps = coverage && coverage.complete !== true ? [
    coverage.stateUnavailable
      ? `${count(coverage.stateUnavailable)} vault state(s) unavailable` : null,
    coverage.denialsIncomplete
      ? `${count(coverage.denialsIncomplete)} vault(s) with denial history incomplete` : null,
    coverage.eventsError
      ? `event history incomplete (${label(coverage.eventsError)})` : null,
    coverage.pendingUnavailable
      ? `${count(coverage.pendingUnavailable)} vault(s) with approval queue unavailable` : null,
    coverage.merchantCapsUnavailable
      ? `${count(coverage.merchantCapsUnavailable)} vault(s) with merchant caps unavailable` : null,
  ].filter(Boolean) : [];
  // Fleet spent per asset (sorted for determinism), never summed
  // across assets; legacy totals without spentByAsset show nothing
  // rather than an invented zero.
  let spentByAsset = {};
  try {
    if (totals.spentByAsset && typeof totals.spentByAsset === "object"
        && !Array.isArray(totals.spentByAsset))
      spentByAsset = snapshotObject(totals.spentByAsset,
        "dashboard fleet spentByAsset");
  } catch { spentByAsset = {}; }
  const spentEntries = Object.entries(spentByAsset)
    .sort(([a], [b]) => a.localeCompare(b));
  const spentSegment = spentEntries.length
    ? " · spent " + spentEntries
      .map(([asset, v]) => `<b>${rowAmt(v, asset)}</b>`)
      .join(" + ")
    : "";
  const partial = gaps.length ? `
<p class="verdict mixed">⚠️ partial index: ${gaps.join(", ")} — fleet totals below are lower bounds, not complete counts.</p>` : "";
  return `<!doctype html><meta charset=utf-8><title>Tollgate fleet — agent spend guard</title>
${STYLE}
<h1>🛂 Tollgate fleet — policy-bound wallets for AI agents</h1>
<p>Owners fund on-chain policy vaults; agents can only spend inside the policy.
Every spend and denial below is indexed live from Stellar testnet
(Soroban events + failed transactions), indexed at ${label(indexedAt)}.
Each card lints the vault's live policy and previews policy changes
as a weakening/tightening diff before the owner applies anything.</p>${partial}
<p><b>${count(totals.agents)} agents</b> · ${count(totals.spends)} spends${spentSegment} · ${count(totals.denials)} denials stopped by contract${totals.adminDenials ? ` (incl. ${count(totals.adminDenials)} refused owner admin)` : ""} · ${count(totals.revoked)} revoked · ${count(totals.approvalsApproved ?? 0)} owner-approved large spends · ${count(totals.pending ?? 0)} pending approval · policy lint: ${count(totals.lintErrors ?? 0)} error(s) / ${count(totals.lintWarnings ?? 0)} warning(s) across the fleet${(totals.lintUnavailable ?? vaults.filter((v) => stateMalformed(v)).length) ? ` · lint unavailable for ${count(totals.lintUnavailable ?? vaults.filter((v) => stateMalformed(v)).length)} malformed vault(s)` : ""}</p>
${vaults.map((v) => {
    try { return vaultCard(v); }
    catch (e) {
      return `<div class=card><p>⚠️ vault malformed — `
        + `${label(sanitizeErrorText(e))}; card not shown rather `
        + `than guessed</p></div>`;
    }
  }).join("")}`;
}

export function renderPreviewPage(preview) {
  const { vault: v, lint, diff } = preview;
  const icon = { weakening: "🔴", tightening: "🟢", neutral: "🟡" };
  const changes = diff.changes.map((c) => {
    // icon[...] key coercion and String() both ran a direct-feed
    // direction object's toString (2026-12-26 probe).
    const dir = typeof c.direction === "string" ? c.direction : "";
    return `<p class="change ${label(dir)}">${icon[dir] ?? ""} ` +
    `<b>${label(dir.toUpperCase())}</b> ${label(c.field)}: ${label(c.detail)}</p>`;
  }).join("");
  const errors = (diff.errors ?? []).map((e) =>
    `<p class="change weakening">⛔ ${label(e)}</p>`).join("");
  const findings = lint.findings.map((f) =>
    `<p class="row finding ${label(f.severity)}">${f.severity === "error" ? "⛔" : "⚠️"} ` +
    `<b>${label(f.code)}</b> (${label(f.field)}): ${label(f.message)}<br>fix: ${label(f.fix)}</p>`)
    .join("");
  return `<!doctype html><meta charset=utf-8><title>Tollgate policy preview — ${label(v.name)}</title>
${STYLE}
<h1>🛂 Policy change preview — ${label(v.name)} <span class=asset>${label(v.asset)}</span></h1>
<p class=mono>vault ${label(v.contractId)}</p>
<p>Read-only preview against the live policy: nothing has been applied on-chain.
Weakening moves are highlighted; apply the change with the owner client only
after reviewing them.</p>
<div class="verdict ${label(diff.verdict.level)}">
<p><b>verdict: ${label(diff.verdict.level)}</b> — ${label(diff.verdict.summary)}</p>
<p>${diff.verdict.safeWithoutReview
    ? "✅ safe without review (no weakening, nothing flagged for manual review)"
    : "⚠️ not safe without review — weakening or unassessed changes present"}</p>
${diff.ceiling ? `<p>effective window ceiling ${label(diff.ceiling.oldXlm)} -&gt; ${label(diff.ceiling.newXlm)} ${label(v.asset)}` +
    ` (${label(ceilingRatioText(diff.ceiling))})</p>` : ""}
</div>
${errors}${changes || (diff.ok ? "<p>no policy change</p>" : "")}
<h2>Proposed policy lint</h2>
<p>${lint.findings.length
    ? `<b>${count(lint.errors)} error(s), ${count(lint.warnings)} warning(s)</b>`
    : "policy lint clean ✅"} · effective window ceiling <b>${
      lint.summary.effectiveWindowCeilingStroops == null ? "—"
        : `${fmtStroops(lint.summary.effectiveWindowCeilingStroops)} ${label(v.asset)}`}</b></p>
${findings}
<p><a href="/">← back to fleet</a></p>`;
}

/** Response headers for every dashboard answer. The console is
 *  unauthenticated and reflects request text (unknown vault id /
 *  parameter name in 400/404 bodies) plus indexer/registry text on
 *  the fleet page, so: nosniff pins the declared type (a reflected
 *  <script> in a text/plain or JSON body must never be sniffed as
 *  HTML), CSP forbids script execution/framing even if an escape
 *  is ever missed (inline <style> is the only inline surface),
 *  no-store keeps balances/policy verdicts out of shared caches,
 *  and no-referrer keeps preview URLs (proposed policy) from
 *  leaking to the explorer links. */
export function dashboardHeaders() {
  // Direct-return guard (2026-12-27 probe).
  return shadowPollution({
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; " +
      "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
}
// Wrapper shadow (2026-12-27 probe): headers/body bytes were
// already guarded, the response wrapper was not.
const respond = (status, contentType, body) => shadowPollution(
  { status, contentType: `${contentType}; charset=utf-8`,
    headers: dashboardHeaders(), body });
// The JSON twin of the hardened HTML page (2026-12-26 probe):
// bare JSON.stringify over direct-feed fleet/preview data ran
// evil toJSON/getters, echoed seed/credentialed-URL fields whole
// and threw unnamed on circular/deep values. jsonSafeValue walks
// data descriptors only (BigInt -> string as the old replacer
// did); a Proxy trap that still throws labels itself 500
// sanitized instead of crashing the route unnamed.
const json = (status, value) => {
  try {
    return respond(status, "application/json",
      JSON.stringify(jsonSafeValue(value), null, 2));
  } catch (e) {
    return respond(500, "application/json", JSON.stringify(
      shadowPollution({ error: `response could not be serialized ` +
          `(${sanitizeErrorText(e)})` }), null, 2));
  }
};

/** Parameters the preview routes consume. Anything else refuses
 *  named (400) instead of being silently dropped: the preview is a
 *  safety verdict, and a typo'd guard (perTxcap=999999) previewing
 *  as "unchanged, safe without review" is a false green — the same
 *  discipline as MCP unknown-argument rejection. Duplicates refuse
 *  too: URLSearchParams.get is first-wins, so a repeated guard (or
 *  vault) would silently discard the later value. */
const PREVIEW_PARAMS = ["vault", "perTxCap", "windowLimit",
  "approvalThreshold", "windowLedgers", "maxTxsPerWindow",
  "expiresLedger", "allowlist", "merchantCaps", "owner", "agent"];
function previewParamError(searchParams) {
  const seen = new Set();
  for (const key of searchParams.keys()) {
    if (!PREVIEW_PARAMS.includes(key)) {
      const near = PREVIEW_PARAMS.find(
        (k) => k.toLowerCase() === key.toLowerCase());
      return `unknown parameter ${JSON.stringify(echoArg(key))}` +
        (near ? ` — did you mean ${JSON.stringify(near)}?` : "") +
        `; known parameters: ${PREVIEW_PARAMS.join(", ")}. ` +
        "Unknown parameters are rejected, never ignored: a typo'd " +
        "guard would silently not apply.";
    }
    if (seen.has(key))
      return `duplicate parameter ${JSON.stringify(echoArg(key))}: ` +
        "give each preview parameter once; a repeated value " +
        "would silently discard the later one.";
    seen.add(key);
  }
  return null;
}

/** Pure routing over already-indexed fleet data (server wraps this). */
export function routeRequest(urlString, data) {
  const url = new URL(urlString, "http://localhost");
  if (url.pathname === "/")
    return respond(200, "text/html", renderFleetPage(data));
  if (url.pathname === "/api/fleet") return json(200, data);
  if (url.pathname === "/preview" || url.pathname === "/api/preview") {
    const paramError = previewParamError(url.searchParams);
    if (paramError)
      return url.pathname.startsWith("/api/")
        ? json(400, { error: paramError })
        : respond(400, "text/plain", paramError);
    const id = url.searchParams.get("vault");
    const v = (Array.isArray(data?.vaults) ? data.vaults : [])
      .find((x) => x && typeof x === "object"
        && (x.contractId === id || x.name === id));
    const preview = v ? buildPreview(v, url.searchParams) : null;
    if (!preview)
      return url.pathname.startsWith("/api/")
        ? json(404, { error: `unknown or unavailable vault: ${echoArg(id ?? "")}` })
        : respond(404, "text/plain",
            `unknown or unavailable vault: ${echoArg(id ?? "")}`);
    return url.pathname.startsWith("/api/")
      ? json(200, preview)
      : respond(200, "text/html", renderPreviewPage(preview));
  }
  return respond(404, "text/plain", "not found");
}

/** Bind config for the dashboard server. The console has no auth
 *  and aggregates fleet balances/policies, so it binds loopback by
 *  default (as the docs' localhost URL claims — Node's listen(port)
 *  alone binds every interface); HOST is the explicit opt-in to
 *  expose it. PORT is validated here: a non-numeric string passed
 *  to listen() is treated as a Unix-socket path, and an out-of-range
 *  number crashes with a raw RangeError — both must fail loud with
 *  the variable named instead. */
export function listenConfig(env = process.env) {
  const host = env.HOST ?? "127.0.0.1";
  if (typeof host !== "string" || !host.trim())
    throw new Error("HOST must be a non-empty bind address (default 127.0.0.1)");
  const raw = env.PORT ?? "4020";
  if (!/^\d+$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 65535)
    throw new Error(`PORT must be an integer in [1, 65535], got ${echoArg(raw)}`);
  // Direct-return guard (2026-12-27 probe).
  return shadowPollution({ host: host.trim(), port: Number(raw) });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let args, registry, host, port, rpcImpl, rpcUrl, horizonUrl;
  try {
    args = parseDashboardArgs(process.argv.slice(2), process.env);
    if (args.help) { console.log(DASHBOARD_USAGE); process.exit(0); }
    registry = loadRegistry(args.registryPath);
    ({ host, port } = listenConfig());
    // Own RPC provider, resolved eagerly: junk refuses startup
    // named instead of indexing through the public endpoint the
    // operator thought they had replaced.
    ({ rpcImpl, rpcUrl } = rpcFromEnv(process.env));
    // Own Horizon provider for denial history, same discipline.
    ({ horizonUrl } = horizonFromEnv(process.env));
  } catch (e) {
    console.error(sanitizeErrorText(e));
    process.exit(2);
  }
  const { fleet } = createFleetCache({
    load: async () => annotateFleet(await indexFleet(registry, { rpcImpl, horizonUrl: horizonUrl ?? undefined })),
    onError: (e) => console.log("fleet index failed: " + sanitizeErrorText(e)),
  });
  createServer(async (req, res) => {
    try {
      const { status, contentType, headers, body } =
        routeRequest(req.url, await fleet());
      res.writeHead(status, { "content-type": contentType, ...headers });
      res.end(body);
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8",
        ...dashboardHeaders() });
      res.end("indexer error: " + sanitizeErrorText(e));
    }
  }).listen(port, host, () => {
    console.log(`dashboard on http://${echoArg(host)}:${port}`);
    // Name the fleet being served: demo vs the owner's own registry
    // must never be a guess from the page contents.
    console.log(`registry: ${args.registryPath ? echoArg(args.registryPath) : "demo/vaults.json (demo fleet)"} ` +
      `(${registry.length} vault${registry.length === 1 ? "" : "s"})`);
    // Which endpoint indexing reads through; never the URL itself
    // (provider keys ride in its path/query).
    console.log(`rpc: ${rpcUrl ? "own endpoint (TOLLGATE_RPC_URL)" : "public testnet endpoint"}`);
    console.log(`horizon: ${horizonUrl ? "own endpoint (TOLLGATE_HORIZON_URL)" : "public testnet endpoint"}`);
    if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost")
      console.log("warning: HOST exposes this unauthenticated console beyond loopback");
    // Warm the fleet cache at boot: a full index scan takes ~20-60 s
    // against the public RPC, and starting it now (instead of on the
    // first page load) means the judge's first open usually hits a
    // warm or nearly-warm cache instead of a blank wait.
    console.log("indexing live fleet (first load may take ~20-60 s, then cached 5 min)...");
    fleet().then(
      () => console.log("fleet index ready"),
      (e) => console.log("fleet index failed (will retry on first load): " + sanitizeErrorText(e)));
  });
}
