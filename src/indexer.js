// Tollgate event indexer: real testnet data, no fixtures.
//
// Two on-chain sources, merged per vault:
//  1. Soroban RPC getEvents — successful `spend` / `revoked` events plus
//     owner audit events (paused/unpaused/limits/allowlist/m_added/
//     m_removed/m_cap/deposit/withdraw/agent_rot) and the approval-queue
//     trail (requested/approved/rejected), so the fleet view has a
//     full trail.
//  2. Horizon account transactions (include_failed) — denied spends never
//     emit events (the tx fails), so denials are recovered by decoding the
//     agent's failed invokeHostFunction transactions and their error code.
// Plus live reads (policy / window / balance / allowlist) via simulation,
// so the dashboard shows budget remaining as the contract itself sees it.
import * as StellarSdk from "@stellar/stellar-sdk";
import { sanitizeErrorText, checkStrKey, echoArg, isNamedError, snapshotObject, snapshotArray, guardJsonTree, shadowPollution } from "./lint.js";
import { DENY_REASONS, OWNER_ADMIN_METHODS, SOROBAN_RPC, HORIZON_URL, assertHorizonUrl, extractContractErrorCode, decodePendingQueue, decodeSimAmount, decodePolicyState, decodeWindowState, decodeMerchantWindowState, decodeAllowlist, isSimError, simResultNative } from "./vault.js";

export { extractContractErrorCode };

/** Public testnet Horizon (default denial-history base; the
 *  operator's own endpoint rides {horizonUrl} / TOLLGATE_HORIZON_URL,
 *  resolved in vault.js horizonFromEnv). */
export const HORIZON = HORIZON_URL;
// Default Soroban RPC: the public testnet endpoint. Every reader
// below takes {rpcImpl} so the operate tools can route through
// the operator's own provider (TOLLGATE_RPC_URL, resolved in
// vault.js rpcFromEnv); unset keeps this default exactly. The
// Horizon history scan in fetchDenials takes {horizonUrl} the
// same way (TOLLGATE_HORIZON_URL); unset keeps HORIZON exactly.
const rpc = new StellarSdk.rpc.Server(SOROBAN_RPC);

// Read-only Sets (2026-12-27 probe, same recipe as vault.js
// OWNER_ADMIN_METHODS): a caller add/delete retargeted every
// consumer's event classification (decodeEvent here,
// summarizeFleet, report.js imports OWNER_EVENTS), and both
// stringified through polluted Object.prototype.toJSON. Still
// real Sets for has/iteration; mutation throws.
class FrozenSet extends Set {
  constructor(values, name) {
    super();
    for (const v of values) super.add(v);
    Object.defineProperty(this, "readOnlyName",
      { value: name, enumerable: false });
  }
  add() { throw new TypeError(`${this.readOnlyName} is read-only`); }
  delete() { throw new TypeError(`${this.readOnlyName} is read-only`); }
  clear() { throw new TypeError(`${this.readOnlyName} is read-only`); }
}

/** Owner audit-event topics emitted by the vault (see lib.rs). */
export const OWNER_EVENTS = shadowPollution(new FrozenSet([
  "paused", "unpaused", "limits", "allowlist",
  "m_added", "m_removed", "m_cap", "deposit", "withdraw", "agent_rot",
], "OWNER_EVENTS"));

/** Human-in-the-loop approval events: topics (action, payee), data
 *  requested=(id, amount, expires_ledger, ledger),
 *  approved/rejected=(id, amount, ledger). */
export const APPROVAL_EVENTS = shadowPollution(
  new FrozenSet(["requested", "approved", "rejected"], "APPROVAL_EVENTS"));

/** Decode one RPC event into a spend/revoked/owner record, or null. */

// Strict numeric shapes for decoded events. scValToNative maps
// i128/u64 to bigint and u32 to number, so a type-confused event
// (malformed/compromised RPC XDR: string "0xe4e1c0", bool, vec,
// symbol in an amount slot) is distinguishable from the contract's
// real tuple — bare BigInt()/Number() silently reinterpreted those
// into a real spend amount/ledger/guard in the audit trail, and
// accepted negative or past-i128 amounts. Refuse named instead:
// fetchVaultEvents already turns a decode throw into salvaged
// partialEvents + incomplete coverage, never a silent drop. A u64
// in an i128 slot stays accepted (bigint, value-exact, in range).
const I128_MAX = (1n << 127n) - 1n;
const malformedEvent = (field) => {
  throw new Error(`malformed event: ${field} has the wrong shape`);
};
const amountField = (v, field) => (typeof v === "bigint"
  && v >= 0n && v <= I128_MAX ? v : malformedEvent(field));
const u32Field = (v, field) => (typeof v === "number"
  && Number.isSafeInteger(v) && v >= 0 && v <= 4294967295
  ? v : malformedEvent(field));
const idField = (v) => (typeof v === "bigint" && v >= 0n
  && v <= BigInt(Number.MAX_SAFE_INTEGER)
  ? Number(v) : malformedEvent("approval id"));
const tupleField = (v, min, field) => (Array.isArray(v) && v.length >= min
  ? v : malformedEvent(field));

// Same strict shapes for denial envelopes (decodeFailedSpend):
// once the tx is recognized as a refused call to this vault, a
// type-confused arg (hex string/bool/vec/symbol/u32 amount,
// rounded approval id, non-address payee, negative or past-i128
// amount) must refuse named — bare BigInt()/Number() reinterpreted
// it into a real denial, and where BigInt() threw the catch-all
// returned null so the refusal vanished while coverage still read
// complete. fetchDenials turns the throw into incomplete coverage.
const malformedDenial = (field) => {
  throw new Error(`malformed denial: ${field} has the wrong shape`);
};
const denialAmount = (v, field) => (typeof v === "bigint"
  && v >= 0n && v <= I128_MAX ? v : malformedDenial(field));
const denialU32 = (v, field) => (typeof v === "number"
  && Number.isSafeInteger(v) && v >= 0 && v <= 4294967295
  ? v : malformedDenial(field));
const denialId = (v) => (typeof v === "bigint" && v >= 0n
  && v <= BigInt(Number.MAX_SAFE_INTEGER)
  ? Number(v) : malformedDenial("request id"));
const denialAddress = (v, field) => (typeof v === "string"
  && (StellarSdk.StrKey.isValidEd25519PublicKey(v)
    || StellarSdk.StrKey.isValidContract(v))
  ? v : malformedDenial(field));

// Structured envelope fields get the same discipline: txHash, the
// ledger close time, the emitting contract and every address slot
// rode raw from the RPC/Horizon envelope into the audit JSON, the
// explorer URL, dashboard hrefs and notify webhook text — an ANSI
// txHash cleared the terminal row, a path-shaped one rewrote the
// explorer link, a string topic in the payee slot exported as the
// merchant of record, a junk `at`/string denial ledger exported
// as audit fact with coverage complete. Honest shapes are exact:
// 64-hex hash, RFC3339 close time, checksum-valid StrKeys.
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
const txHashField = (v, fail) => (typeof v === "string"
  && TX_HASH_RE.test(v) ? v : fail("txHash"));
const AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const atField = (v, fail, { nullable = false } = {}) => {
  if (v == null && nullable) return null;
  const m = typeof v === "string" ? AT_RE.exec(v) : null;
  if (!m) return fail("at");
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const off = m[8] === "Z" ? [0, 0] : m[8].slice(1).split(":").map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1]
    && h <= 23 && mi <= 59 && sec <= 60 && off[0] <= 23 && off[1] <= 59
    ? v : fail("at");
};
const addressField = (v, field) => (typeof v === "string"
  && (StellarSdk.StrKey.isValidEd25519PublicKey(v)
    || StellarSdk.StrKey.isValidContract(v))
  ? v : malformedEvent(field));
const contractIdOf = (ev) => {
  // Read once: the type/validity checks and the return used to
  // read separately, so a flip contractId exported a seed as
  // the emitting contract (2026-12-26 probe).
  let contractId;
  try { contractId = ev.contractId; } catch { contractId = undefined; }
  if (typeof contractId === "string")
    return StellarSdk.StrKey.isValidContract(contractId)
      ? contractId : malformedEvent("contractId");
  // SDK object form: ContractId wrapper carrying the 32 raw
  // bytes. Bounded capture, not Buffer.from(_id) (2026-12-26
  // probe): a sparse huge _id array densified hang before the
  // length check, and flip elements re-read unchecked.
  let id;
  try { id = contractId?._id; } catch { id = undefined; }
  let bytes = null;
  if (id instanceof Uint8Array && id.length === 32)
    bytes = Buffer.from(id);
  else if (Array.isArray(id) && id.length === 32) {
    const captured = [];
    for (let i = 0; i < 32; i++) {
      const b = id[i];
      if (!Number.isSafeInteger(b) || b < 0 || b > 255) break;
      captured.push(b);
    }
    if (captured.length === 32) bytes = Buffer.from(captured);
  }
  return bytes
    ? StellarSdk.StrKey.encodeContract(bytes)
    : malformedEvent("contractId");
};

