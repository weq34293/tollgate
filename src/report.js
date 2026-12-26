// Owner audit report: the export behind the dashboard.
//
// The dashboard answers "what is happening now?"; an owner who hands
// an agent a budget also has to answer accounting's "what was spent,
// to whom, and what was refused?" — in a file, not a screenshot.
// buildAuditReport turns indexer records (src/indexer.js: spend /
// approval / owner events + recovered denials) into one ledger-ordered
// row set plus per-vault and per-asset summaries:
//
//  - amounts are exact stroops strings plus a decimal rendering
//    (fromStroops) — never floats, so a 1-stroop spend and a
//    >2^53-stroop spend both survive JSON/CSV round-trips;
//  - totals are split by asset: XLM and USDC are never summed into
//    one meaningless number;
//  - native x402 spends (recovered from the SEP-41 transfer event,
//    via:"transfer" in the indexer) are labelled via:"native-x402"
//    so the owner can tell which rail a payment took;
//  - owner money/policy events keep their values: deposit/withdraw
//    amounts, the full limits tuple, allowlist counts, agent
//    rotation old -> new, a cleared merchant cap, and an approval
//    request's expiry ledger — an audit row that only names the
//    action cannot answer accounting's questions. Per-vault and
//    per-asset deposited/withdrawn totals ride along (not a net
//    balance claim: direct token transfers in are not indexed);
//  - CSV text cells are spreadsheet-formula-neutralized (a vault
//    named "=2+5..." must not execute in Excel/Sheets), while
//    genuinely signed numeric amounts stay numbers; control/bidi
//    chars render as visible escapes in CSV/detail/refusals so a
//    foreign name cannot clear/overwrite or forge rows in the
//    owner's terminal (structured JSON fields keep raw values);
//  - a denial whose code was recovered by replaying check_spend
//    keeps reasonSource:"replay" — state may have moved since the
//    denial, and the export must not present it as on-chain fact.
//
// CLI: npm run report [-- --format json|csv] [--out file]
//      [--registry demo/vaults.json]
// Indexes the live fleet (same scan as the dashboard, ~1 minute on
// the public RPC) and prints or writes the report. Read-only: no
// keys, no signing.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fromStroops, explorerTx, OWNER_ADMIN_METHODS, rpcFromEnv, horizonFromEnv } from "./vault.js";
import { loadRegistry } from "./dashboard.js";
import { OWNER_EVENTS } from "./indexer.js";
import { termSafe, echoArg, checkStrKey, sanitizeErrorText, isNamedError, snapshotArray, snapshotArgv, guardJsonTree } from "./lint.js";

const amountFields = (amount) => amount == null
  ? { amountStroops: null, amount: null }
  : { amountStroops: BigInt(amount).toString(), amount: fromStroops(amount) };


// Input trust (2026-12-23 probe): malformed indexer records used to
// export as false totals or die unnamed — an unknown event kind
// vanished (0 rows, spent 0, export looked complete), negative
// spends/deposits totalled as negative money, a string `events`
// iterated char-by-char into a zero report, a string `denials`
// counted as 1, junk approval actions invented summary buckets, and
// null/junk/float amounts, null entries and a "__proto__" merchant
// key crashed with bare TypeError/SyntaxError. An audit export
// refuses malformed records named instead: no guessed values, no
// silently dropped rows. Honest shapes stay: decimal-string and
// BigInt amounts, cap 0 (cleared sub-budget), null denial amount
// (refused approve/reject carries no amount).
const badRecord = (where, what) => {
  // termSafe: `where` interpolates foreign action/kind strings, and
  // the refusal lands on the owner's terminal (console.error) — a
  // crafted action must not clear/overwrite the refusal itself.
  throw new Error(termSafe(`audit report input malformed: ${where} ${what}; `
    + "refusing to export false totals — re-index or fix the record"));
};
const isRecord = (x) => x != null && typeof x === "object" && !Array.isArray(x);
// Error echoes are truncated like amount.js showAmount: indexer
// records are untrusted, and a giant junk value used to echo whole
// (1M chars) into the refusal.
const show = (s) => s.length <= 48 ? s : `${s.slice(0, 32)}…(${s.length} chars)`;
// Refusal echoes of untrusted record fields (2026-12-26 probe):
// show(JSON.stringify(value)) called an evil value's toJSON and
// echoed its marker at every field gate (ledger/u32/id/txHash/at/
// address/approval action/kind/denial via/reasonSource), echoed a
// seed-shaped string's 32-char prefix (a 32-char seed whole) and a
// credentialed URL whole with no redaction, and degraded Symbol/
// function/BigInt/circular values to the outer unreadable guard.
// The amount gate's discipline, shared: echo only string/number/
// boolean primitives (no user code runs), echoArg redaction before
// show() truncation (truncating first leaves a prefix the bounded
// redaction shape no longer matches), "(value not echoed)" for
// everything else. shownValue keeps the JSON rendering (strings
// quoted, numbers/booleans bare, null/NaN as null); shownString
// keeps spend-via/owner-action's String() rendering (every
// primitive quoted, control chars termSafe-escaped first) —
// honest primitive text byte-identical in both.
const shownValue = (value) => value == null ? "null"
  : typeof value === "string" || typeof value === "number"
      || typeof value === "boolean"
    ? show(echoArg(JSON.stringify(value)))
    : "(value not echoed)";