export function decodeEvent(ev) {
  // Element/topic shapes first: a null/string element used to crash
  // unnamed on ev.ledger (or vanish as an unknown event), a string
  // topic crashed on .map, and junk topic XDR threw the SDK's bare
  // "invalid base64 input" — none named the malformed field.
  if (!ev || typeof ev !== "object" || Array.isArray(ev))
    malformedEvent("event");
  let topic;
  try { topic = ev.topic; } catch { topic = undefined; }
  if (!Array.isArray(topic)) malformedEvent("topic");
  const native = (v, field) => {
    try {
      return StellarSdk.scValToNative(
        typeof v === "string" ? StellarSdk.xdr.ScVal.fromXDR(v, "base64") : v);
    } catch { return malformedEvent(field); }
  };
  // Bounded snapshot (2026-12-26 probe): a Proxy topic
  // reporting huge length with valid elements converted
  // forever; a custom iterator substituted the checked shape.
  // Honest topics are <=4; 1000 is margin, not a shape claim.
  let topicSnap;
  try { topicSnap = snapshotArray(topic, "event topic", 1000); }
  catch { malformedEvent("topic"); }
  const topics = topicSnap.map((v) => native(v, "topic"));
  const known = topics[0] === "spend" || topics[0] === "revoked"
    || (topics[0] === "transfer" && topics.length >= 3)
    || APPROVAL_EVENTS.has(topics[0]) || OWNER_EVENTS.has(topics[0]);
  if (!known) return null;
  const txHash = txHashField(ev.txHash, malformedEvent);
  const at = atField(ev.ledgerClosedAt, malformedEvent, { nullable: true });
  if (topics[0] === "spend") {
    const [amount, windowSpent, ledger] =
      tupleField(native(ev.value, "value"), 3, "spend data");
    return guardJsonTree({
      kind: "spend", contractId: contractIdOf(ev),
      to: addressField(topics[1], "spend to"),
      amount: amountField(amount, "spend amount"),
      windowSpent: amountField(windowSpent, "spend windowSpent"),
      ledger: u32Field(ledger ?? ev.ledger, "spend ledger"),
      txHash, at,
    });
  }
  if (topics[0] === "transfer" && topics.length >= 3) {
    // SEP-41 transfer (topics: transfer, from, to; data: amount).
    // Native x402 spends emit no vault `spend` event — facilitators
    // reject non-transfer events — so the transfer out of the vault
    // is the spend record. fetchVaultEvents keeps only transfers
    // whose `from` is a tracked vault and dedupes against the
    // richer `spend` event direct spends emit in the same tx.
    return guardJsonTree({
      kind: "spend", via: "transfer",
      contractId: addressField(topics[1], "transfer from"),
      to: addressField(topics[2], "transfer to"), amount: amountField(native(ev.value, "value"), "transfer amount"),
      windowSpent: null, ledger: u32Field(ev.ledger, "transfer ledger"),
      txHash, at,
    });
  }
  if (topics[0] === "revoked") {
    return guardJsonTree({ kind: "revoked", contractId: contractIdOf(ev), ledger: u32Field(ev.ledger, "revoked ledger"), txHash, at });
  }
  if (APPROVAL_EVENTS.has(topics[0])) {
    const data = tupleField(native(ev.value, "value"),
      topics[0] === "requested" ? 4 : 3, "approval data");
    return guardJsonTree({
      kind: "approval", action: topics[0], contractId: contractIdOf(ev),
      to: addressField(topics[1], "approval to"),
      id: idField(data[0]), amount: amountField(data[1], "approval amount"),
      expiresLedger: topics[0] === "requested"
        ? u32Field(data[2], "approval expiresLedger") : null,
      ledger: u32Field(data[data.length - 1] ?? ev.ledger, "approval ledger"),
      txHash, at,
    });
  }
  if (OWNER_EVENTS.has(topics[0])) {
    // Data is (key values..., ledger), or a bare ledger for pause/unpause.
    const raw = native(ev.value, "value");
    const bare = topics[0] === "paused" || topics[0] === "unpaused";
    const data = bare ? raw
      : tupleField(raw, topics[0] === "limits" ? 6 : 2, "owner data");
    const ledger = Array.isArray(data) ? data[data.length - 1] : data;
    return guardJsonTree({
      kind: "owner", action: topics[0], contractId: contractIdOf(ev),
      // topics[1] is a merchant for m_added/m_removed/m_cap, the new
      // agent for agent_rot (whose data is [old_agent, ledger]).
      // m_cap data is [cap, ledger]; cap 0 = sub-budget cleared.
      merchant: ["m_added", "m_removed", "m_cap"].includes(topics[0])
        ? addressField(topics[1], "owner merchant") : null,
      cap: topics[0] === "m_cap" ? amountField(data[0], "m_cap cap") : null,
      // Money/policy values, structured (data stays for compat):
      // deposit/withdraw data is [amount, ledger]; allowlist and
      // m_added/m_removed data is [count, ledger]; limits data is
      // [per_tx_cap, window_limit, max_txs, expires, threshold, ledger].
      // Dropping these left the audit export naming a deposit or a
      // limits change without saying how much / to what.
      amount: topics[0] === "deposit" || topics[0] === "withdraw"
        ? amountField(data[0], `${topics[0]} amount`) : null,
      count: ["allowlist", "m_added", "m_removed"].includes(topics[0])
        ? u32Field(data[0], `${topics[0]} count`) : null,
      limits: topics[0] === "limits" ? {
        perTxCap: amountField(data[0], "limits perTxCap"),
        windowLimit: amountField(data[1], "limits windowLimit"),
        maxTxsPerWindow: u32Field(data[2], "limits maxTxsPerWindow"),
        expiresLedger: u32Field(data[3], "limits expiresLedger"),
        approvalThreshold: amountField(data[4], "limits approvalThreshold"),
      } : null,
      newAgent: topics[0] === "agent_rot"
        ? addressField(topics[1], "agent_rot newAgent") : null,
      oldAgent: topics[0] === "agent_rot"
        ? addressField(data[0], "agent_rot oldAgent") : null,
      data,
      ledger: u32Field(ledger ?? ev.ledger, "owner ledger"), txHash, at,
    });
  }
  return null;
}

/** Soroban RPC rejects a getEvents filter with >5 contract ids
 * ("maximum 5 contract IDs per filter") — a 5-vault fleet plus its
 * token contracts is already 7 — so chunk vault ids into filters of
 * at most 5. Token contracts get one filter per vault narrowed by
 * topic to `transfer(from = vault, *)`: an unfiltered scan of a busy
 * token (the native SAC) over the lookback window exceeds the RPC
 * processing limit, and only transfers out of a vault are spends. */
export function buildEventFilters(contractIds, tokenContractIds = [], maxPerFilter = 5) {
  // Arrays only, bounded (2026-12-26 probe): bare Array.from
  // split a contract-id string into per-character filters,
  // ran a generator/Set iterator unbounded, and densified a
  // sparse huge id list. Honest fleets are dozens of vaults.
  const ids = (v, field) => {
    if (!Array.isArray(v))
      throw new Error(
        `buildEventFilters: ${field} must be an array of contract ids`);
    return snapshotArray(v, `buildEventFilters: ${field}`, 1000);
  };
  const vaultIds = [...new Set(ids(contractIds, "contractIds"))];
  tokenContractIds = ids(tokenContractIds, "tokenContractIds");
  const filters = [];
  for (let i = 0; i < vaultIds.length; i += maxPerFilter) {
    filters.push({ type: "contract", contractIds: vaultIds.slice(i, i + maxPerFilter) });
  }
  const transfer = StellarSdk.nativeToScVal("transfer", { type: "symbol" }).toXDR("base64");
  // One filter per token, one topic pattern per vault: RPC caps a
  // request at 5 filters, and per-vault filters would need 11.
  for (const token of [...new Set(tokenContractIds)]) {
    filters.push({
      type: "contract", contractIds: [token],
      topics: vaultIds.map((vault) => [transfer,
        StellarSdk.Address.fromString(vault).toScVal().toXDR("base64"), "*"]),
    });
  }
  return guardJsonTree(filters);
}

/**
 * All spend/revoked/owner events for the vaults within RPC retention.
 * Pass the vaults' token contract ids to also recover native x402
 * spends from SEP-41 transfer events (the auth path emits no vault
 * event); transfers already covered by a same-tx `spend` event, and
 * owner withdrawals, are deduped out.
 */
/** Split [start, end] into inclusive ranges of at most `size` ledgers. */
export function segmentRanges(start, end, size = 5_000) {
  const ranges = [];
  for (let s = start; s <= end; s += size) {
    ranges.push([s, Math.min(end, s + size - 1)]);
  }
  return guardJsonTree(ranges);
}

/** Ledger encoded in a getEvents cursor (a TOID: ledger in the high
 * 32 bits), or null. Cursor pages ignore endLedger — measured: a
 * page after a 5k segment scanned the next 10k ledgers and then hit
 * the processing limit — so paging must stop at the segment end.
 * Strict shape only: bare Number() parsing read "1e30-0" as a ledger
 * past the segment end (silently truncating the scan as complete),
 * "0x…"/"+…"/float forms as ledger 0, and a 20-digit TOID past
 * int64 as a rounded ledger. Honest cursors are decimal TOID-op. */
const CURSOR_RE = /^(\d{1,19})-(\d{1,10})$/;
function parseCursor(cursor) {
  const m = typeof cursor === "string" ? CURSOR_RE.exec(cursor) : null;
  if (!m) return null;
  const toid = BigInt(m[1]);
  return toid <= 9223372036854775807n && BigInt(m[2]) <= 4294967295n
    ? { toid, ledger: Number(toid >> 32n) } : null;
}
export function cursorLedger(cursor) {
  return parseCursor(cursor)?.ledger ?? null;
}

export async function fetchVaultEvents(contractIds, opts = {}) {
  let lookbackLedgers = 120_000, tokenContractIds = [], rpcImpl = rpc;
  try {
    ({ lookbackLedgers = 120_000, tokenContractIds = [],
       rpcImpl = rpc } = opts ?? {});
  } catch (e) {
    throw new Error(
      `fetchVaultEvents: options could not be read (${sanitizeErrorText(e)})`);
  }
  // Bounded id snapshots before any RPC (2026-12-26 probe):
  // sparse/custom-iterator id lists hung bare Array.from.
  const ids = (v, field) => {
    if (!Array.isArray(v))
      throw new Error(
        `fetchVaultEvents: ${field} must be an array of contract ids`);
    return snapshotArray(v, `fetchVaultEvents: ${field}`, 1000);
  };
  contractIds = ids(contractIds, "contractIds");
  tokenContractIds = ids(tokenContractIds, "tokenContractIds");
  if (!Number.isSafeInteger(lookbackLedgers)
      || lookbackLedgers < 0 || lookbackLedgers > 4294967295)
    throw new Error("lookbackLedgers must be a u32 ledger count");
  const latest = await rpcImpl.getLatestLedger();
  // A junk sequence used to scan nothing and resolve as complete
  // coverage (NaN ranges), coerce a string sequence, pass float /
  // past-u32 ledgers to the RPC, and loop forever at Infinity.
  // Read once: validation, the start ledger and the segment end
  // used to read separately, so a flip sequence validated 100
  // and scanned a future range (2026-12-26 probe).
  let sequence;
  try { sequence = latest?.sequence; } catch { sequence = undefined; }
  if (!latest || typeof latest !== "object"
      || !Number.isSafeInteger(sequence)
      || sequence < 1 || sequence > 4294967295)
    throw new Error(
      "malformed getLatestLedger response: sequence has the wrong shape");
  const startLedger = Math.max(1, sequence - lookbackLedgers);
  const vaultSet = new Set(contractIds);
  const filters = buildEventFilters(contractIds, tokenContractIds);
  const events = [];
  // RPC caps a request at 5 filters, and scanning a busy token
  // contract over a wide ledger range exceeds its processing limit
  // (measured 2026-12-18: dense 10k-ledger segments fail, 5k
  // passes), so scan filter groups x 5k-ledger segments and split
  // a segment in half whenever the RPC rejects it that way.
  async function scanSegment(group, segStart, segEnd) {
    const found = [];
    try {
      let cursor, prevToid;
      // RPC scans a bounded ledger range per page: an empty page is
      // not the end, only a cursor that stops advancing is. The page
      // envelope is shape-checked before any of it is trusted: junk
      // events/cursor/ledger values refuse named (value never echoed)
      // into the salvaged-partial path below, never a silent complete
      // scan, a verbatim junk cursor re-sent, or 500 duplicate pages.
      for (let page = 0; page < 500; page++) {
        const res = await rpcImpl.getEvents({
          filters: group,
          limit: 1000,
          ...(cursor ? { cursor } : { startLedger: segStart, endLedger: segEnd }),
        });
        let resEvents, resCursor;
        try { resEvents = res?.events; resCursor = res?.cursor; }
        catch { resEvents = resCursor = undefined; }
        if (!res || typeof res !== "object" || !Array.isArray(resEvents))
          throw new Error(
            "malformed getEvents response: events has the wrong shape");
        // Bounded page snapshot (2026-12-26 probe): a sparse
        // huge page densified hang before any shape check; the
        // requested page limit is 1000, budget is margin.
        let pageEvents;
        try {
          pageEvents = snapshotArray(resEvents, "getEvents events");
        } catch {
          throw new Error(
            "malformed getEvents response: events has the wrong shape");
        }
        for (const rawEv of pageEvents) {
          // Snapshot the envelope once: the segment ledger check
          // and decodeEvent used to read ev.* separately.
          let ev;
          try {
            ev = rawEv && typeof rawEv === "object"
              && !Array.isArray(rawEv)
              ? snapshotObject(rawEv, "event") : rawEv;
          } catch { malformedEvent("event"); }
          if (!ev || typeof ev !== "object" || Array.isArray(ev))
            malformedEvent("event");
          // Envelope ledger gates the segment: junk/missing used to
          // bypass the range filter (NaN comparisons) and duplicate
          // across segments; valid out-of-segment ledgers are the
          // honest cursor-overshoot shape and stay skipped.
          if (!Number.isSafeInteger(ev.ledger)
              || ev.ledger < 0 || ev.ledger > 4294967295)
            malformedEvent("ledger");
          if (ev.ledger < segStart || ev.ledger > segEnd) continue;
          const decoded = decodeEvent(ev);
          if (!decoded) continue;
          // The decoded (data) ledger is the audit fact and the
          // notify cursor input: outside this segment it is a
          // malformed page, not an event (u32max poisoned the
          // cursor past every future event).
          if (decoded.ledger < segStart || decoded.ledger > segEnd)
            malformedEvent("ledger");
          if (decoded.via === "transfer" && !vaultSet.has(decoded.contractId)) continue;
          found.push(decoded);
        }
        if (resCursor == null) break;
        const parsed = parseCursor(resCursor);
        if (!parsed)
          throw new Error(
            "malformed getEvents response: cursor has the wrong shape");
        if (prevToid !== undefined && parsed.toid < prevToid)
          throw new Error(
            "malformed getEvents response: cursor does not advance");
        if (parsed.toid === prevToid || parsed.ledger >= segEnd) break;
        prevToid = parsed.toid;
        cursor = resCursor;
        if (page === 499)
          throw new Error(
            "malformed getEvents response: page limit exceeded");
      }
    } catch (e) {
      if (!/processing limit/.test(sanitizeErrorText(e))
          || segEnd - segStart < 1250) {
        // Salvage the pages already fetched: they are real events,
        // and discarding them would understate spend history even
        // further. (The split path below discards `found` instead:
        // the halves rescan the same range, so keeping it would
        // double-count.)
        events.push(...found);
        throw e;
      }
      const mid = segStart + Math.floor((segEnd - segStart) / 2);
      await scanSegment(group, segStart, mid);
      await scanSegment(group, mid + 1, segEnd);
      return;
    }
    events.push(...found);
  }
  const jobs = [];
  for (let g = 0; g < filters.length; g += 5) {
    for (const [segStart, segEnd] of segmentRanges(startLedger, sequence)) {
      jobs.push([filters.slice(g, g + 5), segStart, segEnd]);
    }
  }
  // A failed segment must not discard every other segment's events
  // (one RPC 503 in 24 segments used to reject the whole fleet
  // index). Workers record failures and keep scanning; the throw
  // at the end carries the salvaged events as `partialEvents` so
  // read-only consumers (indexFleet) can label them incomplete,
  // while the notifier still sees a throw and marks nothing seen.
  const failures = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, async () => {
    while (next < jobs.length) {
      try { await scanSegment(...jobs[next++]); }
      catch (e) { failures.push(e); }
    }
  }));
  const covered = new Set(events
    .filter((e) => e.via !== "transfer"
      && (e.kind === "spend" || (e.kind === "owner" && e.action === "withdraw")))
    .map((e) => `${e.txHash}:${e.contractId}`));
  const deduped = guardJsonTree(events
    .filter((e) => e.via !== "transfer" || !covered.has(`${e.txHash}:${e.contractId}`))
    .sort((a, b) => a.ledger - b.ledger));
  if (failures.length) {
    const err = new Error(
      `getEvents failed for ${failures.length} of ${jobs.length} segments: `
      + `${sanitizeErrorText(failures[0])}`);
    err.partialEvents = deduped;
    err.failedSegments = failures.length;
    err.totalSegments = jobs.length;
    throw err;
  }
  return deduped;
}

/** Extract {to, amount, errorCode, via} from a failed spend,
 *  request_spend, approve_spend, reject_spend or owner admin tx,
 *  or null. request_spend denies on the spot with the same typed
 *  codes (per-tx cap, queue full #18, self-dealing) and never
 *  enters the queue; approve_spend re-runs validate() at approval
 *  time and can refuse the owner's own approval (window full,
 *  balance drained, request expired #17, revoked); reject_spend
 *  refuses only PENDING_NOT_FOUND (#16, id already gone from the
 *  queue) — decoding only "spend" made all three invisible in the
 *  owner's history. Approve/reject envelopes carry only the
 *  request id, so to/amount stay null, never invented. All four
 *  spend entry points are covered; there is no fifth.
 *
 *  Owner admin methods (OWNER_ADMIN_METHODS) refuse too: typed
 *  codes for deposit/withdraw/set_allowlist/add_merchant/
 *  update_limits/rotate_agent/set_merchant_cap, and no typed
 *  error at all for pause/unpause/revoke/remove_merchant — a
 *  failed pause is the kill switch not taking, and it left no
 *  trace either. Admin fields come from the envelope only
 *  (attempted deposit/withdraw amount, merchant, cap, allowlist
 *  count, attempted limits tuple, new agent); to stays null —
 *  none of these is a payment to a payee. */