const shownString = (value) =>
  typeof value === "string" || typeof value === "number"
      || typeof value === "boolean"
    ? show(JSON.stringify(echoArg(String(value))))
    : "(value not echoed)";
function stroops(value, where, { nullable = false } = {}) {
  if (value == null) {
    if (nullable) return null;
    badRecord(where, "amount is missing");
  }
  // Bound before allocating: fromStroops checks the 128-significant-
  // digit magnitude (and integer shape) before any BigInt exists, so
  // a giant amount string is refused named instead of first
  // allocating a giant BigInt (~0.6 s at 1M digits) that the bound
  // then rejects. Zero padding and i128 edges stay exact.
  if (typeof value !== "bigint"
      && !(typeof value === "string" && /^-?\d+$/.test(value))
      && !(typeof value === "number" && Number.isSafeInteger(value))) {
    // Echo only primitives whose String() runs no user code: an
    // evil amount object's toString was called here and its marker
    // rode the refusal, as did a Symbol description (2026-12-26
    // probe). Primitive echoes go through echoArg redaction before
    // show() truncation — truncating first left a seed-shaped
    // string's 32-char prefix (or a credentialed URL) whole, past
    // the bounded redaction shape. Honest primitive text identical.
    const shown = typeof value === "string" || typeof value === "number"
        || typeof value === "boolean"
      ? show(echoArg(JSON.stringify(String(value))))
      : "(value not echoed)";
    badRecord(where, `amount ${shown} is not an integer stroops value`);
  }
  try { fromStroops(value); }
  catch (e) { badRecord(where, `amount ${e.message}`); }
  const n = BigInt(value);
  if (n < 0n) badRecord(where, `amount ${show(String(n))} stroops is negative`);
  return n;
}
function ledgerOf(rec, where) {
  if (!Number.isInteger(rec.ledger) || rec.ledger < 0)
    badRecord(where, `ledger ${shownValue(rec.ledger)} is not a non-negative integer`);
  return rec.ledger;
}
// Non-amount numerics the detail text renders as fact (limits tuple,
// allowlist count, approval id/expiry, attempted merchant count):
// the indexer emits u32 numbers (id: non-negative safe integer), and
// a foreign -5 / NaN / "3\nfake" used to export as audit fact.
function u32Of(value, where, what) {
  if (!Number.isInteger(value) || value < 0 || value > 4294967295)
    badRecord(where, `${what} ${shownValue(value)} is not a u32`);
  return value;
}
function idOf(value, where, what) {
  if (!Number.isSafeInteger(value) || value < 0)
    badRecord(where, `${what} ${shownValue(value)} is not a non-negative integer id`);
  return value;
}
// Structured envelope fields get the indexer discipline at this
// boundary too (2026-12-24 probe): buildAuditReport also takes
// hand-built / foreign fleet records, and their txHash/at/address
// slots rode raw into the export — an ANSI txHash landed raw in
// JSON, a path-shaped one rewrote the explorer URL
// (tx/../../etc?x=1), a missing one minted tx/undefined, junk at
// (-5, object, year 99999) exported as audit fact, and an
// injection string in to/merchant became the merchant of record
// and a spentByMerchant bucket ("[object Object]" / "undefined"
// for object/missing to). CSV termSafe escaping does not fix a
// forged explorer link or a false merchant in JSON. Honest shapes
// are exact, mirroring decodeEvent/fetchDenials: 64-hex hash,
// RFC3339 close time (nullable), checksum-valid StrKeys. Labels
// keep label discipline: vault name is a string or absent, asset
// buckets like summarizeFleet (non-blank string trimmed, else
// "unknown", prototype-safe totals).
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
function txHashOf(rec, where) {
  if (typeof rec.txHash !== "string" || !TX_HASH_RE.test(rec.txHash))
    badRecord(where, `txHash ${shownValue(rec.txHash)} is not a 64-hex hash`);
  return rec.txHash;
}
const AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
function atOf(value, where, what = "at") {
  if (value == null) return null;
  const m = typeof value === "string" ? AT_RE.exec(value) : null;
  const ok = m && (() => {
    const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const off = m[8] === "Z" ? [0, 0] : m[8].slice(1).split(":").map(Number);
    return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1]
      && h <= 23 && mi <= 59 && sec <= 60 && off[0] <= 23 && off[1] <= 59;
  })();
  if (!ok)
    badRecord(where, `${what} ${shownValue(value)} is not an RFC3339 timestamp`);
  return value;
}
function addressOf(value, where, what, { kinds = ["account", "contract"], nullable = false } = {}) {
  if (value == null && nullable) return null;
  const check = checkStrKey(value);
  if (check.error || !kinds.includes(check.kind))
    badRecord(where, `${what} ${shownValue(value)} is not a checksum-valid ${kinds.join("/")} StrKey`);
  return value;
}
function limitsOf(limits, where) {
  if (!isRecord(limits)) badRecord(where, "limits is not an object");
  return {
    perTxCap: stroops(limits.perTxCap, `${where} limits.perTxCap`),
    windowLimit: stroops(limits.windowLimit, `${where} limits.windowLimit`),
    maxTxsPerWindow: u32Of(limits.maxTxsPerWindow, where, "limits.maxTxsPerWindow"),
    expiresLedger: u32Of(limits.expiresLedger, where, "limits.expiresLedger"),
    approvalThreshold: stroops(limits.approvalThreshold, `${where} limits.approvalThreshold`),
  };
}

// Fleet-envelope trust (2026-12-25 probe): the label/coverage/error
// slots around the validated records rode raw — a seed/credentialed
// URL/ANSI/bidi/huge vault name or asset minted export rows and a
// totals bucket, coverage complete:"yes" exported as complete,
// stateError/eventsError/denialsCoverage/coverage objects passed
// through whole (unknown fields included), duplicate vaults
// double-counted every spend, an unknown owner action exported as
// audit fact, and a throwing getter threw the seed itself. Labels
// take echoArg (the summarizeFleet asset discipline), error text
// sanitizeErrorText (already applied at the indexer source, so
// honest text is byte-identical), coverage keeps only its known
// typed fields, and duplicates/unknown actions refuse named.
const errorTextOf = (value, where, what) => {
  if (value == null) return null;
  if (typeof value !== "string" || !value.trim())
    badRecord(where, `${what} is not a non-empty string or null`);
  return sanitizeErrorText(value);
};
const countOf = (value, where, what) => {
  if (!Number.isSafeInteger(value) || value < 0)
    badRecord(where, `${what} is not a non-negative integer count`);
  return value;
};
function denialsCoverageOf(value, where) {
  if (value == null) return null;
  if (!isRecord(value))
    badRecord(where, "denialsCoverage.complete is not a boolean");
  // Single reads: complete/truncated flipping after the boolean
  // check exported a seed as complete (2026-12-26 probe).
  const complete = value.complete;
  if (typeof complete !== "boolean")
    badRecord(where, "denialsCoverage.complete is not a boolean");
  const out = { complete };
  const pagesFetched = value.pagesFetched;
  if (pagesFetched !== undefined)
    out.pagesFetched = countOf(pagesFetched, where,
      "denialsCoverage.pagesFetched");
  for (const f of ["truncated", "ownerScanned"]) {
    const flag = value[f];
    if (flag !== undefined) {
      if (typeof flag !== "boolean")
        badRecord(where, `denialsCoverage.${f} is not a boolean`);
      out[f] = flag;
    }
  }
  const error = value.error;
  if (error !== undefined)
    out.error = errorTextOf(error, where, "denialsCoverage.error");
  const malformedRecords = value.malformedRecords;
  if (malformedRecords !== undefined)
    out.malformedRecords = countOf(malformedRecords, where,
      "denialsCoverage.malformedRecords");
  return out;
}
function coverageOf(value) {
  if (value == null) return null;
  if (!isRecord(value))
    badRecord("coverage", "complete is not a boolean");
  const complete = value.complete;
  if (typeof complete !== "boolean")
    badRecord("coverage", "complete is not a boolean");
  const out = { complete };
  for (const f of ["stateUnavailable", "denialsIncomplete",
      "pendingUnavailable", "merchantCapsUnavailable"]) {
    const count = value[f];
    if (count !== undefined)
      out[f] = countOf(count, "coverage", `coverage.${f}`);
  }
  const eventsError = value.eventsError;
  if (eventsError !== undefined)
    out.eventsError = errorTextOf(eventsError, "coverage",
      "coverage.eventsError");
  return out;
}
// One read per known record field (2026-12-26 probe): event/denial
// fields were re-read after validation, so a flip getter showed
// the gate a valid ledger/txHash/id/via/action and the row a seed.
// The snapshot is plain; every later read is the checked value.
// data keeps its length with only the tuple head read once;
// reason collapses to its code read once.
function snapshotRecord(rec, fields) {
  const out = {};
  for (const f of fields) out[f] = rec[f];
  if (Array.isArray(out.data)) {
    const raw = out.data, len = raw.length, data = [];
    data.length = len;
    for (let i = 0; i < Math.min(len, 6); i++) data[i] = raw[i];
    out.data = data;
  }
  if (isRecord(out.reason)) out.reason = { code: out.reason.code };
  return out;
}
const EVENT_FIELDS = ["kind", "ledger", "txHash", "at", "amount", "to",
  "via", "action", "id", "expiresLedger", "cap", "limits", "count",
  "merchant", "newAgent", "oldAgent", "data"];