export function decodeFailedSpend(input, contractId) {
  let envelopeXdr, resultXdr;
  try { ({ envelopeXdr, resultXdr } = input ?? {}); }
  catch { return null; /* unreadable envelope: not attributable */ }
  let tx;
  try {
    tx = StellarSdk.TransactionBuilder.fromXDR(envelopeXdr, StellarSdk.Networks.TESTNET);
  } catch { return null; /* unparseable envelope: not attributable */ }
  for (const op of tx.operations ?? []) {
    const invoke = op.func?.invokeContract;
    if (op.type !== "invokeHostFunction" || !invoke) continue;
    let cid, via;
    try {
      cid = StellarSdk.StrKey.encodeContract(
        Buffer.from(invoke.contractAddress.contractId.value));
      via = Buffer.from(invoke.functionName.bytes).toString();
    } catch { continue; /* not a recognizable contract invoke */ }
    if (cid !== contractId) continue;
    const isAdmin = OWNER_ADMIN_METHODS.has(via);
    if (!isAdmin && via !== "spend" && via !== "request_spend"
      && via !== "approve_spend" && via !== "reject_spend") continue;
    // Recognized refusal of this vault from here on: malformed args
    // throw named (malformedDenial), never a silent null.
    // String only, never coerced: an object resultXdr's toString
    // ran user code (and could throw its seed) here.
    const m = typeof resultXdr === "string"
      ? resultXdr.match(/Error\(Contract, #(\d+)\)/) : null;
    // Contract error codes are u32; a past-u32 digit string in a
    // foreign result is not a code the contract can emit and must
    // not export as one (1e+23 in the audit denialsByCode).
    const errorCode = m ? denialU32(Number(m[1]), "error code") : null;
    let args;
    try {
      args = invoke.args.map((a) => StellarSdk.scValToNative(a));
    } catch { malformedDenial("args"); }
    if (via === "approve_spend" || via === "reject_spend") {
      return guardJsonTree({
        kind: "denied", via, contractId, to: null, amount: null,
        requestId: denialId(args[0]), errorCode,
      });
    }
    if (isAdmin) {
      const base = { kind: "denied", via, contractId, to: null,
        amount: null, errorCode };
      if (via === "deposit" || via === "withdraw") {
        return guardJsonTree({ ...base, amount: denialAmount(args[0], "amount") });
      }
      if (via === "add_merchant" || via === "remove_merchant") {
        return guardJsonTree({ ...base, merchant: denialAddress(args[0], "merchant") });
      }
      if (via === "set_merchant_cap") {
        return guardJsonTree({ ...base, merchant: denialAddress(args[0], "merchant"),
          cap: denialAmount(args[1], "cap") });
      }
      if (via === "set_allowlist") {
        if (!Array.isArray(args[0])) malformedDenial("allowlist");
        for (const entry of args[0]) denialAddress(entry, "allowlist");
        return guardJsonTree({ ...base, merchantCount: args[0].length });
      }
      if (via === "update_limits") {
        return guardJsonTree({ ...base, limits: {
          perTxCap: denialAmount(args[0], "perTxCap"),
          windowLimit: denialAmount(args[1], "windowLimit"),
          maxTxsPerWindow: denialU32(args[2], "maxTxsPerWindow"),
          expiresLedger: denialU32(args[3], "expiresLedger"),
          approvalThreshold: denialAmount(args[4], "approvalThreshold"),
        } });
      }
      if (via === "rotate_agent") {
        return guardJsonTree({ ...base, newAgent: denialAddress(args[0], "new agent") });
      }
      return guardJsonTree(base); // pause / unpause / revoke: no args to show
    }
    return guardJsonTree({
      kind: "denied", via, contractId,
      to: denialAddress(args[0], "to"),
      amount: denialAmount(args[1], "amount"),
      errorCode,
    });
  }
  return null;
}

/** Denied spends for one vault: failed Horizon txs to it, following
 *  Horizon pagination (next links, capped). Covers spend and
 *  request_spend refusals from the agent's history and refused
 *  approve_spend/reject_spend plus owner admin txs (pause, caps,
 *  limits, …) from the owner's history (denial.via) — those tx
 *  sources are the owner, so scanning only the agent missed every
 *  refused approval, rejection and admin change. The denial code is decoded
 *  exactly from the tx's diagnostic events via RPC (reasonSource
 *  "diagnostic"); only when RPC retention has dropped the tx does
 *  it fall back to replaying the same entry point in simulation
 *  (check_spend for spend, request_spend itself for a refused
 *  approval request — check_spend would mislabel it
 *  APPROVAL_REQUIRED, a code request_spend never returns) — state
 *  may have moved since, so that code is labelled "replay". A
 *  refused approve_spend/reject_spend or owner admin tx
 *  (pause/set_merchant_cap/update_limits/…) is never replayed:
 *  all need owner auth and their inputs (queued to/amount,
 *  whether the id was ever queued, the attempted policy) are not
 *  a spend pair, so diagnostic-or-unknown is the honest label —
 *  a codeless pause failure stays reason-null.
 *
 *  Returns {denials, coverage}: coverage.complete is true only when
 *  pagination ran to the end of BOTH histories; without an owner
 *  account coverage.ownerScanned=false and complete=false — the
 *  approval refusals were never looked for. A Horizon error
 *  mid-scan or the page cap (maxPages x 200 txs per account)
 *  leaves complete=false with the error / truncated flag set —
 *  "0 denials found" during a Horizon outage must never read as
 *  "never denied" on the dashboard or in the audit export. */
export async function fetchDenials(who, checkSpend, opts = {}) {
  let agent, owner, contractId, fetchImpl = fetch, getTransaction,
    maxPages = 5, replayRpc, rpcImpl = rpc, horizonUrl;
  try {
    ({ agent, owner, contractId } = who ?? {});
    ({ fetchImpl = fetch, getTransaction, maxPages = 5, replayRpc,
       rpcImpl = rpc, horizonUrl } = opts ?? {});
  } catch (e) {
    throw new Error(
      `fetchDenials: arguments could not be read (${sanitizeErrorText(e)})`);
  }
  // Own Horizon provider, validated before any fetch: junk fails
  // named here instead of silently scanning the public endpoint.
  const horizonBase = horizonUrl == null
    ? HORIZON : assertHorizonUrl(horizonUrl);
  // Entry shapes, before any fetch, value never echoed (a pasted
  // S… seed must not ride into a URL, a log line or an error):
  // agent/owner interpolate into the history URL, so anything but
  // a checksum-valid G… account id is path/query injection or a
  // silently empty scan; a junk contractId matches no denial and
  // reads complete; maxPages=Infinity with a self-looping next
  // link never terminated.
  const isAccount = (v) => typeof v === "string"
    && StellarSdk.StrKey.isValidEd25519PublicKey(v);
  if (!isAccount(agent)) {
    throw new Error("fetchDenials: agent must be a checksum-valid "
      + "G… account id (value not echoed)");
  }
  if (typeof contractId !== "string"
      || !StellarSdk.StrKey.isValidContract(contractId)) {
    throw new Error("fetchDenials: contractId must be a "
      + "checksum-valid C… contract id (value not echoed)");
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1
      || maxPages > 1000) {
    throw new Error("fetchDenials: maxPages must be an integer "
      + "between 1 and 1000");
  }
  if (typeof fetchImpl !== "function"
      || (getTransaction != null && typeof getTransaction !== "function")
      || (checkSpend != null && typeof checkSpend !== "function")) {
    throw new Error("fetchDenials: fetchImpl/getTransaction/"
      + "checkSpend must be functions when passed");
  }
  // A junk owner is not fatal to the agent scan: salvage it and
  // label coverage incomplete instead of fetching a junk URL or
  // discarding the agent's denials.
  const ownerUsable = isAccount(owner);
  // Transport errors keep their message (socket hang up) but not
  // raw: the shared sanitizeErrorText recipe (lint.js).
  const sanitize = sanitizeErrorText;
  const isObj = (v) => v !== null && typeof v === "object"
    && !Array.isArray(v);
  // One Horizon record's shape: successful is a real boolean (a
  // "false" string hid a denial behind complete coverage), the
  // structured fields are exact when present, a failed tx carries
  // its envelope XDR string. Returns the bad field or null.
  const badRecordField = (r) => {
    if (!isObj(r)) return "record";
    if (typeof r.successful !== "boolean") return "successful";
    if (r.hash !== undefined
        && !(typeof r.hash === "string" && TX_HASH_RE.test(r.hash))) {
      return "hash";
    }
    if (r.ledger !== undefined && !(Number.isSafeInteger(r.ledger)
        && r.ledger >= 0 && r.ledger <= 4294967295)) return "ledger";
    if (r.paging_token !== undefined
        && !(typeof r.paging_token === "string"
          && /^[0-9]{1,19}$/.test(r.paging_token)
          && BigInt(r.paging_token) <= 9223372036854775807n)) {
      return "paging_token";
    }
    if (r.created_at !== undefined) {
      let ok = true;
      atField(r.created_at, () => { ok = false; });
      if (!ok) return "created_at";
    }
    if (r.envelope_xdr !== undefined
        && typeof r.envelope_xdr !== "string") return "envelope_xdr";
    if (!r.successful && !(typeof r.envelope_xdr === "string"
        && r.envelope_xdr.length > 0)) return "envelope_xdr";
    if (r.result_xdr !== undefined && r.result_xdr !== null
        && typeof r.result_xdr !== "string") return "result_xdr";
    return null;
  };
  // The next link is never fetched verbatim: a compromised or
  // misconfigured Horizon could point it cross-origin (SSRF to a
  // metadata IP), at another account, or drop include_failed.
  // Only its cursor is taken — a strict decimal TOID — and the
  // next URL is rebuilt on our own base with our own parameters.
  const nextCursor = (href) => {
    if (typeof href !== "string" || href.length > 2048
        || /[\u0000-\u0020\u007f-\u009f]/.test(href)) return null;
    let url;
    try { url = new URL(href, `${horizonBase}/`); } catch { return null; }
    const cursors = url.searchParams.getAll("cursor");
    if (cursors.length !== 1 || !/^[0-9]{1,19}$/.test(cursors[0])) {
      return null;
    }
    const cursor = BigInt(cursors[0]);
    return cursor > 0n && cursor <= 9223372036854775807n
      ? cursors[0] : null;
  };
  const scanAccount = async (account) => {
    const found = { records: [], complete: false, pagesFetched: 0,
      truncated: false, error: null, malformedRecords: 0 };
    const errors = [];
    let stopped = false;
    const pageUrl = (cursor) => `${horizonBase}/accounts/${account}`
      + "/transactions?include_failed=true&order=desc&limit=200"
      + (cursor ? `&cursor=${cursor}` : "");
    let url = pageUrl(null);
    let prevCursor = null;
    for (let page = 0; page < maxPages && url; page++) {
      let res;
      try {
        res = await fetchImpl(url);
      } catch (e) {
        errors.push(`Horizon fetch failed on page ${page + 1}: `
          + sanitize(e));
        stopped = true;
        break;
      }
      let resOk, resStatus, resJson;
      try { resOk = res?.ok; resStatus = res?.status; resJson = res?.json; }
      catch { resOk = resStatus = resJson = undefined; }
      if ((!isObj(res) && typeof res !== "function")
          || typeof resOk !== "boolean"
          || (resStatus !== undefined
            && !(Number.isSafeInteger(resStatus)
              && resStatus >= 100 && resStatus <= 599))) {
        errors.push(`malformed Horizon response on page ${page + 1}: `
          + "ok/status have the wrong shape");
        stopped = true;
        break;
      }
      if (!resOk) {
        errors.push(resStatus === undefined
          ? `malformed Horizon response on page ${page + 1}: `
            + "failure without an HTTP status"
          : `Horizon HTTP ${resStatus} on page ${page + 1}`);
        stopped = true;
        break;
      }
      let body;
      try {
        if (typeof resJson !== "function") throw new Error("no json");
        body = await resJson.call(res);
      } catch {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "body is not JSON");
        stopped = true;
        break;
      }
      let embedded, batch, links;
      try {
        embedded = body?._embedded;
        batch = embedded?.records;
        links = body?._links;
      } catch { embedded = batch = links = undefined; }
      if (!isObj(body) || !isObj(embedded) || !Array.isArray(batch)) {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "_embedded.records have the wrong shape");
        stopped = true;
        break;
      }
      // Bounded page snapshot (2026-12-26 probe): the >200
      // check ran after bare Array.from densified a sparse
      // huge page. An over-budget page is malformed-page
      // incomplete coverage, like the shape refusal above;
      // pages already fetched stay salvaged.
      try {
        batch = snapshotArray(batch, "Horizon records");
      } catch {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "_embedded.records have the wrong shape");
        stopped = true;
        break;
      }
      found.pagesFetched += 1;
      if (batch.length > 200) {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "records exceed the requested limit of 200");
        stopped = true;
      }
      for (const rawRecord of batch.slice(0, 200)) {
        // Snapshot once: shape validation and the denial decode
        // used to read record fields separately, so a
        // successful:false -> true flip hid a denial behind
        // complete coverage (2026-12-26 probe).
        let r = rawRecord, bad = null;
        try {
          if (isObj(rawRecord)) r = snapshotObject(rawRecord, "record");
        } catch { bad = "record"; }
        bad ??= badRecordField(r);
        if (bad) {
          found.malformedRecords += 1;
          if (found.malformedRecords === 1) {
            errors.push("malformed Horizon record: "
              + `${bad} has the wrong shape`);
          }
        } else {
          found.records.push(r);
        }
      }
      if (stopped) break;
      // Records above are salvaged even when the link envelope
      // is junk; pagination just cannot continue past it.
      let nextLink;
      try { nextLink = links?.next; } catch { nextLink = undefined; }
      if (!isObj(links)
          || (nextLink !== undefined && !isObj(nextLink))) {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "_links have the wrong shape");
        stopped = true;
        break;
      }
      if (batch.length === 0) { url = null; break; }
      if (nextLink === undefined) {
        if (batch.length === 200) {
          // A full page with no next link: older history may
          // exist beyond it — never read that as complete.
          errors.push(`malformed Horizon page ${page + 1}: `
            + "full page without a next link");
          stopped = true;
        }
        url = null;
        break;
      }
      let nextHref;
      try { nextHref = nextLink.href; } catch { nextHref = undefined; }
      const cursor = nextCursor(nextHref);
      if (cursor === null) {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "next link cursor has the wrong shape");
        stopped = true;
        break;
      }
      // order=desc: cursors strictly decrease. A repeat loops on
      // the same page, an increase re-scans newer history; both
      // burn the page cap and mislabel the result.
      if (prevCursor !== null && BigInt(cursor) >= prevCursor) {
        errors.push(`malformed Horizon page ${page + 1}: `
          + "next link cursor does not advance");
        stopped = true;
        break;
      }
      prevCursor = BigInt(cursor);
      url = pageUrl(cursor);
    }
    if (url && !stopped) found.truncated = true;
    found.complete = !url && !stopped && errors.length === 0;
    found.error = errors.join("; ") || null;
    return found;
  };
  const agentScan = await scanAccount(agent);
  // owner === agent: the one history already covers both roles.
  const ownerScan = ownerUsable && owner !== agent
    ? await scanAccount(owner) : null;
  const malformedRecords = agentScan.malformedRecords
    + (ownerScan?.malformedRecords ?? 0);
  const coverage = {
    complete: agentScan.complete
      && ownerUsable && (ownerScan?.complete ?? true),
    pagesFetched: agentScan.pagesFetched + (ownerScan?.pagesFetched ?? 0),
    truncated: agentScan.truncated || Boolean(ownerScan?.truncated),
    error: [agentScan.error,
      ownerScan?.error ? `owner history: ${ownerScan.error}` : null,
      owner && !ownerUsable
        ? "owner history: owner must be a checksum-valid G… "
          + "account id (value not echoed)" : null,
    ].filter(Boolean).join("; ") || null,
    ownerScanned: ownerUsable,
    ...(malformedRecords ? { malformedRecords } : {}),
  };
  // A tx can sit in both histories; one invoke op per Soroban tx,
  // so hash dedupe cannot merge distinct denials.
  const seen = new Set();
  const records = [...agentScan.records, ...(ownerScan?.records ?? [])]
    .filter((r) => !r.hash || (!seen.has(r.hash) && seen.add(r.hash)));
  const denials = [];
  for (const rec of records) {
    if (rec.successful) continue;
    let decoded, envelope;
    try {
      decoded = decodeFailedSpend(
        { envelopeXdr: rec.envelope_xdr, resultXdr: rec.result_xdr }, contractId);
      // The Horizon envelope fields are structured facts too: a
      // junk hash/ledger/created_at on a recognized refusal is
      // malformed-denial incomplete coverage, never exported raw
      // with coverage complete.
      if (decoded) envelope = {
        txHash: txHashField(rec.hash, malformedDenial),
        ledger: denialU32(rec.ledger, "ledger"),
        at: atField(rec.created_at, malformedDenial),
      };
    } catch (e) {
      // Recognized refusal with type-confused args: the record is
      // not dropped silently — coverage goes incomplete, named.
      coverage.malformedDenials = (coverage.malformedDenials ?? 0) + 1;
      coverage.complete = false;
      coverage.error = [coverage.error,
        `${sanitize(e)} (tx ${TX_HASH_RE.test(rec.hash ?? "")
          ? rec.hash : "unknown"})`]
        .filter(Boolean).join("; ");
      continue;
    }
    if (!decoded) continue;
    let errorCode = decoded.errorCode;
    let reasonSource = errorCode ? "diagnostic" : null;
    if (!errorCode) {
      try {
        const got = getTransaction
          ? await getTransaction(envelope.txHash)
          : await rpcImpl.getTransaction(envelope.txHash);
        errorCode = extractContractErrorCode(
          got?.diagnosticEventsXdr ?? got?.diagnosticEvents, contractId);
        if (errorCode) reasonSource = "diagnostic";
      } catch { /* RPC retention dropped it: replay below */ }
    }
    let reason = errorCode && DENY_REASONS[errorCode]
      ? guardJsonTree({ errorCode, ...DENY_REASONS[errorCode] }) : null;
    // Replay is allowlisted to the two agent spend paths only:
    // approve/reject/admin need owner auth and their inputs are
    // not a (to, amount) pair, so a check_spend replay would
    // invent a code. Everything else is diagnostic-or-unknown.
    if (!reason && (decoded.via === "spend"
        || decoded.via === "request_spend")) {
      const replay = checkSpend
        ? await checkSpend(decoded.to, decoded.amount, decoded.via)
        : await replayDenial(agent, contractId, decoded.to, decoded.amount, decoded.via, replayRpc ?? rpcImpl);
      if (replay?.denied) { reason = replay.denied; reasonSource = "replay"; }
    }
    // Top node only: a replay checkSpend's denied object rides
    // as reason by identity (caller-owned); the diagnostic
    // reason above is built here and already guarded.
    denials.push(shadowPollution({
      ...decoded, errorCode: errorCode ?? reason?.errorCode ?? null,
      txHash: envelope.txHash, ledger: envelope.ledger,
      at: envelope.at, reason: reason ?? null, reasonSource,
    }));
  }
  return shadowPollution({
    denials: shadowPollution(denials.sort((a, b) => a.ledger - b.ledger)),
    coverage: guardJsonTree(coverage) });
}

/** Replay simulation: the contract's own denial code, no signing.
 *  The replayed entry point must match how the denial happened:
 *  spend replays as check_spend (validate incl. the approval
 *  threshold, read-only), a refused request_spend replays as
 *  request_spend itself — the contract has no check_request_spend,
 *  and check_spend would mislabel an above-threshold request
 *  APPROVAL_REQUIRED (#15), a code request_spend never returns
 *  (its validate() skips the threshold; queue-full is #18).
 *  Simulating request_spend never queues or signs. Any other via
 *  (approve_spend, reject_spend, owner admin, unknown) is not replayed — fail
 *  diagnostic-or-unknown rather than inventing a code.
 *  rpcImpl is injectable for tests. */
const REPLAY_METHOD = { spend: "check_spend", request_spend: "request_spend" };
async function replayDenial(agent, contractId, to, amount, via, rpcImpl = rpc) {
  const method = REPLAY_METHOD[via];
  if (!method) return null;
  try {
    const account = await rpcImpl.getAccount(agent);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
    }).addOperation(new StellarSdk.Contract(contractId).call(
      method,
      StellarSdk.Address.fromString(to).toScVal(),
      StellarSdk.nativeToScVal(amount, { type: "i128" }),
    )).setTimeout(60).build();
    const sim = await rpcImpl.simulateTransaction(tx);
    if (StellarSdk.rpc.Api.isSimulationError(sim)) {
      // Only a string sim.error is read, like parseContractError:
      // String(sim.error) minted a typed denial from a Symbol
      // description / array / arbitrary toString result, a
      // past-u32 digit string shadowed a later valid code, and
      // the scan was unbounded (2026-12-25 probe). Bounded scan,
      // past-u32 matches skipped, first u32-valid code decides
      // (an unknown code stays unlabelled, as before); a throwing
      // getter lands in the catch below and labels nothing.
      const text = sim.error;
      if (typeof text === "string") {
        const scanned = text.length > 262144 ? text.slice(0, 262144) : text;
        for (const m of scanned.matchAll(/Error\(Contract, #(\d+)\)/g)) {
          const digits = m[1].replace(/^0+/, "") || "0";
          if (digits.length > 10) continue;
          const n = Number(digits);
          if (n > 4294967295) continue;
          if (DENY_REASONS[n])
            return { denied: guardJsonTree({ errorCode: n, ...DENY_REASONS[n] }) };
          break;
        }
      }
    }
  } catch { /* replay is best-effort labelling */ }
  return null;
}