const DENIAL_FIELDS = ["ledger", "txHash", "at", "amount", "errorCode",
  "via", "reasonSource", "reason", "to", "merchant", "newAgent", "cap",
  "merchantCount", "limits", "requestId"];

/** Pure: indexer fleet data -> audit report (JSON-safe, no BigInt).
 *  Index coverage rides along (top-level + per vault): a partial
 *  index must not export as complete, and vaults indexed before
 *  coverage existed export null (unknown), never silently complete. */
export function buildAuditReport(input = {}) {
  try { return buildAuditReportInner(input); }
  catch (e) {
    // A throwing getter on hand-built records must refuse named
    // sanitized, never throw the seed it hid behind.
    if (isNamedError(e, "audit report input malformed:"))
      throw e;
    badRecord("fleet", `unreadable record (${sanitizeErrorText(e)})`);
  }
}
function buildAuditReportInner(input) {
  if (!isRecord(input)) badRecord("fleet", "is not an object");
  let { vaults = [], indexedAt = null, coverage = null } = input;
  if (!Array.isArray(vaults)) badRecord("vaults", "is not an array");
  indexedAt = atOf(indexedAt, "indexedAt", "indexedAt");
  coverage = coverageOf(coverage);
  const seenVaults = new Set(), seenIds = new Set(), seenNames = new Set();
  const rows = [];
  const vaultSummaries = [];
  const totalsByAsset = Object.create(null);

  for (const [vi, v] of vaults.entries()) {
    if (!isRecord(v)) badRecord(`vaults[${vi}]`, "is not an object");
    if (seenVaults.has(v))
      badRecord(`vaults[${vi}]`, "is the same vault object twice");
    seenVaults.add(v);
    // Vault envelope fields read once (2026-12-26 probe): name
    // flipped string -> object into the export, asset flipped to
    // a trim() bucket, denials flipped to a fake length after
    // iteration — the checked value is the used value.
    const rawName = v.name, rawEvents = v.events, rawDenials = v.denials;
    const where = `vault ${typeof rawName === "string"
      ? echoArg(rawName) : vi}`;
    for (const [field, list] of [["events", rawEvents],
        ["denials", rawDenials]]) {
      if (list !== undefined && !Array.isArray(list))
        badRecord(where, `${field} is not an array`);
    }
    if (rawName != null && typeof rawName !== "string")
      badRecord(where, "vault name is not a string");
    const contractId = addressOf(v.contractId, where, "contractId", { kinds: ["contract"] });
    if (seenIds.has(contractId))
      badRecord(where, "duplicate contractId in fleet");
    seenIds.add(contractId);
    const name = typeof rawName === "string" ? echoArg(rawName) : rawName;
    if (typeof name === "string" && name) {
      if (seenNames.has(name)) badRecord(where, "duplicate vault name in fleet");
      seenNames.add(name);
    }
    const agent = addressOf(v.agent, where, "agent", { kinds: ["account"], nullable: true });
    const rawAsset = v.asset;
    const asset = typeof rawAsset === "string" && rawAsset.trim()
      ? echoArg(rawAsset.trim()) : "unknown";
    const base = { vault: name, contractId, asset };
    const spentByMerchant = Object.create(null);
    const denialsByCode = Object.create(null);
    const approvals = { requested: 0, approved: 0, rejected: 0 };
    let spent = 0n, spends = 0, nativeX402Spends = 0, ownerActions = 0;
    let deposited = 0n, withdrawn = 0n;

    for (const [ei, rawEvent] of (rawEvents ?? []).entries()) {
      if (!isRecord(rawEvent)) badRecord(where, `events[${ei}] is not an object`);
      const e = snapshotRecord(rawEvent, EVENT_FIELDS);
      ledgerOf(e, `${where} events[${ei}]`);
      const txHash = txHashOf(e, `${where} events[${ei}]`);
      const at = atOf(e.at, `${where} events[${ei}]`);
      if (e.kind === "spend") {
        const amt = stroops(e.amount, `${where} spend at ledger ${e.ledger}`);
        const to = addressOf(e.to, `${where} spend at ledger ${e.ledger}`, "spend to");
        if (e.via != null && e.via !== "transfer" && e.via !== "spend")
          badRecord(where, `spend via ${shownString(e.via)} is not spend/transfer at ledger ${e.ledger}`);
        const via = e.via === "transfer" ? "native-x402" : "spend";
        rows.push({ ...base, ledger: e.ledger, at, kind: "spend",
          via, to, ...amountFields(amt),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: via === "native-x402" ? "native x402 exact payment" : "vault spend",
          txHash, explorer: explorerTx(txHash) });
        spent += amt; spends += 1;
        if (via === "native-x402") nativeX402Spends += 1;
        const m = spentByMerchant[to] ??= { stroops: 0n, spends: 0 };
        m.stroops += amt; m.spends += 1;
      } else if (e.kind === "approval") {
        if (!["requested", "approved", "rejected"].includes(e.action))
          badRecord(where, `unknown approval action ${shownValue(e.action)} at ledger ${e.ledger}`);
        const amt = stroops(e.amount, `${where} approval at ledger ${e.ledger}`);
        idOf(e.id, `${where} approval at ledger ${e.ledger}`, "approval id");
        if (e.expiresLedger != null)
          u32Of(e.expiresLedger, `${where} approval at ledger ${e.ledger}`, "approval expiresLedger");
        approvals[e.action] += 1;
        rows.push({ ...base, ledger: e.ledger, at, kind: "approval",
          via: null,
          to: addressOf(e.to, `${where} approval at ledger ${e.ledger}`, "approval to", { nullable: true }),
          ...amountFields(amt),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: termSafe(`approval ${e.action} #${e.id}`
            + (e.expiresLedger != null ? ` expiresLedger=${e.expiresLedger}` : "")),
          txHash, explorer: explorerTx(txHash) });
      } else if (e.kind === "owner") {
        if (!OWNER_EVENTS.has(e.action))
          badRecord(where, `unknown owner action ${shownString(e.action ?? "")} at ledger ${e.ledger}`);
        ownerActions += 1;
        // Structured fields from decodeEvent; fall back to the raw
        // data tuple so records indexed before they existed (or
        // built by hand) still export their values.
        const data = Array.isArray(e.data) ? e.data : null;
        const rawMoney = e.amount ?? e.cap
          ?? ((e.action === "deposit" || e.action === "withdraw"
            || e.action === "m_cap") && data ? data[0] : null);
        const money = stroops(rawMoney, `${where} owner ${e.action} at ledger ${e.ledger}`,
          { nullable: true });
        if (e.action === "deposit" && money != null) deposited += money;
        if (e.action === "withdraw" && money != null) withdrawn += money;
        const rawLimits = e.limits ?? (e.action === "limits" && data?.length >= 6 ? {
          perTxCap: data[0], windowLimit: data[1], maxTxsPerWindow: data[2],
          expiresLedger: data[3], approvalThreshold: data[4] } : null);
        const limits = rawLimits == null ? null
          : limitsOf(rawLimits, `${where} owner limits at ledger ${e.ledger}`);
        const count = e.count
          ?? (["allowlist", "m_added", "m_removed"].includes(e.action) && data
            ? data[0] : null);
        let detail = `owner ${e.action}`;
        if (limits) detail += ` perTxCapStroops=${limits.perTxCap}`
          + ` windowLimitStroops=${limits.windowLimit}`
          + ` maxTxsPerWindow=${limits.maxTxsPerWindow}`
          + ` expiresLedger=${limits.expiresLedger}`
          + ` approvalThresholdStroops=${limits.approvalThreshold}`;
        if (count != null)
          detail += ` count=${u32Of(count, `${where} owner ${e.action} at ledger ${e.ledger}`, "count")}`;
        const merchant = addressOf(e.merchant,
          `${where} owner ${e.action} at ledger ${e.ledger}`, "owner merchant", { nullable: true });
        const newAgent = addressOf(e.newAgent,
          `${where} owner ${e.action} at ledger ${e.ledger}`, "owner newAgent", { nullable: true });
        if (e.action === "agent_rot") {
          const oldAgent = addressOf(e.oldAgent ?? (data ? data[0] : null),
            `${where} owner agent_rot at ledger ${e.ledger}`, "owner oldAgent", { nullable: true });
          if (oldAgent) detail += ` ${oldAgent} -> ${newAgent ?? ""}`.trimEnd();
        }
        if (e.action === "m_cap" && money === 0n) {
          detail += " (sub-budget cleared)";
        }
        rows.push({ ...base, ledger: e.ledger, at, kind: "owner",
          via: null, to: merchant ?? newAgent ?? null,
          ...amountFields(money ?? null),
          errorCode: null, reasonCode: null, reasonSource: null,
          // detail interpolates foreign action/agent strings:
          // termSafe at construction like lint/diff text sinks.
          detail: termSafe(detail),
          txHash, explorer: explorerTx(txHash) });
      } else if (e.kind === "revoked") {
        rows.push({ ...base, ledger: e.ledger, at, kind: "revoked",
          via: null, to: null, ...amountFields(null),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: "policy revoked by owner",
          txHash, explorer: explorerTx(txHash) });
      } else {
        badRecord(where, `unknown event kind ${shownValue(e.kind)} at ledger ${e.ledger}`);
      }
    }
    for (const [di, rawDenial] of (rawDenials ?? []).entries()) {
      if (!isRecord(rawDenial)) badRecord(where, `denials[${di}] is not an object`);
      const d = snapshotRecord(rawDenial, DENIAL_FIELDS);
      ledgerOf(d, `${where} denials[${di}]`);
      const txHash = txHashOf(d, `${where} denials[${di}]`);
      const at = atOf(d.at, `${where} denials[${di}]`);
      const denialAmt = stroops(d.amount, `${where} denial at ledger ${d.ledger}`,
        { nullable: true });
      const dWhere = `${where} denial at ledger ${d.ledger}`;
      const errorCode = d.errorCode == null ? null
        : u32Of(d.errorCode, dWhere, "denial errorCode");
      if (d.via != null && d.via !== "spend" && d.via !== "request_spend"
          && d.via !== "approve_spend" && d.via !== "reject_spend"
          && !OWNER_ADMIN_METHODS.has(d.via))
        badRecord(dWhere, `denial via ${shownValue(d.via)} is not a known refused method`);
      if (d.reasonSource != null
          && !["diagnostic", "replay"].includes(d.reasonSource))
        badRecord(dWhere, `denial reasonSource ${shownValue(d.reasonSource)} is not diagnostic/replay`);
      if (d.reason != null && (!isRecord(d.reason)
          || (d.reason.code != null && typeof d.reason.code !== "string")))
        badRecord(dWhere, "denial reason is not an object with a string code");
      const reasonCode = d.reason?.code == null ? null
        : echoArg(d.reason.code);
      const denialTo = [
        addressOf(d.to, dWhere, "denial to", { nullable: true }),
        addressOf(d.merchant, dWhere, "denial merchant", { nullable: true }),
        addressOf(d.newAgent, dWhere, "denial newAgent", { nullable: true }),
      ].find((x) => x != null) ?? null;
      const key = errorCode == null ? "unknown" : String(errorCode);
      const bucket = denialsByCode[key] ??=
        { count: 0, reasonCode };
      bucket.count += 1;
      // Refused owner admin tx: detail names the method, the
      // typed code (or its honest absence — pause/unpause/revoke/
      // remove_merchant have none) and the envelope fields
      // attempted (cap/count/limits tuple), mirroring owner rows.
      let adminDetail = null;
      if (OWNER_ADMIN_METHODS.has(d.via)) {
        adminDetail = `owner ${d.via} denied: `
          + (reasonCode ?? "no typed contract error");
        if (d.cap != null) adminDetail += ` capStroops=${stroops(d.cap, `${where} denial cap at ledger ${d.ledger}`)}`;
        if (d.merchantCount != null) {
          adminDetail += ` count=${u32Of(d.merchantCount, `${where} denial at ledger ${d.ledger}`, "merchantCount")}`;
        }
        if (d.limits) {
          const dl = limitsOf(d.limits, `${where} denial limits at ledger ${d.ledger}`);
          adminDetail += ` perTxCapStroops=${dl.perTxCap}`
            + ` windowLimitStroops=${dl.windowLimit}`
            + ` maxTxsPerWindow=${dl.maxTxsPerWindow}`
            + ` expiresLedger=${dl.expiresLedger}`
            + ` approvalThresholdStroops=${dl.approvalThreshold}`;
        }
      }
      if ((d.via === "approve_spend" || d.via === "reject_spend")
          && d.requestId != null)
        idOf(d.requestId, `${where} denial at ledger ${d.ledger}`, "requestId");
      rows.push({ ...base, ledger: d.ledger, at, kind: "denied",
        // via: "spend" | "request_spend" | "approve_spend" |
        // "reject_spend" | an owner admin method; null = indexed
        // before the distinction existed, never silently a plain
        // spend. A refused approve/reject carries only the request
        // id: to/amount export null, never invented. Admin rows
        // put the merchant/new agent in `to` like owner rows do;
        // amount is the attempted deposit/withdraw only.
        via: d.via ?? null,
        to: denialTo,
        ...amountFields(denialAmt),
        errorCode,
        reasonCode,
        reasonSource: d.reasonSource ?? null,
        detail: termSafe(adminDetail ?? (d.via === "request_spend"
          ? `approval request denied: ${reasonCode ?? "denied"}`
          : d.via === "approve_spend"
            ? `owner approval #${d.requestId ?? "?"} denied: ${reasonCode ?? "denied"}`
            : d.via === "reject_spend"
              ? `owner rejection #${d.requestId ?? "?"} denied: ${reasonCode ?? "denied"}`
            : (reasonCode ?? "denied"))),
        txHash, explorer: explorerTx(txHash) });
    }

    vaultSummaries.push({
      ...base, agent,
      stateError: errorTextOf(v.stateError, where, "stateError"),
      denialsCoverage: denialsCoverageOf(v.denialsCoverage, where),
      eventsError: errorTextOf(v.eventsError, where, "eventsError"),
      spentStroops: spent.toString(), spent: fromStroops(spent),
      depositedStroops: deposited.toString(), deposited: fromStroops(deposited),
      withdrawnStroops: withdrawn.toString(), withdrawn: fromStroops(withdrawn),
      spends, nativeX402Spends,
      denials: (rawDenials ?? []).length,
      spentByMerchant: Object.fromEntries(Object.entries(spentByMerchant)
        .map(([m, x]) => [m, { stroops: x.stroops.toString(),
          amount: fromStroops(x.stroops), spends: x.spends }])),
      denialsByCode, approvals, ownerActions,
    });

    const t = totalsByAsset[asset] ??= {
      spent: 0n, deposited: 0n, withdrawn: 0n,
      spends: 0, nativeX402Spends: 0, denials: 0, vaults: 0 };
    t.spent += spent; t.deposited += deposited; t.withdrawn += withdrawn;
    t.spends += spends;
    t.nativeX402Spends += nativeX402Spends;
    t.denials += (rawDenials ?? []).length; t.vaults += 1;
  }

  rows.sort((a, b) => a.ledger - b.ledger
    || String(a.txHash).localeCompare(String(b.txHash)));
  return guardJsonTree({
    indexedAt, coverage, rows, vaults: vaultSummaries,
    totalsByAsset: Object.fromEntries(Object.entries(totalsByAsset)
      .map(([asset, t]) => [asset, {
        spentStroops: t.spent.toString(), spent: fromStroops(t.spent),
        depositedStroops: t.deposited.toString(), deposited: fromStroops(t.deposited),
        withdrawnStroops: t.withdrawn.toString(), withdrawn: fromStroops(t.withdrawn),
        spends: t.spends, nativeX402Spends: t.nativeX402Spends,
        denials: t.denials, vaults: t.vaults }])),
  });
}

const CSV_COLUMNS = ["ledger", "at", "vault", "contractId", "asset", "kind",
  "via", "to", "amount", "amountStroops", "errorCode", "reasonCode",
  "reasonSource", "detail", "txHash", "explorer"];

/** RFC 4180 CSV: CRLF rows, fields quoted when they need it. */
export function reportToCsv(report) {
  try { return reportToCsvInner(report); }
  catch (e) {
    if (isNamedError(e, "audit report CSV:"))
      throw e;
    throw new Error("audit report CSV: unreadable report ("
      + sanitizeErrorText(e) + "); refusing to export it");
  }
}
function reportToCsvInner(report) {
  const rows = isRecord(report) ? report.rows : undefined;
  if (!Array.isArray(rows))
    throw new Error("audit report CSV: report.rows is not an array; "
      + "refusing to export a malformed report");
  const esc = (x, col) => {
    if (x == null) return "";
    if (typeof x !== "string" && typeof x !== "bigint"
        && !(typeof x === "number" && Number.isFinite(x)))
      throw new Error(`audit report CSV: cell ${col} is not a `
        + "string/number; refusing to render it as audit fact");
    // Terminal/format injection: CSV is cat-ed and opened in sheets,
    // so control chars (ANSI ESC, CR overwrite, newline row-forge,
    // bell/backspace) and bidi/zero-width format chars in foreign
    // names render as visible escapes, never raw. Honest printable
    // and unicode text passes byte-identical.
    // Direct-fed rows: a seed/credentialed-URL cell redacts through
    // echoArg before the CSV escapes (honest cells byte-identical).
    let s = (typeof x === "string"
      ? (col === "explorer"
          && /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-fA-F]{64}$/.test(x)
          ? x : echoArg(x))
      : termSafe(String(x)))
      .replace(
      /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    // Spreadsheet formula injection: a text cell starting (after
    // blanks some sheets trim — space and unicode spaces; control
    // leaders are already visible escapes above) with = + - @ | %
    // would execute on open. Prefix a quote to force text — but a
    // plain signed number (a negative amount) must stay numeric.
    if (typeof x === "string" && !/^-?\d+(\.\d+)?$/.test(s)
        && /^[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*[=+\-@|%]/.test(s))
      s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [CSV_COLUMNS.join(","),
    // Bounded snapshot (2026-12-26 probe): infinite/custom
    // iterators and Proxy huge-length rows hung bare
    // Array.from; budget past 100k for honest retention exports.
    ...snapshotArray(rows, "audit report CSV: rows",
      1_000_000).map((r, i) => {
      if (!isRecord(r))
        throw new Error(`audit report CSV: rows[${i}] is not an object; `
          + "refusing to export a malformed report");
      return CSV_COLUMNS.map((c) => esc(r[c], c)).join(",");
    }),
  ].join("\r\n") + "\r\n";
}

const USAGE = `usage: npm run report -- [--format json|csv] [--out <file>]
         [--registry <vaults.json>]

Owner audit export: spends, denials, approvals and owner actions
with exact stroops and per-asset totals, indexed live from chain
(~30-60 s; partial coverage is labelled, never exported as
complete). No --registry means the demo fleet
(demo/vaults.json); pass your own registry for your vaults, and
--out for CSV so npm's banner lines stay out of the file.
Env: TOLLGATE_RPC_URL points the index scan at your own Soroban
RPC provider and TOLLGATE_HORIZON_URL points the denial-history
scan at your own Horizon provider (https; http only loopback —
unset reads the public testnet endpoints; junk refuses startup
named, value never echoed).`;

export function parseReportArgs(argv) {
  // Deploy/lint convention: argv is an array of strings.
  // Unvalidated, an evil element's toString was called and its
  // marker echoed (a throwing one rethrew raw), a Symbol
  // description rode the refusal, and a startsWith()=>false
  // object in --out value position was accepted as the path
  // itself (2026-12-26 probe).
  // Snapshot elements once: an element flipping string -> object
  // after the typeof scan crashed unnamed on startsWith
  // (2026-12-26 probe). The snapshot is what parses.
  // Bounded snapshot, not [...argv] (2026-12-26 spread probe):
  // sparse huge argv densified hang, a custom iterator
  // substituted the index shape, length never converged.
  argv = snapshotArgv(argv, "parseReportArgs argument argv");
  const out = { format: "json", out: null, registry: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!["--format", "--out", "--registry"].includes(a)) {
      throw new Error(
        `unknown argument ${echoArg(a)} (expected --format/--out/--registry)\n${USAGE}`);
    }
    // A missing value must fail loudly: silently treating --out
    // with no value as stdout, or eating the next flag as a
    // filename, writes the audit export somewhere unexpected.
    const value = argv[++i];
    // Empty counts as missing too: --out "" used to fall through to
    // stdout, silently moving the audit export's destination.
    if (value == null || value === "" || value.startsWith("--")) {
      throw new Error(`${a} requires a value`);
    }
    if (a === "--format") {
      if (!["json", "csv"].includes(value)) {
        throw new Error(`--format must be json or csv, got ${echoArg(value)}`);
      }
      out.format = value;
    } else if (a === "--out") out.out = value;
    else out.registry = value;
  }
  // Direct-return guard (2026-12-27 probe): the audit report
  // tree was already guarded; the parsed-args object was not.
  return guardJsonTree(out);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  // Sole --help/-h before any registry read or chain indexing.
  argv = snapshotArgv(argv, "parseReportArgs argument argv");
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return null;
  }
  const args = parseReportArgs(argv);
  // Own RPC provider, resolved eagerly: junk refuses startup
  // named instead of indexing through the public endpoint the
  // operator thought they had replaced.
  const { rpcImpl } = rpcFromEnv(env);
  // Own Horizon provider for denial history, same discipline.
  const { horizonUrl } = horizonFromEnv(env);
  console.error(`horizon: ${horizonUrl ? "own endpoint (TOLLGATE_HORIZON_URL)" : "public testnet endpoint"}`);
  // Same validated registry load as the dashboard (2026-12-22
  // probe: bare parse died unnamed on malformed/non-array files,
  // an empty registry exported a zero-row audit report exit 0,
  // and missing fields surfaced as unnamed SDK errors inside
  // stateError). Refuses named before any indexing.
  const registry = loadRegistry(args.registry);
  const { indexFleet } = await import("./indexer.js");
  const report = buildAuditReport(await indexFleet(registry, { rpcImpl, horizonUrl: horizonUrl ?? undefined }));
  const text = args.format === "csv"
    ? reportToCsv(report) : JSON.stringify(report, null, 2) + "\n";
  if (args.out) {
    // Deliberately a raw write (2026-12-27 classification): --out is an
    // explicit one-shot operator-chosen destination, shell `>` caliber
    // (--out /dev/stdout must keep working), unlike the fixed in-repo
    // evidence paths that go through src/safe-write.js. The operator
    // naming the path is the trust decision.
    writeFileSync(args.out, text);
    console.error(`wrote ${report.rows.length} rows to ${echoArg(args.out)}`);
  } else process.stdout.write(text);
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(sanitizeErrorText(e)); process.exit(1); });
}