async function readCall(contractId, method, sourceAccount, args = [], rpcImpl = rpc) {
  const account = await rpcImpl.getAccount(sourceAccount);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(contractId).call(method, ...args)).setTimeout(60).build();
  const sim = await rpcImpl.simulateTransaction(tx);
  if (isSimError(sim)) {
    // sim.error is untrusted RPC text, read once and only as a
    // string, like the spend paths' simErrorDenied: the raw
    // `new Error(sim.error)` echoed a seed/ANSI/bidi/credentialed
    // URL whole and unbounded, threw unnamed on Symbol/null-
    // prototype, rode a throwing getter's seed out, and let an
    // object's toString mint the legacy-vault "non-existent
    // contract function" signal fetchVaultState keys on
    // (2026-12-25 probe). Garbage names "unknown error"; an
    // honest short host error is byte-identical. isSimError
    // also covers the sim shape itself: a null/primitive sim
    // threw unnamed in the SDK's `"error" in sim`.
    let text;
    try { text = sim.error; } catch { text = undefined; }
    throw new Error(typeof text === "string"
      ? sanitizeErrorText(text) : "unknown error");
  }
  // Missing result/retval (or throwing reads) names the
  // malformed shape instead of throwing unnamed / riding a
  // getter's seed out.
  return simResultNative(sim);
}

/** Live contract state for one vault, exactly as the contract reports it.
 *  merchantCaps/merchantWindows cover allowlisted merchants with a
 *  sub-budget set; vaults deployed before merchant caps have no such
 *  methods, so those reads fail soft to empty maps (never break the
 *  dashboard over an old vault). Only the host's "non-existent
 *  contract function" report is that legacy signal, though: any other
 *  failure (RPC transport, expired entry, …) rides along as
 *  pendingError/merchantCapsError, because an approval queue that
 *  could not be read is not an empty queue — the owner would miss a
 *  queued spend until it expires — and caps that could not be read
 *  are not "no sub-budgets" in the preview's current policy. */
const isMissingMethod = (e) =>
  sanitizeErrorText(e).includes("non-existent contract function");
export async function fetchVaultState(opts) {
  let contractId, agent, rpcImpl = rpc;
  try {
    ({ contractId, agent, rpcImpl = rpc } = opts ?? {});
  } catch (e) {
    throw new Error(
      `fetchVaultState: arguments could not be read (${sanitizeErrorText(e)})`);
  }
  // Strict struct shapes (vault.js decodePolicyState et al.): a
  // type-confused policy/window/allowlist refuses named here
  // (stateError partial coverage in indexFleet), never
  // BigInt()/Number()-reinterpreted into a real limit/spent by
  // summarizeFleet/dashboard/preview with coverage complete.
  const [policy, window, balance, allowlist] = await Promise.all([
    readCall(contractId, "get_policy", agent, [], rpcImpl)
      .then(decodePolicyState),
    readCall(contractId, "window_state", agent, [], rpcImpl)
      .then(decodeWindowState),
    readCall(contractId, "vault_balance", agent, [], rpcImpl),
    readCall(contractId, "get_allowlist", agent, [], rpcImpl)
      .then(decodeAllowlist),
  ]);
  const merchantCaps = {};
  const merchantWindows = {};
  let merchantCapsError = null;
  // Pending approval queue; pre-approval vaults have no get_pending,
  // so they read as an empty queue, never an error.
  let pending = [];
  let pendingError = null;
  try {
    // Strict pending shape (vault.js decodePendingQueue): a
    // type-confused queue refuses named into pendingError below,
    // never Number()/BigInt()-reinterpreted into a real request.
    pending = decodePendingQueue(
      await readCall(contractId, "get_pending", agent, [], rpcImpl));
  } catch (e) {
    if (!isMissingMethod(e)) pendingError = sanitizeErrorText(e);
  }
  await Promise.all((allowlist ?? []).map(async (merchant) => {
    const arg = StellarSdk.Address.fromString(merchant).toScVal();
    let cap;
    try {
      // Strict i128 shape (vault.js decodeSimAmount): a
      // type-confused cap refuses named into merchantCapsError
      // below, never BigInt()-reinterpreted into a real cap or
      // into 0 = "no sub-budget" with coverage complete.
      cap = decodeSimAmount(
        await readCall(contractId, "get_merchant_cap", agent, [arg], rpcImpl),
        "merchant cap");
    } catch (e) {
      if (!isMissingMethod(e))
        merchantCapsError ??= sanitizeErrorText(e);
      return;
    }
    if (cap <= 0n) return;
    // The cap is read policy: a failed window read names the gap
    // but must not take the cap down with it.
    merchantCaps[merchant] = cap;
    try {
      merchantWindows[merchant] = decodeMerchantWindowState(
        await readCall(contractId, "merchant_window_state", agent, [arg], rpcImpl));
    } catch (e) {
      if (!isMissingMethod(e))
        merchantCapsError ??= sanitizeErrorText(e);
    }
  }));
  return guardJsonTree({ policy, window,
    balance: decodeSimAmount(balance, "vault balance"), allowlist,
    merchantCaps, merchantWindows, merchantCapsError,
    pending, pendingError });
}

/** Pure aggregation: one screen of fleet truth from indexed records.
 *
 *  Direct-feed boundary, same discipline as indexFleet's registry:
 *  the fields read here are snapshotted + validated before any
 *  vault is mutated, because hand-built vaults used to ride on
 *  faith — a seed/credentialed-URL/ANSI/bidi/huge asset minted
 *  that spentByAsset bucket, a string spend amount concatenated
 *  into the totals (a seed amount rode whole), negative/past-i128
 *  amounts summed, unknown event kinds vanished, a string pending
 *  queue counted its characters, revoked:"false" counted revoked,
 *  coverage complete:"yes" (or missing coverage) read complete,
 *  duplicate contractId/name double-counted, malformed containers
 *  crashed unnamed and throwing getters threw the seed itself
 *  (2026-12-25 probe). Asset labels ride echoArg, spend amounts
 *  the decoded-event amount shape, identity checkStrKey when
 *  present; refusals name the vault without echoing values, and
 *  honest vaults aggregate byte-identical. */
export function summarizeFleet(vaults) {
  if (!Array.isArray(vaults))
    throw new Error("summarizeFleet: vaults must be an array");
  const seenVaults = new Set(), seenIds = new Set(), seenNames = new Set();
  const snapshot = (v, i) => {
    const where = `summarizeFleet: vault ${i + 1}`;
    try {
      if (!v || typeof v !== "object" || Array.isArray(v))
        throw new Error(
          `${where} must be an object {events, denials, state, asset?}`);
      if (seenVaults.has(v))
        throw new Error(`${where} is a duplicate vault object`);
      seenVaults.add(v);
      // Derived fields are written back onto the vault; a frozen
      // vault (or read-only derived field) refuses here, before
      // any vault is mutated, not unnamed mid-aggregation.
      for (const f of ["spentTotal", "spendCount", "denialCount",
          "ownerActionCount", "approvalCounts", "pendingCount",
          "budgetRemaining"]) {
        const d = Object.getOwnPropertyDescriptor(v, f);
        // An accessor derived field is refused too: its setter
        // ran mid-aggregation and threw its seed raw after
        // earlier vaults were already mutated (2026-12-26 probe).
        if (d ? !("value" in d) || !d.writable
            : !Object.isExtensible(v))
          throw new Error(
            `${where} is not extensible for derived field ${f}`);
      }
      // Identity is optional in hand-built records (indexFleet
      // always sets both) but validated + deduplicated when
      // present, same shapes as the registry boundary.
      const { name, contractId } = v;
      if (name != null) {
        if (typeof name !== "string" || !name.trim())
          throw new Error(`${where}: name must be a non-empty string`);
        const key = echoArg(name.trim());
        if (seenNames.has(key))
          throw new Error("summarizeFleet: duplicate vault name "
            + echoArg(JSON.stringify(key)));
        seenNames.add(key);
      }
      if (contractId != null) {
        const check = checkStrKey(contractId);
        if (check.error || check.kind !== "contract")
          throw new Error(`${where}: contractId must be a valid C… `
            + "StrKey (value not echoed)");
        if (seenIds.has(contractId))
          throw new Error(
            `summarizeFleet: duplicate contractId ${contractId}`);
        seenIds.add(contractId);
      }
      // Asset is an operator label: only a non-blank string names
      // a bucket (anything else is unlabeled = "unknown"), through
      // echoArg so a seed/URL/ANSI label never mints its own
      // bucket; honest short labels byte-identical.
      // Single reads throughout the snapshot: re-reading a field
      // after checking it let a flip getter show the check one
      // value and the totals another (asset XLM -> seed bucket,
      // events [] -> unchecked spends, coverage false -> "yes"
      // reading complete; 2026-12-26 probe).
      const rawAsset = v.asset;
      const asset = echoArg(typeof rawAsset === "string"
        && rawAsset.trim() ? rawAsset.trim() : "unknown");
      const rawEvents = v.events;
      if (!Array.isArray(rawEvents))
        throw new Error(`${where}: events must be an array`);
      // Bounded snapshots (2026-12-26 probe): infinite/custom
      // iterators hung or substituted the checked index shape,
      // Proxy huge-length valid elements hung the mapFn sites.
      // Events/denials budget past 100k: an honest retention
      // scan can return more.
      const events = snapshotArray(rawEvents,
        `${where} events`, 1_000_000).map((e, j) => {
        if (!e || typeof e !== "object" || Array.isArray(e))
          throw new Error(`${where}: event ${j + 1} must be an object`);
        const { kind, action, amount } = e;
        if (!["spend", "revoked", "owner", "approval"].includes(kind))
          throw new Error(
            `${where}: event ${j + 1} kind is not a decoded event kind`);
        if (kind === "approval" && !APPROVAL_EVENTS.has(action))
          throw new Error(
            `${where}: event ${j + 1} approval action is unknown`);
        if (kind === "owner" && action != null
            && !OWNER_EVENTS.has(action))
          throw new Error(
            `${where}: event ${j + 1} owner action is unknown`);
        if (kind === "spend" || (kind === "approval" && amount !== undefined)) {
          try { amountField(amount, "spend amount"); } catch {
            throw new Error(`${where}: event ${j + 1} amount must be `
              + "a non-negative i128 bigint (value not echoed)");
          }
        }
        return { kind, action, amount };
      });
      const rawDenials = v.denials;
      if (!Array.isArray(rawDenials))
        throw new Error(`${where}: denials must be an array`);
      const denials = snapshotArray(rawDenials,
        `${where} denials`, 1_000_000).map((d, j) => {
        if (!d || typeof d !== "object" || Array.isArray(d))
          throw new Error(`${where}: denial ${j + 1} must be an object`);
        const { via } = d;
        if (via != null && (typeof via !== "string" || !via))
          throw new Error(
            `${where}: denial ${j + 1} via must be a method name`);
        return { via };
      });
      // Missing coverage is unknown completeness, never complete;
      // present coverage must carry a boolean verdict.
      const coverage = v.denialsCoverage;
      let denialsIncomplete;
      if (coverage == null) denialsIncomplete = true;
      else if (typeof coverage !== "object"
          || Array.isArray(coverage))
        throw new Error(
          `${where}: denialsCoverage.complete must be a boolean`);
      else {
        const complete = coverage.complete;
        if (typeof complete !== "boolean")
          throw new Error(
            `${where}: denialsCoverage.complete must be a boolean`);
        denialsIncomplete = !complete;
      }
      const state = v.state;
      let stateRec = null;
      if (state != null) {
        if (typeof state !== "object" || Array.isArray(state))
          throw new Error(`${where}: state must be an object or null`);
        const { policy, window, pending, pendingError,
          merchantCapsError } = state;
        if (!policy || typeof policy !== "object" || Array.isArray(policy)
            || !window || typeof window !== "object"
            || Array.isArray(window))
          throw new Error(
            `${where}: state.policy and state.window must be objects`);
        const { revoked } = policy;
        if (revoked !== undefined && typeof revoked !== "boolean")
          throw new Error(`${where}: state.policy.revoked must be a boolean`);
        let pendingCount = 0;
        if (pending !== undefined) {
          if (!Array.isArray(pending))
            throw new Error(`${where}: state.pending must be an array`);
          pendingCount = snapshotArray(pending,
            `${where} state.pending`).map((entry, j) => {
            if (!entry || typeof entry !== "object" || Array.isArray(entry))
              throw new Error(
                `${where}: state.pending ${j + 1} must be an object`);
            return entry;
          }).length;
        }
        for (const [field, value] of [["pendingError", pendingError],
            ["merchantCapsError", merchantCapsError]])
          if (value != null
              && (typeof value !== "string" || !value))
            throw new Error(
              `${where}: state.${field} must be null or an error string`);
        // Strict amounts even for hand-built state: a hex/bool
        // limit or spent is budget-unknown (null, dashboard
        // malformed), never minted by bare BigInt() reinterpretation.
        let budgetRemaining = null;
        try {
          budgetRemaining =
            decodeSimAmount(policy.window_limit, "window limit")
            - decodeSimAmount(
              window.effective_spent ?? window.spent, "effective spent");
        } catch { budgetRemaining = null; }
        stateRec = { pendingCount, budgetRemaining,
          revoked: revoked === true,
          pendingUnavailable: pendingError != null,
          merchantCapsUnavailable: merchantCapsError != null };
      }
      return { v, asset, events, denials, denialsIncomplete, stateRec };
    } catch (e) {
      if (isNamedError(e, "summarizeFleet")) throw e;
      throw new Error(
        `${where} could not be read (${sanitizeErrorText(e)})`);
    }
  };
  let records;
  try {
    records = snapshotArray(vaults, "summarizeFleet: vaults",
      10_000).map(snapshot);
  } catch (e) {
    if (isNamedError(e, "summarizeFleet")) throw e;
    throw new Error(
      `summarizeFleet: vaults could not be read (${sanitizeErrorText(e)})`);
  }
  // Spent is per-asset, never one cross-asset sum: XLM stroops +
  // USDC stroops is a number in no currency (report.js states the
  // same principle for the audit export). The bucket map is
  // prototype-safe — a plain object swallowed the total for asset
  // "__proto__" entirely.
  const spentByAsset = new Map();
  const totals = { agents: records.length, spentByAsset: {}, spends: 0, denials: 0, adminDenials: 0, revoked: 0, ownerActions: 0, approvalsRequested: 0, approvalsApproved: 0, approvalsRejected: 0, pending: 0, stateUnavailable: 0, denialsIncomplete: 0, pendingUnavailable: 0, merchantCapsUnavailable: 0 };
  for (const { v, asset, events, denials, denialsIncomplete, stateRec }
      of records) {
    v.spentTotal = events.filter((e) => e.kind === "spend")
      .reduce((s, e) => s + e.amount, 0n);
    v.spendCount = events.filter((e) => e.kind === "spend").length;
    v.denialCount = denials.length;
    v.ownerActionCount = events.filter((e) => e.kind === "owner").length;
    v.approvalCounts = guardJsonTree({
      requested: events.filter((e) => e.kind === "approval" && e.action === "requested").length,
      approved: events.filter((e) => e.kind === "approval" && e.action === "approved").length,
      rejected: events.filter((e) => e.kind === "approval" && e.action === "rejected").length,
    });
    v.pendingCount = stateRec?.pendingCount ?? 0;
    v.budgetRemaining = stateRec?.budgetRemaining ?? null;
    spentByAsset.set(asset, (spentByAsset.get(asset) ?? 0n) + v.spentTotal);
    totals.spends += v.spendCount;
    totals.denials += v.denialCount;
    // Refused owner admin txs ride in denials (same recovery
    // path) but are not agent spends stopped by the brakes;
    // count them apart so the fleet header cannot inflate the
    // brake metric with the owner's own failed pause.
    totals.adminDenials += denials
      .filter((d) => OWNER_ADMIN_METHODS.has(d.via)).length;
    totals.ownerActions += v.ownerActionCount;
    totals.approvalsRequested += v.approvalCounts.requested;
    totals.approvalsApproved += v.approvalCounts.approved;
    totals.approvalsRejected += v.approvalCounts.rejected;
    totals.pending += v.pendingCount;
    // Partial-failure accounting: a vault whose state or denial
    // history could not be fully read makes the fleet totals lower
    // bounds, and the totals must say so (see indexFleet coverage).
    if (!stateRec) totals.stateUnavailable += 1;
    // Optional-read gaps inside an otherwise-live state (approval
    // queue / merchant caps unreadable, not legacy-absent) make the
    // pending and sub-budget totals lower bounds the same way.
    if (stateRec?.pendingUnavailable) totals.pendingUnavailable += 1;
    if (stateRec?.merchantCapsUnavailable)
      totals.merchantCapsUnavailable += 1;
    if (denialsIncomplete) totals.denialsIncomplete += 1;
    if (stateRec?.revoked) totals.revoked += 1;
  }
  totals.spentByAsset = Object.fromEntries(spentByAsset);
  return guardJsonTree(totals);
}

/** Index a whole fleet: registry entries {name, contractId, agent, asset}.
 *
 *  Partial failure is data, not silence: a vault whose state read
 *  fails keeps state=null plus stateError, and each vault carries
 *  its denialsCoverage; the fleet-level coverage.complete is false
 *  if any vault is dark or its denial history is incomplete, so
 *  dashboard totals and the audit export can label themselves
 *  lower bounds instead of presenting partial data as complete.
 *  The event scan is the third source and gets the same treatment:
 *  a getEvents failure salvages whatever segments succeeded
 *  (error.partialEvents, possibly empty) and records eventsError
 *  on the coverage and every vault, instead of rejecting the
 *  whole fleet — state and denials already read fine, and "0
 *  spends" during an RPC outage must never read as "never spent".
 *  fetchState/fetchEvents/fetchDenialsImpl are injectable for
 *  offline tests. */
export async function indexFleet(registry, opts = {}) {
  let checkSpendFor, rpcImpl, horizonUrl,
    fetchState = fetchVaultState, fetchEvents = fetchVaultEvents,
    fetchDenialsImpl = fetchDenials;
  try {
    ({ checkSpendFor, rpcImpl, horizonUrl,
       fetchState = fetchVaultState, fetchEvents = fetchVaultEvents,
       fetchDenialsImpl = fetchDenials } = opts ?? {});
  } catch (e) {
    throw new Error(
      `indexFleet: options could not be read (${sanitizeErrorText(e)})`);
  }
  // Registry entries are snapshotted + validated here, not only in
  // dashboard's loadRegistry: indexFleet is also a direct-feed API,
  // and it used to spread each entry verbatim into the result — a
  // seed pasted as name/asset/contractId/agent/owner/merchant or
  // any unknown extra field rode the fleet whole (asset minted a
  // seed-named spentByAsset bucket), a credentialed-URL/ANSI/bidi
  // label rode raw, a duplicate contractId double-counted every
  // spend, null/string/array entries silently became nameless
  // vaults, and a throwing entry getter rejected with the seed
  // itself (2026-12-25 probe). Same shapes loadRegistry enforces;
  // labels ride echoArg (seed/URL redaction, termSafe, cap — honest
  // short labels byte-identical), unknown fields are dropped, and
  // refusals name the entry without echoing its values.
  if (!Array.isArray(registry))
    throw new Error(
      "indexFleet: registry must be an array of vault entries");
  if (!registry.length)
    throw new Error("indexFleet: registry names no vaults (empty array)");
  const seenIds = new Set(), seenNames = new Set();
  // Bounded snapshot then .map: a hole in the registry must
  // refuse named as entry N, not slip through as undefined
  // stateResults; bare Array.from hung on sparse/infinite-
  // iterator registries (2026-12-26 probe).
  const entries = snapshotArray(registry, "indexFleet: registry",
    10_000).map((raw, i) => {
    const where = `indexFleet: registry entry ${i + 1}`;
    let entry;
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(
          `${where} must be an object {contractId, agent, name?, asset?}`);
      entry = {};
      // One read per field: the presence check and the store
      // used to read raw[f] twice, so a flip getter showed one
      // value and stored another (name silently defaulted,
      // merchant stored undefined; 2026-12-26 probe). The value
      // validated below is the value stored.
      for (const f of ["name", "contractId", "agent", "asset",
                       "merchant", "owner", "network"]) {
        const value = raw[f];
        if (value !== undefined) entry[f] = value;
      }
    } catch (e) {
      if (isNamedError(e, where)) throw e;
      throw new Error(
        `${where} could not be read (${sanitizeErrorText(e)})`);
    }
    for (const [field, kind] of [["contractId", "contract"],
                                 ["agent", "account"]]) {
      const check = checkStrKey(entry[field]);
      if (check.error || check.kind !== kind)
        throw new Error(
          `${where}: ${field} must be a valid ` +
          `${kind === "contract" ? "C…" : "G…"} StrKey (value not echoed)`);
    }
    if (seenIds.has(entry.contractId))
      throw new Error(
        `indexFleet: registry has a duplicate contractId ${entry.contractId}`);
    seenIds.add(entry.contractId);
    for (const field of ["name", "asset"])
      if (entry[field] != null
          && (typeof entry[field] !== "string" || !entry[field].trim()))
        throw new Error(`${where}: ${field} must be a non-empty string`);
    for (const field of ["merchant", "owner"])
      if (entry[field] != null) {
        const check = checkStrKey(entry[field]);
        if (check.error || check.kind !== "account")
          throw new Error(
            `${where}: ${field} must be a valid G… StrKey ` +
            `(value not echoed)`);
      }
    if (entry.network != null && entry.network !== "testnet")
      throw new Error(
        `${where}: network must be "testnet" (this indexer reads ` +
        `testnet only, value not echoed)`);
    entry.name = echoArg(entry.name?.trim()
      ?? `vault-${entry.contractId.slice(1, 7)}`);
    entry.asset = echoArg(entry.asset?.trim() ?? "unknown");
    if (seenNames.has(entry.name))
      throw new Error(
        `indexFleet: registry has a duplicate entry name ` +
        echoArg(JSON.stringify(entry.name)));
    seenNames.add(entry.name);
    return entry;
  });
  registry = entries;
  // Sync-throwing fetchers land where their async twins do
  // (stateError / coverage), sanitized — a bare call inside .map
  // rejected the whole fleet with the raw throw.
  const stateResults = await Promise.all(registry.map((entry) =>
    Promise.resolve().then(() => fetchState({ ...entry, rpcImpl })).then(
      (state) => ({ state, stateError: null }),
      (e) => ({ state: null, stateError: sanitizeErrorText(e) }))));
  const tokenContractIds = [...new Set(
    stateResults.map((r) => r.state?.policy?.token).filter(Boolean))];
  let events = [], eventsError = null;
  try {
    events = await fetchEvents(
      registry.map((v) => v.contractId), { tokenContractIds, rpcImpl });
  } catch (e) {
    events = Array.isArray(e?.partialEvents) ? e.partialEvents : [];
    eventsError = sanitizeErrorText(e);
  }
  const vaults = [];
  for (const [i, entry] of registry.entries()) {
    // Owner from live policy (registry entry may carry it too):
    // refused approve_spend txs live in the owner's history, and
    // without an owner fetchDenials labels coverage incomplete.
    const owner = stateResults[i].state?.policy?.owner ?? entry.owner ?? null;
    const { denials, coverage: denialsCoverage } =
      await Promise.resolve()
        .then(() => fetchDenialsImpl({ ...entry, owner },
          checkSpendFor?.(entry), { rpcImpl, horizonUrl }))
        .catch((e) => ({
        denials: [],
        coverage: { complete: false, pagesFetched: 0, truncated: false,
          error: sanitizeErrorText(e), ownerScanned: false },
      }));
    // Shadow only the nodes built here (wrapper, events array):
    // state/denials/denialsCoverage and event elements are the
    // fetchers' identity objects (honest ones arrive guarded
    // from fetchVaultState/fetchDenials/decodeEvent).
    vaults.push(shadowPollution({
      ...entry, state: stateResults[i].state,
      stateError: stateResults[i].stateError,
      denials, denialsCoverage, eventsError,
      events: shadowPollution(
        events.filter((e) => e.contractId === entry.contractId)),
    }));
  }
  const totals = summarizeFleet(vaults);
  const coverage = guardJsonTree({
    complete: totals.stateUnavailable === 0
      && totals.denialsIncomplete === 0 && !eventsError
      && totals.pendingUnavailable === 0
      && totals.merchantCapsUnavailable === 0,
    stateUnavailable: totals.stateUnavailable,
    denialsIncomplete: totals.denialsIncomplete,
    pendingUnavailable: totals.pendingUnavailable,
    merchantCapsUnavailable: totals.merchantCapsUnavailable,
    eventsError,
  });
  return shadowPollution({ vaults: shadowPollution(vaults), totals,
    coverage, indexedAt: new Date().toISOString() });
}
