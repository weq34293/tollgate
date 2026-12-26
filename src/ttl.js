// Tollgate storage-TTL lifecycle: keep a vault's Soroban entries alive
// while it sits idle, and bring them back if they already archived.
//
// The contract bumps TTLs on writes (instance + per-merchant persistent
// entries, ~30 days, only once <1 day remains — see TTL_THRESHOLD /
// TTL_EXTEND_TO in contracts/policy-vault/src/lib.rs), so an active
// vault never archives. An idle one does: after the last write the
// instance, the contract code, each merchant cap/bucket and the
// vault's token-balance entry count down to archival, and the next
// spend fails at the host (fail-closed — no cap is silently dropped,
// but it is unavailability, not a typed denial). This module is the
// owner-side keeper that closes that gap:
//
//   checkVaultTtl()    read-only: liveUntilLedgerSeq for the instance,
//                      contract code, every allowlisted merchant's
//                      MerchantCap/MerchantWindow persistent entries
//                      (allowlist + token discovered from the instance
//                      storage itself) and the vault's token balance.
//   maintainVaultTtl() check, then act: archived critical entries are
//                      restored (restoreFootprint, read-write
//                      footprint), entries at/under the threshold are
//                      extended (extendFootprintTtl, read-only
//                      footprint), then re-check — repeat until clean
//                      or maxRounds. Anyone may pay the fee; the
//                      signer is just the fee payer (owner by default
//                      via OwnerClient / the ttl-keeper CLI).
//
// A missing merchant entry is reported "absent", not archived: no cap
// set and no bucket yet are both legitimate states, and
// getLedgerEntries cannot distinguish them from an archived entry.
// Restoring a never-created entry would fail simulation, so the
// keeper never tries; if a merchant bucket really did archive, the
// instance/code/balance restore still brings the vault back and the
// bucket surfaces on the next spend's simulation restore preamble.
// A missing instance/code/balance entry is "archived-or-absent":
// restore is attempted and a simulation failure (never existed /
// wrong contract id) is reported, never sent.
import * as StellarSdk from "@stellar/stellar-sdk";
import { checkStrKey, echoArg, sanitizeErrorText, sanitizeRpcErrorText, snapshotArray, fieldValue, guardJsonTree } from "./lint.js";

// Direct-return guard (2026-12-27 probe): every plain tree
// handed to a library caller below (assessed entries, the
// check/maintain report, tx lists, the JSON view) stringified
// through Object.prototype.toJSON polluted before or after
// construction. guardJsonTree shadows the plain nodes we
// built; XDR ledger keys and a Buffer wasmHash riding inside
// are SDK/RPC identity values and stay untouched (strip keys
// via ttlReportJson before serializing a report).

export const SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org";

/** ~7 days at ~17,280 ledgers/day: act a week before archival, well
 *  ahead of the contract's own <1-day in-write bump, so a weekly cron
 *  (or a missed week) still lands in time. */
export const DEFAULT_TTL_THRESHOLD_LEDGERS = 120_960;
/** ~30 days: matches the contract's TTL_EXTEND_TO. */
export const DEFAULT_TTL_EXTEND_TO_LEDGERS = 518_400;
/** Footprint keys per extend/restore tx. A full 64-merchant vault has
 *  64*2 + 3 = 131 tracked entries; chunking keeps every tx well under
 *  Soroban footprint/resource limits. */
export const TTL_FOOTPRINT_CHUNK = 40;

const CRITICAL_KINDS = new Set(["instance", "code", "tokenBalance"]);
const KNOWN_KINDS = new Set([...CRITICAL_KINDS, "merchantCap", "merchantWindow"]);
const KNOWN_STATUSES = new Set(
  ["ok", "due", "absent", "archived-or-absent", "malformed"]);
/** Contract MAX_MERCHANTS: a discovered allowlist past it is not a
 *  recognizable vault allowlist, and tracking it unbounded would let
 *  a crafted instance/RPC answer fan out into unbounded footprint
 *  reads. */
export const MAX_DISCOVERED_MERCHANTS = 64;

// Bounded snapshot for direct-feed entry/merchant lists
// (2026-12-26 spread probe): hasHole + .map walked a Proxy
// reporting huge length with has()->true forever, and the
// fan-out bounds were checked after that walk or not at all.
// Holes densify to undefined in the snapshot and refuse as
// non-objects/non-strings downstream, as hasHole refused
// them. Returns null on any unreadable/over-budget shape.
const snapList = (value, label, max) => {
  if (!Array.isArray(value)) return null;
  try { return snapshotArray(value, label, max); }
  catch { return null; }
};
const isU32Ledger = (v) =>
  Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

// Direct-feed bounds (2026-12-25 probe): an explicit merchant list, a
// hand-built report and a maintain round count are operator inputs,
// but unbounded each fans out into RPC reads / fee-spending txs far
// past any real vault (64 merchants = 131 tracked entries). Caps sit
// far above honest use and refuse named before any RPC or send.
const MAX_EXPLICIT_MERCHANTS = 1024;
const MAX_REPORT_ENTRIES = 4096;
const MAX_MAINTAIN_ROUNDS = 100;

// echoArg over a value whose toString throws would throw that value
// (a seed) itself; refusals render "[unreadable]" instead.
const echoSafe = (v) => {
  try { return echoArg(v); } catch { return "[unreadable]"; }
};

/** Snapshot known option fields at the boundary: a throwing getter
 *  threw the seed itself, and a typo'd option (merchantz) was
 *  silently ignored while the intended merchants went untracked and
 *  the vault could still read healthy. Unknown keys refuse named
 *  (echoArg redacts a seed/URL-shaped key name). */
function snapshotOpts(opts, allowed, name) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts))
    throw new Error(`${name} options must be an object`);
  let keys;
  try { keys = Object.keys(opts); } catch {
    throw new Error(`${name} options must be a readable object; value not echoed`);
  }
  if (keys.length > 10_000)
    throw new Error(`${name} options must be a readable object; value not echoed`);
  for (const k of keys) {
    if (!allowed.includes(k))
      throw new Error(
        `unknown ${name} option ${echoArg(k)} (must be one of ` +
        `${allowed.join("|")}); a typo'd option must not silently ` +
        `drop the entries it meant to track`);
  }
  const out = {};
  for (const k of allowed) {
    try { out[k] = fieldValue(opts, k); } catch {
      throw new Error(`${name} option ${k} must be readable; value not echoed`);
    }
  }
  return out;
}

/** Address-kind check through checkStrKey (the shared recipe): the
 *  SDK's Address.fromString echoed a seed/credentialed-URL/huge id
 *  whole, and a G.../muxed id in a contract slot (or vice versa)
 *  silently tracked the wrong ledger entry. */
function assertAddress(name, v, kinds, label) {
  const c = checkStrKey(v);
  if (c.error || !kinds.includes(c.kind))
    throw new Error(
      `${name} must be a valid ${label} StrKey (checksum), got ${echoSafe(v)}`);
  return v;
}

/** RPC client snapshot: bound methods read once. A null/string/
 *  methodless rpcImpl crashed unnamed, and a throwing method getter
 *  threw the seed. */
function assertRpc(rpcImpl, methods, name, required = methods) {
  if (!rpcImpl || (typeof rpcImpl !== "object" && typeof rpcImpl !== "function"))
    throw new Error(
      `${name} rpcImpl must be an RPC client object with ${methods.join("/")}`);
  const out = {};
  for (const m of methods) {
    let fn;
    try { fn = rpcImpl[m]; } catch {
      throw new Error(`${name} rpcImpl.${m} must be readable; value not echoed`);
    }
    if (fn === undefined && !required.includes(m)) continue;
    if (typeof fn !== "function")
      throw new Error(`${name} rpcImpl.${m} must be a function`);
    out[m] = fn.bind(rpcImpl);
  }
  return out;
}

/** Fee-payer snapshot: {publicKey:"x"} passed a healthy maintain
 *  and crashed unnamed only when a tx came due; a publicKey()
 *  returning a seed reached getAccount. Validate shape + G... kind
 *  up front, before any RPC, and hand submit a frozen snapshot. */
function assertSigner(signerKeypair, name) {
  if (!signerKeypair || typeof signerKeypair !== "object")
    throw new Error(`${name} needs signerKeypair (fee payer; anyone may pay)`);
  let publicKey, signDecorated;
  try { ({ publicKey, signDecorated } = signerKeypair); } catch {
    throw new Error(`${name} signerKeypair must be readable; value not echoed`);
  }
  if (typeof publicKey !== "function" || typeof signDecorated !== "function")
    throw new Error(
      `${name} signerKeypair must be a Stellar keypair ` +
      `(publicKey/signDecorated functions)`);
  let pub;
  try { pub = publicKey.call(signerKeypair); } catch {
    throw new Error(
      `${name} signerKeypair.publicKey() must return the fee-payer ` +
      `account; value not echoed`);
  }
  assertAddress(`${name} signerKeypair public key`, pub, ["account"],
    "G... account");
  return { publicKey: () => pub,
    signDecorated: signDecorated.bind(signerKeypair) };
}

function assertSleep(sleepImpl, name) {
  if (sleepImpl === undefined)
    return (ms) => new Promise((r) => setTimeout(r, ms));
  if (typeof sleepImpl !== "function")
    throw new Error(`${name} sleepImpl must be a function`);
  return sleepImpl;
}

function assertLedgerCount(name, v) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new Error(`${name} must be a positive integer number of ledgers, got ${echoSafe(v)}`);
  }
  // extendTo lands in the extendFootprintTtl op's u32 field and
  // liveUntilLedgerSeq is a u32 sequence: past u32max the SDK dies
  // with an XDR path error mid-maintain (after the check pass), and
  // a threshold past u32max marks every entry due forever. Reject
  // named, up front.
  if (v > 0xffffffff) {
    throw new Error(`${name} must fit a u32 ledger count (<= 4294967295), got ${echoSafe(v)}`);
  }
}

export function validateTtlParams(params) {
  // Extra fields are ignored (the keeper passes its whole parseArgs
  // result); a null/string container crashed unnamed and a throwing
  // getter threw the seed.
  if (!params || typeof params !== "object" || Array.isArray(params))
    throw new Error(
      "validateTtlParams argument must be an object with " +
      "thresholdLedgers/extendToLedgers");
  let thresholdLedgers, extendToLedgers;
  try { ({ thresholdLedgers, extendToLedgers } = params); } catch {
    throw new Error("validateTtlParams fields must be readable; value not echoed");
  }
  assertLedgerCount("thresholdLedgers", thresholdLedgers);
  assertLedgerCount("extendToLedgers", extendToLedgers);
  if (extendToLedgers <= thresholdLedgers) {
    throw new Error(
      `extendToLedgers (${extendToLedgers}) must exceed thresholdLedgers ` +
      `(${thresholdLedgers}): extending to at/below the trigger would ` +
      `leave the entry immediately due again`);
  }
}

// ---- ledger keys -----------------------------------------------------------

const persistentKey = (contractId, scKey) =>
  StellarSdk.xdr.LedgerKey.contractData(new StellarSdk.xdr.LedgerKeyContractData({
    contract: StellarSdk.Address.fromString(contractId).toScAddress(),
    key: scKey,
    durability: StellarSdk.xdr.ContractDataDurability.persistent,
  }));

/** DataKey::MerchantCap(merchant) / MerchantWindow(merchant) as the
 *  contract stores them: ScVal vec [symbol, address] (verified
 *  against the contract test snapshots and the live fleet). */
const merchantDataKey = (variant, merchant) => StellarSdk.xdr.ScVal.scvVec([
  StellarSdk.xdr.ScVal.scvSymbol(variant),
  StellarSdk.Address.fromString(merchant).toScVal(),
]);

export function instanceLedgerKey(contractId) {
  assertAddress("contractId", contractId, ["contract"], "C... contract");
  return persistentKey(contractId, StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance());
}
export function merchantCapLedgerKey(contractId, merchant) {
  assertAddress("contractId", contractId, ["contract"], "C... contract");
  assertAddress("merchant", merchant, ["account", "contract"],
    "G.../C... merchant");
  return persistentKey(contractId, merchantDataKey("MerchantCap", merchant));
}
export function merchantWindowLedgerKey(contractId, merchant) {
  assertAddress("contractId", contractId, ["contract"], "C... contract");
  assertAddress("merchant", merchant, ["account", "contract"],
    "G.../C... merchant");
  return persistentKey(contractId, merchantDataKey("MerchantWindow", merchant));
}
/** SEP-41 token Balance(vault) entry in the token contract. */
export function tokenBalanceLedgerKey(tokenContractId, contractId) {
  assertAddress("tokenContractId", tokenContractId, ["contract"],
    "C... contract");
  assertAddress("contractId", contractId, ["contract"], "C... contract");
  return persistentKey(tokenContractId, merchantDataKey("Balance", contractId));
}
export function codeLedgerKey(wasmHash) {
  const ok = (typeof wasmHash === "string" && /^[0-9a-fA-F]{64}$/.test(wasmHash))
    || (wasmHash instanceof Uint8Array && wasmHash.length === 32);
  if (!ok)
    throw new Error(
      "wasmHash must be a 32-byte hash (64 hex chars or 32 bytes); " +
      "value not echoed");
  const hash = typeof wasmHash === "string"
    ? Buffer.from(wasmHash, "hex") : wasmHash;
  return StellarSdk.xdr.LedgerKey.contractCode(
    new StellarSdk.xdr.LedgerKeyContractCode({ hash }));
}

const keyId = (ledgerKey) => ledgerKey.toXDR("base64");

// ---- pure assessment ---------------------------------------------------------

/** Classify tracked entries against the latest ledger. Pure: entries
 *  are {kind, label, merchant?, liveUntilLedgerSeq|null}; a null
 *  liveUntil means getLedgerEntries returned nothing for the key.
 *  Status: "ok" | "due" (remaining <= threshold) |
 *  "archived-or-absent" (critical entry missing) | "absent"
 *  (merchant entry missing — legitimately never created). */
export function assessTtl(entries, { latestLedger, thresholdLedgers } = {}) {
  assertLedgerCount("thresholdLedgers", thresholdLedgers);
  if (!isU32Ledger(latestLedger)) {
    throw new Error(
      "latestLedger must be a u32 ledger sequence " +
      `(0..4294967295), got ${typeof latestLedger}`);
  }
  // Snapshot known fields (2026-12-25 probe): a seed kind/label
  // echoed whole in refusals, unknown extra fields rode the
  // assessed entry into reports, holes/null crashed unnamed.
  entries = snapList(entries, "assessTtl entries", MAX_REPORT_ENTRIES);
  if (!entries)
    throw new Error("assessTtl entries must be an array of entry objects");
  return guardJsonTree(entries.map((e, i) => {
    if (!e || typeof e !== "object" || Array.isArray(e))
      throw new Error("assessTtl entries must be an array of entry objects");
    let kind, label, merchant, liveUntilLedgerSeq, ledgerKey;
    try {
      ({ kind, label, merchant, liveUntilLedgerSeq, ledgerKey } = e);
    } catch {
      throw new Error("assessTtl entry must be a readable entry object");
    }
    if (!KNOWN_KINDS.has(kind)) {
      throw new Error(
        "unknown TTL entry kind must be one of " +
        "instance|code|tokenBalance|merchantCap|merchantWindow: a " +
        "typo'd critical kind must not assess as a legitimately " +
        "absent merchant; value not echoed");
    }
    const base = { kind,
      ...(label !== undefined ? { label: echoArg(label) } : {}),
      ...(merchant !== undefined ? { merchant: echoArg(merchant) } : {}),
      liveUntilLedgerSeq: liveUntilLedgerSeq ?? null,
      ...(ledgerKey !== undefined ? { ledgerKey } : {}) };
    if (liveUntilLedgerSeq == null) {
      return { ...base, remainingLedgers: null,
        status: CRITICAL_KINDS.has(kind) ? "archived-or-absent" : "absent" };
    }
    // Bare subtraction reinterpreted type-confused RPC values:
    // "garbage"/{} -> NaN remaining -> "ok" healthy, numeric-string/
    // vec/Infinity/float/past-u32 -> a real-looking ok. A present
    // entry's liveUntil is a u32 sequence or it is malformed.
    if (!isU32Ledger(liveUntilLedgerSeq)) {
      throw new Error(
        `liveUntilLedgerSeq for ${echoArg(label ?? kind)} must be a u32 ` +
        `ledger sequence (0..4294967295), got ${typeof liveUntilLedgerSeq}`);
    }
    const remainingLedgers = liveUntilLedgerSeq - latestLedger;
    return { ...base, remainingLedgers,
      status: remainingLedgers <= thresholdLedgers ? "due" : "ok" };
  }));
}

export function summarizeTtl(assessed) {
  assessed = snapList(assessed, "summarizeTtl assessed",
    MAX_REPORT_ENTRIES);
  if (!assessed)
    throw new Error("summarizeTtl assessed must be an array of assessed entries");
  const snapshot = assessed.map((e, i) => {
    if (!e || typeof e !== "object" || Array.isArray(e))
      throw new Error("summarizeTtl assessed must be an array of assessed entries");
    let status, remainingLedgers;
    try { ({ status, remainingLedgers } = e); } catch {
      throw new Error("summarizeTtl entry must be a readable assessed entry");
    }
    if (!KNOWN_STATUSES.has(status)) {
      throw new Error(
        "unknown TTL entry status must be one of " +
        "ok|due|absent|archived-or-absent|malformed: an " +
        "unrecognized status must not summarize as healthy; " +
        "value not echoed");
    }
    // A string remainingLedgers summarized healthy with a null min
    // (2026-12-25 probe); remaining is a signed ledger delta or null.
    if (remainingLedgers !== null && remainingLedgers !== undefined
        && !(Number.isSafeInteger(remainingLedgers)
          && Math.abs(remainingLedgers) <= 0xffffffff))
      throw new Error(
        "remainingLedgers must be an integer ledger delta or null; " +
        "value not echoed");
    return { status, remainingLedgers: remainingLedgers ?? null };
  });
  const count = (st) => snapshot.filter((e) => e.status === st).length;
  const live = snapshot.filter((e) => e.remainingLedgers != null);
  return guardJsonTree({
    ok: count("ok"), due: count("due"), absent: count("absent"),
    archivedOrAbsent: count("archived-or-absent"),
    malformed: count("malformed"),
    minRemainingLedgers: live.length
      ? Math.min(...live.map((e) => e.remainingLedgers)) : null,
    // Healthy = nothing to extend, nothing critical missing, and
    // nothing malformed. Absent merchant entries are fine by design.
    healthy: count("due") === 0 && count("archived-or-absent") === 0
      && count("malformed") === 0,
  });
}

// ---- instance discovery ------------------------------------------------------

/** Allowlist + token + wasm hash out of a contract-instance ledger
 *  entry. Never throws. An absent entry (archived instance) returns
 *  empty discovery with no problems — the instance entry itself is
 *  already tracked archived-or-absent. But a PRESENT instance whose
 *  discovery is incomplete (no Allowlist/Policy item, malformed
 *  values, non-wasm executable, unparseable storage) names each gap
 *  in problems [{area, message}]: the best-effort version dropped
 *  the merchant/token/code entries from tracking and the summary
 *  still read healthy while they archived (probe: empty storage,
 *  missing Allowlist/Policy/executable and a null first storage
 *  item all reported healthy=true hiding due entries; invalid
 *  merchant/token strings crashed unnamed in the SDK). The
 *  constructor always writes Allowlist + Policy, so a present
 *  instance without them is not a recognizable vault instance. */
export function parseInstanceEntry(entry) {
  const out = { merchants: [], token: null, wasmHash: null, problems: [] };
  if (!entry) return guardJsonTree(out);
  const problem = (area, message) => out.problems.push({ area, message });
  const instance = entry?.val?.contractData?.val?.instance;
  if (!instance || typeof instance !== "object") {
    problem("instance",
      "instance entry present but unparseable (no contract instance " +
      "in the ledger entry); allowlist/token/code discovery incomplete");
    return guardJsonTree(out);
  }
  const exec = instance.executable;
  const hash = exec?.value;
  // Type read once and echoed through echoArg: re-reading it in
  // the problem text flipped junk -> seed into the report
  // (2026-12-26 probe); honest type names byte-identical.
  const execType = exec?.type;
  if (execType === "contractExecutableWasm"
      && ((hash instanceof Uint8Array && hash.length === 32)
        || (typeof hash === "string" && /^[0-9a-fA-F]{64}$/.test(hash)))) {
    out.wasmHash = hash;
  } else {
    problem("executable",
      `instance executable is ${execType == null ? "missing"
        : echoArg(execType)}, not a wasm ` +
      "hash; contract code entry untracked");
  }
  const storage = instance.storage;
  if (!Array.isArray(storage)) {
    problem("storage",
      "instance storage is not an array; Allowlist/Policy discovery " +
      "incomplete, merchant/token entries may be untracked");
    return guardJsonTree(out);
  }
  let allowSeen = false, policySeen = false;
  // The contract's unit-variant DataKey encoding is vec[symbol].
  // scValToNative flattens scvString, a bare symbol, vec[string] and
  // vec[symbol,address] to the same "Allowlist"/"Policy" string, so
  // the raw ScVal shape is checked before trusting the variant; a
  // second Allowlist/Policy item must not silently overwrite the
  // first (valid->empty allowlist untracked every merchant entry
  // and still read healthy).
  const isUnitVariantKey = (scKey, variant) =>
    scKey?.type === "scvVec" && Array.isArray(scKey.value)
    && scKey.value.length === 1
    && scKey.value[0]?.type === "scvSymbol"
    && StellarSdk.scValToNative(scKey.value[0]) === variant;
  storage.forEach((item, i) => {
    try {
      const itemKey = item.key, itemVal = item.val;
      const key = StellarSdk.scValToNative(itemKey);
      const variant = Array.isArray(key) ? key[0] : key;
      if (variant === "Allowlist" || variant === "Policy") {
        const area = variant === "Allowlist" ? "allowlist" : "policy";
        const seen = variant === "Allowlist" ? allowSeen : policySeen;
        if (variant === "Allowlist") allowSeen = true; else policySeen = true;
        if (!isUnitVariantKey(itemKey, variant)) {
          problem(area,
            `${variant} storage key is not the contract's ` +
            "vec[symbol] DataKey shape; discovery ambiguous, " +
            (variant === "Allowlist"
              ? "merchant entries untracked"
              : "token-balance entry untracked"));
          return;
        }
        if (seen) {
          problem(area,
            `duplicate ${variant} storage item; the first item is ` +
            "kept and discovery is ambiguous");
          return;
        }
      }
      if (variant === "Allowlist") {
        const list = StellarSdk.scValToNative(itemVal);
        // Elements must be scvAddress, not scvString posing as one:
        // scValToNative returns the same JS string for both.
        const rawElems = itemVal?.type === "scvVec"
          && Array.isArray(itemVal.value) ? itemVal.value : null;
        if (!Array.isArray(list) || !rawElems) {
          problem("allowlist",
            "Allowlist storage value is not an address array; " +
            "merchant entries untracked");
        } else {
          const valid = list.filter((m, j) =>
            rawElems[j]?.type === "scvAddress"
            && typeof m === "string"
            && (StellarSdk.StrKey.isValidEd25519PublicKey(m)
              || StellarSdk.StrKey.isValidContract(m)));
          if (valid.length !== list.length)
            problem("allowlist",
              `Allowlist contains ${list.length - valid.length} ` +
              "entr(ies) that are not valid addresses; those " +
              "merchant entries untracked");
          if (valid.length > MAX_DISCOVERED_MERCHANTS)
            problem("allowlist",
              `Allowlist carries ${valid.length} merchants, past the ` +
              `contract maximum of ${MAX_DISCOVERED_MERCHANTS}; only ` +
              "the first 64 are tracked");
          out.merchants = valid.slice(0, MAX_DISCOVERED_MERCHANTS);
        }
      } else if (variant === "Policy") {
        // A map carrying the token key twice would let
        // scValToNative's last-wins pick the tracked token silently.
        const rawEntries = itemVal?.type === "scvMap"
          && Array.isArray(itemVal.value) ? itemVal.value : null;
        const tokenKeys = rawEntries
          ? rawEntries.filter((e) =>
              StellarSdk.scValToNative(e.key) === "token").length
          : 0;
        const policy = StellarSdk.scValToNative(itemVal);
        if (tokenKeys > 1) {
          problem("policy",
            "Policy storage value carries the token key more than " +
            "once; token-balance entry untracked");
        } else if (typeof policy?.token === "string"
            && StellarSdk.StrKey.isValidContract(policy.token)) {
          out.token = policy.token; // policy is scValToNative plain data
        } else {
          problem("policy",
            "Policy storage value carries no valid token contract " +
            "id; token-balance entry untracked");
        }
      }
    } catch (e) {
      // Per-item, not whole-scan: one bad item must not hide the
      // Allowlist/Policy items after it.
      problem("storage",
        `instance storage item ${i} unparseable (${sanitizeErrorText(e)}); ` +
        "discovery may be incomplete");
    }
  });
  if (!allowSeen)
    problem("allowlist",
      "instance storage has no Allowlist item; merchant entries untracked");
  if (!policySeen)
    problem("policy",
      "instance storage has no Policy item; token-balance entry untracked");
  return guardJsonTree(out);
}

// ---- check -------------------------------------------------------------------

async function fetchEntries(rpcImpl, tracked) {
  // getLedgerEntries omits missing keys; match by XDR, never by index.
  // The RPC answer is untrusted shape-wise: a non-array entries, a
  // null/keyless entry, or a duplicate entry for one key (due first,
  // ok second overwrote the due reading in the key map) must name a
  // problem and break healthy, never crash unnamed or read ok.
  const byKey = new Map();
  const problems = [];
  const labelOf = new Map(tracked.map(
    (t) => [keyId(t.ledgerKey), t.label ?? t.kind ?? "tracked entry"]));
  let latestLedger = null;
  for (let i = 0; i < tracked.length; i += TTL_FOOTPRINT_CHUNK) {
    const chunk = tracked.slice(i, i + TTL_FOOTPRINT_CHUNK);
    // A throwing RPC/getter propagated its message whole (seed /
    // credentialed URL, 2026-12-25 probe); sanitize like every other
    // error surface, and snapshot response/entry fields once.
    let res;
    try {
      res = await rpcImpl.getLedgerEntries(...chunk.map((t) => t.ledgerKey));
    } catch (e) {
      throw new Error(`getLedgerEntries failed: ${sanitizeErrorText(e)}`);
    }
    let resLatest, resEntries;
    try { resLatest = res?.latestLedger; resEntries = res?.entries; }
    catch {
      throw new Error(
        "getLedgerEntries returned a malformed response (unreadable " +
        "latestLedger/entries); value not echoed");
    }
    if (!isU32Ledger(resLatest)) {
      throw new Error(
        "latestLedger from RPC must be a u32 ledger sequence " +
        `(0..4294967295), got ${typeof resLatest}`);
    }
    // Chunks can straddle a ledger close; the largest latest is the
    // conservative reading (smallest remaining) for every entry.
    latestLedger = latestLedger == null
      ? resLatest : Math.max(latestLedger, resLatest);
    if (resEntries != null && !Array.isArray(resEntries)) {
      problems.push("getLedgerEntries returned a non-array entries " +
        "field; ledger entries in that chunk are unread");
      continue;
    }
    for (const rawEntry of resEntries ?? []) {
      let id, entry;
      try {
        if (!rawEntry || typeof rawEntry !== "object")
          throw new Error("no ledger key");
        const { key, liveUntilLedgerSeq, val } = rawEntry;
        if (typeof key?.toXDR !== "function")
          throw new Error("no ledger key");
        id = keyId(key);
        entry = { key, liveUntilLedgerSeq, val };
      } catch {
        problems.push("getLedgerEntries returned a ledger entry " +
          "without a parseable key; that entry is unread");
        continue;
      }
      const prev = byKey.get(id);
      if (prev) {
        problems.push(
          `duplicate ledger entry for ${labelOf.get(id) ?? "a tracked key"}` +
          "; the earliest liveUntilLedgerSeq reading is kept");
        // Keep the first entry (its val drives discovery) with the
        // most conservative liveUntil: the minimum valid reading, or
        // a malformed reading if either side is malformed.
        const a = prev.liveUntilLedgerSeq, b = entry.liveUntilLedgerSeq;
        prev.liveUntilLedgerSeq = isU32Ledger(a) && isU32Ledger(b)
          ? Math.min(a, b) : (isU32Ledger(a) ? b : a);
      } else {
        byKey.set(id, entry);
      }
    }
  }
  return { byKey, latestLedger, problems };
}

/** Read-only TTL report for one vault. Merchants/token are discovered
 *  from the instance storage; pass merchants/tokenContractId to add
 *  entries discovery cannot see (e.g. a merchant removed from the
 *  allowlist whose bucket still matters, or an archived instance).
 *  Returns {contractId, latestLedger, thresholdLedgers,
 *  extendToLedgers, discovered:{merchants,token,problems},
 *  discoveryProblems, entryProblems, entries, summary}.
 *  discoveryProblems are the incomplete-discovery gaps nothing
 *  compensated for; entryProblems are malformed/duplicate ledger
 *  entries (a present entry whose liveUntilLedgerSeq is not a u32
 *  assesses "malformed", never "ok"); any one of either breaks
 *  summary.healthy — untracked/unread entries cannot read healthy.
 *  Explicit merchants/tokenContractId compensate their area (the
 *  caller asserts completeness discovery cannot see, as with an
 *  archived instance); the raw problems stay in discovered.
 *  Each entry: {kind, label, merchant?, liveUntilLedgerSeq,
 *  remainingLedgers, status, ledgerKey} — ledgerKey is the XDR object
 *  maintainVaultTtl puts in footprints; strip it before serializing. */
export async function checkVaultTtl(opts = {}) {
  // Options snapshot+validated before any RPC (2026-12-25 probe):
  // seed/URL/huge ids echoed whole by the SDK, G.../muxed ids tracked
  // the wrong entry, a string merchants list iterated characters,
  // includeTokenBalance:0 / a seed token beside include:false
  // suppressed the policy discovery problem into healthy, and a
  // typo'd option silently dropped its merchants.
  const o = snapshotOpts(opts,
    ["contractId", "merchants", "tokenContractId", "includeTokenBalance",
      "thresholdLedgers", "extendToLedgers", "rpcImpl"], "checkVaultTtl");
  const contractId = o.contractId;
  const thresholdLedgers = o.thresholdLedgers === undefined
    ? DEFAULT_TTL_THRESHOLD_LEDGERS : o.thresholdLedgers;
  const extendToLedgers = o.extendToLedgers === undefined
    ? DEFAULT_TTL_EXTEND_TO_LEDGERS : o.extendToLedgers;
  const tokenContractId = o.tokenContractId === undefined
    ? null : o.tokenContractId;
  const includeTokenBalance = o.includeTokenBalance === undefined
    ? true : o.includeTokenBalance;
  validateTtlParams({ thresholdLedgers, extendToLedgers });
  assertAddress("contractId", contractId, ["contract"], "C... contract");
  if (typeof includeTokenBalance !== "boolean")
    throw new Error("includeTokenBalance must be a boolean");
  // Validated even beside includeTokenBalance:false — a junk token
  // still compensated the policy discovery area into healthy.
  if (tokenContractId !== null)
    assertAddress("tokenContractId", tokenContractId, ["contract"],
      "C... contract");
  // Bounded snapshot before the walk (2026-12-26 spread
  // probe): hasHole ran ahead of the fan-out bound and a
  // Proxy has()/length shape walked forever; the Set spread
  // below only ever sees the validated merchantList.
  const rawMerchants = snapList(
    o.merchants === undefined ? [] : o.merchants,
    "merchants", MAX_EXPLICIT_MERCHANTS);
  if (!rawMerchants) {
    let got = null;
    try {
      const ld = Array.isArray(o.merchants)
        ? Object.getOwnPropertyDescriptor(o.merchants, "length") : null;
      if (ld && "value" in ld && Number.isInteger(ld.value))
        got = ld.value;
    } catch { got = null; }
    if (got !== null && got > MAX_EXPLICIT_MERCHANTS)
      throw new Error(
        `merchants must name at most ${MAX_EXPLICIT_MERCHANTS} explicit ` +
        `merchants (fan-out bound), got ${got}`);
    throw new Error("merchants must be an array of merchant addresses");
  }
  const merchantList = rawMerchants.map((v, i) =>
    assertAddress(`merchants[${i}]`, v,
      ["account", "contract"], "G.../C... merchant"));
  const merchants = [...new Set(merchantList)];
  const rpcImpl = assertRpc(
    o.rpcImpl === undefined
      ? new StellarSdk.rpc.Server(SOROBAN_RPC_URL) : o.rpcImpl,
    ["getLedgerEntries"], "checkVaultTtl");

  const instanceKey = instanceLedgerKey(contractId);
  const first = await fetchEntries(rpcImpl,
    [{ kind: "instance", label: "contract instance", ledgerKey: instanceKey }]);
  const instanceEntry = first.byKey.get(keyId(instanceKey)) ?? null;
  const discovered = parseInstanceEntry(instanceEntry);

  const allMerchants = [...new Set([...discovered.merchants, ...merchants])];
  const token = tokenContractId ?? discovered.token;

  const tracked = [{ kind: "instance", label: "contract instance", ledgerKey: instanceKey }];
  if (discovered.wasmHash) {
    tracked.push({ kind: "code", label: "contract code",
      ledgerKey: codeLedgerKey(discovered.wasmHash) });
  }
  for (const merchant of allMerchants) {
    tracked.push({ kind: "merchantCap", label: `merchant cap ${merchant}`,
      merchant, ledgerKey: merchantCapLedgerKey(contractId, merchant) });
    tracked.push({ kind: "merchantWindow", label: `merchant window ${merchant}`,
      merchant, ledgerKey: merchantWindowLedgerKey(contractId, merchant) });
  }
  if (includeTokenBalance && token) {
    tracked.push({ kind: "tokenBalance", label: "vault token balance",
      ledgerKey: tokenBalanceLedgerKey(token, contractId) });
  }

  const second = await fetchEntries(rpcImpl, tracked);
  const { byKey, latestLedger } = second;
  // The instance key is fetched twice (discovery, then tracked);
  // identical problems from both passes report once.
  const entryProblems = [...new Set([...first.problems, ...second.problems])];
  const entries = tracked.map((t) => {
    const raw = byKey.get(keyId(t.ledgerKey));
    if (raw && !isU32Ledger(raw.liveUntilLedgerSeq)) {
      entryProblems.push(
        `liveUntilLedgerSeq for ${t.label} is not a u32 ledger ` +
        `sequence (got ${typeof raw.liveUntilLedgerSeq}); the entry ` +
        "is present but unreadable, not ok");
      return { ...t, liveUntilLedgerSeq: null,
        remainingLedgers: null, status: "malformed" };
    }
    return assessTtl([{ ...t,
      liveUntilLedgerSeq: raw?.liveUntilLedgerSeq ?? null }],
      { latestLedger, thresholdLedgers })[0];
  });

  const allowlistCompensated = merchants.length > 0;
  const policyCompensated = !includeTokenBalance || tokenContractId != null;
  const discoveryProblems = discovered.problems
    .filter((p) => p.area === "allowlist" ? !allowlistCompensated
      : p.area === "policy" ? !policyCompensated
      : p.area === "storage"
        ? !(allowlistCompensated && policyCompensated)
        : true)
    .map((p) => p.message);
  const summary = summarizeTtl(entries);
  summary.discoveryProblems = discoveryProblems;
  summary.entryProblems = entryProblems;
  if (discoveryProblems.length || entryProblems.length)
    summary.healthy = false;

  return guardJsonTree({
    contractId, latestLedger, thresholdLedgers, extendToLedgers,
    discovered: { merchants: discovered.merchants, token: discovered.token,
      problems: discovered.problems.map((p) => p.message) },
    discoveryProblems, entryProblems,
    entries, summary,
  });
}

/** JSON-safe view of a check/maintain report (drops XDR ledger keys).
 *  Known fields only, snapshot at the boundary (2026-12-25 probe):
 *  the spread version rode every hand-built report/entry field raw
 *  into the keeper JSON line (seed/credentialed URL/ANSI), let a
 *  report override the line's type/mode, and recursed forever on a
 *  cyclic before. Labels/identities go through echoArg, problem/
 *  error text through sanitizeErrorText, typed fields refuse named
 *  with the value never echoed; honest reports byte-identical. */
export function ttlReportJson(report, depth = 0) {
  const bad = (what) => {
    throw new Error(`ttl report ${what} must be the shape checkVaultTtl/` +
      "maintainVaultTtl produce; value not echoed");
  };
  if (!report || typeof report !== "object" || Array.isArray(report)
      || depth > 2)
    bad("argument");
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const intOrNull = (v, what, signed = false) => {
    if (v === null) return null;
    if (!Number.isSafeInteger(v) || Math.abs(v) > 0xffffffff
        || (!signed && v < 0)) bad(what);
    return v;
  };
  const textList = (v, what, clean) => {
    const snap = snapList(v, what, 10_000);
    if (!snap) bad(what);
    return snap.map((x) => {
      if (typeof x !== "string") bad(what);
      return clean(x);
    });
  };
  const entryJson = (e) => {
    if (!isObj(e)) bad("entries");
    let kind, label, merchant, liveUntilLedgerSeq, remainingLedgers, status;
    try {
      ({ kind, label, merchant, liveUntilLedgerSeq, remainingLedgers,
        status } = e);
    } catch { bad("entries"); }
    if (!KNOWN_KINDS.has(kind)) bad("entry kind");
    if (!KNOWN_STATUSES.has(status)) bad("entry status");
    return { kind,
      ...(label !== undefined ? { label: echoArg(label) } : {}),
      ...(merchant !== undefined ? { merchant: echoArg(merchant) } : {}),
      ...(liveUntilLedgerSeq !== undefined
        ? { liveUntilLedgerSeq: intOrNull(liveUntilLedgerSeq,
            "entry liveUntilLedgerSeq") } : {}),
      ...(remainingLedgers !== undefined
        ? { remainingLedgers: intOrNull(remainingLedgers,
            "entry remainingLedgers", true) } : {}),
      status };
  };
  const txJson = (t) => {
    if (!isObj(t)) bad("restored/extended");
    let hash, ledger, entries;
    try { ({ hash, ledger, entries } = t); } catch { bad("restored/extended"); }
    if (typeof hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(hash))
      bad("tx hash");
    return { hash, ledger: intOrNull(ledger, "tx ledger"),
      entries: textList(entries, "tx entries", echoArg) };
  };
  const summaryJson = (v) => {
    if (!isObj(v)) bad("summary");
    const out = {};
    for (const k of ["ok", "due", "absent", "archivedOrAbsent", "malformed",
        "minRemainingLedgers", "healthy", "discoveryProblems",
        "entryProblems"]) {
      let x;
      try { x = v[k]; } catch { bad("summary"); }
      if (x === undefined) continue;
      out[k] = k === "healthy"
        ? (typeof x === "boolean" ? x : bad("summary healthy"))
        : k.endsWith("Problems")
          ? textList(x, `summary ${k}`, sanitizeErrorText)
          : intOrNull(x, `summary ${k}`, k === "minRemainingLedgers");
    }
    return out;
  };
  const out = {};
  for (const k of Object.keys(report)) {
    let v;
    switch (k) {
      case "contractId":
        try { v = report.contractId; } catch { bad("contractId"); }
        out.contractId = echoArg(v); break;
      case "latestLedger": case "thresholdLedgers":
      case "extendToLedgers": case "rounds":
        try { v = report[k]; } catch { bad(k); }
        out[k] = intOrNull(v, k); break;
      case "healthy":
        try { v = report.healthy; } catch { bad("healthy"); }
        if (typeof v !== "boolean") bad("healthy");
        out.healthy = v; break;
      case "discovered": {
        try { v = report.discovered; } catch { bad("discovered"); }
        if (!isObj(v)) bad("discovered");
        let merchants, token, problems;
        try { ({ merchants, token, problems } = v); }
        catch { bad("discovered"); }
        out.discovered = {
          merchants: textList(merchants, "discovered merchants", echoArg),
          token: token === null ? null : echoArg(token),
          problems: textList(problems, "discovered problems",
            sanitizeErrorText) };
        break;
      }
      case "discoveryProblems": case "entryProblems":
        try { v = report[k]; } catch { bad(k); }
        out[k] = textList(v, k, sanitizeErrorText); break;
      case "entries": {
        try { v = report.entries; } catch { bad("entries"); }
        const snap = snapList(v, "entries", MAX_REPORT_ENTRIES);
        if (!snap) bad("entries");
        out.entries = snap.map((e) => entryJson(e));
        break;
      }
      case "summary":
        try { v = report.summary; } catch { bad("summary"); }
        out.summary = summaryJson(v); break;
      case "restored": case "extended": {
        try { v = report[k]; } catch { bad(k); }
        const snap = snapList(v, k, MAX_REPORT_ENTRIES);
        if (!snap) bad(k);
        out[k] = snap.map((t) => txJson(t));
        break;
      }
      case "restoreFailures": {
        try { v = report.restoreFailures; } catch { bad(k); }
        const snap = snapList(v, k, MAX_REPORT_ENTRIES);
        if (!snap) bad(k);
        out.restoreFailures = snap.map((f) => {
          if (!isObj(f)) bad(k);
          let entries, error;
          try { ({ entries, error } = f); } catch { bad(k); }
          return { entries: textList(entries, "restoreFailure entries",
              echoArg),
            error: sanitizeErrorText(error) };
        });
        break;
      }
      case "before": case "after":
        try { v = report[k]; } catch { bad(k); }
        out[k] = ttlReportJson(v, depth + 1); break;
      default:
        break; // unknown fields dropped, never read or rendered
    }
  }
  return guardJsonTree(out);
}

// ---- extend / restore transactions -------------------------------------------

const SUBMIT_RPC_METHODS =
  ["getAccount", "simulateTransaction", "sendTransaction", "getTransaction"];

/** Snapshot a hand-built check report before any tx is built
 *  (2026-12-25 probe): holes and unknown statuses silently dropped
 *  due entries into an empty success, a seed kind still extended, a
 *  merchant archived-or-absent / critical absent combo inverted the
 *  never-restore-merchant rule, duplicate entries double-counted
 *  one footprint key in a single tx, seed/URL/ANSI/huge labels rode
 *  tx results raw, and throwing getters threw the seed. Every entry
 *  validates (a typo anywhere refuses, not just on actionable
 *  rows); labels render through echoArg, honest labels identical. */
function snapshotReport(report, name) {
  if (!report || typeof report !== "object" || Array.isArray(report))
    throw new Error(`${name} report must be an object with entries`);
  let entries, extendToLedgers;
  try { ({ entries, extendToLedgers } = report); } catch {
    throw new Error(`${name} report must be readable; value not echoed`);
  }
  const entriesSnap = snapList(entries, `${name} report entries`,
    MAX_REPORT_ENTRIES);
  if (!entriesSnap) {
    let got = null;
    try {
      const ld = Array.isArray(entries)
        ? Object.getOwnPropertyDescriptor(entries, "length") : null;
      if (ld && "value" in ld && Number.isInteger(ld.value))
        got = ld.value;
    } catch { got = null; }
    if (got !== null && got > MAX_REPORT_ENTRIES)
      throw new Error(
        `${name} report entries must name at most ${MAX_REPORT_ENTRIES} ` +
        `entries (fan-out bound), got ${got}`);
    throw new Error(`${name} report entries must be an array of entry objects`);
  }
  entries = entriesSnap;
  const seenKeys = new Set();
  const snapshot = [];
  for (let i = 0; i < entries.length; i++) {
    let raw;
    try { raw = entries[i]; } catch {
      throw new Error(`${name} report entry must be readable; value not echoed`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error(`${name} report entries must be an array of entry objects`);
    let kind, label, merchant, status, ledgerKey;
    try { ({ kind, label, merchant, status, ledgerKey } = raw); } catch {
      throw new Error(`${name} report entry must be readable; value not echoed`);
    }
    // kind may be omitted in a minimal hand-built report (label/
    // status/ledgerKey carry the action); a present kind must be
    // known — a seed/typo kind still extended before.
    if (kind !== undefined && !KNOWN_KINDS.has(kind))
      throw new Error(
        `${name} report entry kind must be one of ` +
        `instance|code|tokenBalance|merchantCap|merchantWindow; ` +
        `value not echoed`);
    if (!KNOWN_STATUSES.has(status))
      throw new Error(
        `${name} report entry status must be one of ` +
        `ok|due|absent|archived-or-absent|malformed: an unrecognized ` +
        `status must not silently drop a due entry; value not echoed`);
    // checkVaultTtl's combos: only merchant entries are legitimately
    // absent, only critical entries are archived-or-absent (restore
    // never tries a merchant entry — see module header).
    if (status === "absent" && kind !== undefined && CRITICAL_KINDS.has(kind))
      throw new Error(
        `${name} report entry status must not be absent for a ` +
        `critical kind (instance|code|tokenBalance assess ` +
        `archived-or-absent when missing)`);
    if (status === "archived-or-absent" && kind !== undefined
        && !CRITICAL_KINDS.has(kind))
      throw new Error(
        `${name} report entry status must not be archived-or-absent ` +
        `for a merchant kind (merchant entries assess absent when ` +
        `missing and are never restored)`);
    if (typeof label !== "string")
      throw new Error(`${name} report entry label must be a string`);
    if (merchant !== undefined)
      assertAddress(`${name} report entry merchant`, merchant,
        ["account", "contract"], "G.../C... merchant");
    if (ledgerKey !== undefined) {
      if (!(ledgerKey instanceof StellarSdk.xdr.LedgerKey))
        throw new Error(
          `${name} report entry ledgerKey must be a Stellar ledger ` +
          `key (the XDR object checkVaultTtl returns)`);
      let id;
      try { id = keyId(ledgerKey); } catch {
        throw new Error(
          `${name} report entry ledgerKey must be a readable Stellar ` +
          `ledger key; value not echoed`);
      }
      if (seenKeys.has(id))
        throw new Error(
          `duplicate ledger key in ${name} report entries: entries ` +
          `must name each tracked entry once (a duplicate would ` +
          `double-count one footprint key)`);
      seenKeys.add(id);
    }
    snapshot.push({ kind, label: echoArg(label), merchant, status, ledgerKey });
  }
  return { entries: snapshot, extendToLedgers };
}

function snapshotSubmitOpts(opts, name) {
  const o = snapshotOpts(opts, ["signerKeypair", "rpcImpl", "sleepImpl"], name);
  return {
    signerKeypair: assertSigner(o.signerKeypair, name),
    rpcImpl: assertRpc(o.rpcImpl, SUBMIT_RPC_METHODS, name, []),
    sleepImpl: assertSleep(o.sleepImpl, name),
  };
}

async function submitFootprintTx({ rpcImpl, signerKeypair, operation, sorobanData, sleepImpl }) {
  // Method presence refuses named at the point of use (a partial
  // rpcImpl whose simulation fails reports that failure first).
  const needMethod = (m) => {
    if (typeof rpcImpl[m] !== "function")
      throw new Error(`rpcImpl.${m} must be a function to submit a footprint tx`);
  };
  needMethod("getAccount");
  // RPC throws propagated whole (seed/credentialed URL); sanitize
  // like every other error surface. Honest messages keep their text
  // behind a named prefix.
  let account;
  try { account = await rpcImpl.getAccount(signerKeypair.publicKey()); }
  catch (e) { throw new Error(`getAccount failed: ${sanitizeErrorText(e)}`); }
  let tx;
  try {
    tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
      sorobanData,
    }).addOperation(operation).setTimeout(60).build();
  } catch (e) {
    throw new Error(`build footprint tx failed: ${sanitizeErrorText(e)}`);
  }
  needMethod("simulateTransaction");
  let sim;
  try { sim = await rpcImpl.simulateTransaction(tx); }
  catch (e) {
    throw new Error(`simulateTransaction failed: ${sanitizeErrorText(e)}`);
  }
  let simError, simIsError;
  try {
    simIsError = StellarSdk.rpc.Api.isSimulationError(sim);
    if (simIsError) simError = sim.error;
  } catch {
    throw new Error(
      "simulateTransaction returned a malformed response; value not echoed");
  }
  if (simIsError) {
    // An error answer always throws, and only a string sim.error
    // is read — the same discipline as the spend paths'
    // simErrorDenied. Keying on simError !== undefined let
    // {error:undefined} assemble, sign and SEND, and
    // sanitizeErrorText(simError) coerced non-strings (arbitrary
    // toString called, Symbol/array echoed redacted) (2026-12-25
    // probe). An honest string is byte-identical.
    throw new Error(`simulation failed: ${typeof simError === "string"
      ? sanitizeErrorText(simError) : "unknown error"}`);
  }
  // Not-an-error is not success: sim={} assembled, signed and sent
  // (the footprint op never reads result.auth). Same criterion as
  // vault.js assertSimSuccess, inline because vault imports this
  // module: a readable result object plus a transactionData
  // builder, or the malformed response names itself pre-signing.
  let simShapeOk = false;
  try {
    const result = sim.result;
    const transactionData = sim.transactionData;
    simShapeOk = !!result && typeof result === "object"
      && !!transactionData && typeof transactionData === "object"
      && typeof transactionData.build === "function";
  } catch { simShapeOk = false; }
  if (!simShapeOk) {
    throw new Error(
      "simulateTransaction returned a malformed response; value not echoed");
  }
  let prepared, hash;
  try {
    prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
    prepared.sign(signerKeypair);
    hash = Buffer.from(prepared.hash()).toString("hex");
  } catch (e) {
    throw new Error(`assemble/sign footprint tx failed: ${sanitizeErrorText(e)}`);
  }
  needMethod("sendTransaction");
  needMethod("getTransaction");
  let sent, sendError = null;
  try {
    sent = await rpcImpl.sendTransaction(prepared);
  } catch (e) {
    sendError = e; // may have been ingested
    sent = { status: "PENDING" };
  }
  let sentStatus;
  try { sentStatus = sent?.status; } catch { sentStatus = "PENDING"; }
  if (sentStatus === "TRY_AGAIN_LATER") {
    // RPC never accepted it: fail fast retryable instead of polling
    // NOT_FOUND for a minute (same contract as vault.invokeContract).
    throw Object.assign(new Error(
      `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was submitted; safe to resubmit: ${hash}`),
      { code: "TRY_AGAIN_LATER", hash, retryable: true });
  }
  if (sentStatus === "ERROR") {
    let detail;
    try { detail = sanitizeErrorText(JSON.stringify(sent)); }
    catch { detail = "unknown error"; }
    throw Object.assign(new Error(`send failed: ${detail}`),
      { code: "SEND_FAILED", hash });
  }
  let lastRpcError = sendError;
  for (let i = 0; i < 30; i++) {
    let status, ledger;
    try {
      const got = await rpcImpl.getTransaction(hash);
      status = got?.status;
      ledger = got?.ledger;
    } catch (e) { lastRpcError = e; } // transient: tx may have landed
    if (status === "SUCCESS") return { hash, ledger };
    if (status === "FAILED") {
      throw Object.assign(new Error(`tx failed: ${hash}`), { code: "TX_FAILED", hash });
    }
    if (i + 1 < 30) {
      // A throwing sleep must not mask the submitted tx's hash.
      try { await sleepImpl(2000); } catch (e) { lastRpcError = e; }
    }
  }
  throw Object.assign(new Error(
    `tx not confirmed in time: ${hash} — check this hash on-chain before retrying`
    + (lastRpcError ? ` (last RPC error: ${sanitizeRpcErrorText(lastRpcError)})` : "")),
    { code: "TX_UNCONFIRMED", hash });
}

const chunked = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += TTL_FOOTPRINT_CHUNK) {
    out.push(list.slice(i, i + TTL_FOOTPRINT_CHUNK));
  }
  return out;
};

/** Extend every due entry in a check report (read-only footprint).
 *  Returns [{hash, ledger, entries:[labels]}] per chunk tx. */
export async function extendDueEntries(report, opts) {
  const { signerKeypair, rpcImpl, sleepImpl } =
    snapshotSubmitOpts(opts, "extendDueEntries");
  const snap = snapshotReport(report, "extendDueEntries");
  assertLedgerCount("extendToLedgers", snap.extendToLedgers);
  const due = snap.entries.filter((e) => e.status === "due");
  for (const e of due) {
    if (e.ledgerKey === undefined)
      throw new Error(
        "extendDueEntries report due entry must carry its ledgerKey " +
        "(the XDR object checkVaultTtl returns)");
  }
  const txs = [];
  for (const chunk of chunked(due)) {
    const r = await submitFootprintTx({
      rpcImpl, signerKeypair, sleepImpl,
      operation: StellarSdk.Operation.extendFootprintTtl(
        { extendTo: snap.extendToLedgers }),
      sorobanData: new StellarSdk.SorobanDataBuilder()
        .setReadOnly(chunk.map((e) => e.ledgerKey)).build(),
    });
    txs.push({ ...r, entries: chunk.map((e) => e.label) });
  }
  return guardJsonTree(txs);
}

/** Restore every archived-or-absent critical entry in a check report
 *  (read-write footprint). A chunk whose simulation fails (entry never
 *  existed / wrong contract id) is reported in failures, not sent,
 *  and does not block other chunks. */
export async function restoreArchivedEntries(report, opts) {
  const { signerKeypair, rpcImpl, sleepImpl } =
    snapshotSubmitOpts(opts, "restoreArchivedEntries");
  const snap = snapshotReport(report, "restoreArchivedEntries");
  const archived = snap.entries.filter((e) => e.status === "archived-or-absent");
  for (const e of archived) {
    if (e.ledgerKey === undefined)
      throw new Error(
        "restoreArchivedEntries report archived-or-absent entry must " +
        "carry its ledgerKey (the XDR object checkVaultTtl returns)");
  }
  const txs = [], failures = [];
  for (const chunk of chunked(archived)) {
    try {
      const r = await submitFootprintTx({
        rpcImpl, signerKeypair, sleepImpl,
        operation: StellarSdk.Operation.restoreFootprint(),
        sorobanData: new StellarSdk.SorobanDataBuilder()
          .setReadWrite(chunk.map((e) => e.ledgerKey)).build(),
      });
      txs.push({ ...r, entries: chunk.map((e) => e.label) });
    } catch (e) {
      failures.push({ entries: chunk.map((x) => x.label), error: sanitizeErrorText(e) });
    }
  }
  return guardJsonTree({ txs, failures });
}

/** Full keeper pass: check -> restore archived -> extend due ->
 *  re-check, up to maxRounds (restoring the instance can reveal the
 *  code entry, which may itself need restore/extend). Stops early
 *  when healthy or when a round makes no progress (restore failures
 *  are surfaced, not retried forever). Returns {contractId, healthy,
 *  rounds, restored:[txs], extended:[txs], restoreFailures, before,
 *  after}. Throws only on RPC/extend failure — an unhealthy-but-
 *  reported vault is a result, not an exception, so cron can alert
 *  on healthy:false. */
export async function maintainVaultTtl(opts = {}) {
  const o = snapshotOpts(opts,
    ["contractId", "signerKeypair", "maxRounds", "sleepImpl", "merchants",
      "tokenContractId", "includeTokenBalance", "thresholdLedgers",
      "extendToLedgers", "rpcImpl"], "maintainVaultTtl");
  const signerKeypair = assertSigner(o.signerKeypair, "maintainVaultTtl");
  const maxRounds = o.maxRounds === undefined ? 3 : o.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error(`maxRounds must be a positive integer, got ${echoSafe(maxRounds)}`);
  }
  if (maxRounds > MAX_MAINTAIN_ROUNDS) {
    throw new Error(
      `maxRounds must be at most ${MAX_MAINTAIN_ROUNDS} ` +
      `(fee-spending round bound), got ${maxRounds}`);
  }
  const sleepImpl = assertSleep(o.sleepImpl, "maintainVaultTtl");
  const rpcImpl = assertRpc(
    o.rpcImpl === undefined
      ? new StellarSdk.rpc.Server(SOROBAN_RPC_URL) : o.rpcImpl,
    ["getLedgerEntries", ...SUBMIT_RPC_METHODS], "maintainVaultTtl",
    ["getLedgerEntries"]); // submit methods refuse named in
  // extend/restore when a tx actually comes due
  // checkVaultTtl re-validates contract/merchants/token/include and
  // thresholds before its first RPC; signer/sleep/rpc/maxRounds and
  // unknown options already refused above, also before any RPC.
  const checkOpts = {
    contractId: o.contractId, merchants: o.merchants,
    tokenContractId: o.tokenContractId,
    includeTokenBalance: o.includeTokenBalance,
    thresholdLedgers: o.thresholdLedgers,
    extendToLedgers: o.extendToLedgers, rpcImpl,
  };

  const before = await checkVaultTtl(checkOpts);
  let report = before;
  const restored = [], extended = [], restoreFailures = [];
  let rounds = 0;
  while (!report.summary.healthy && rounds < maxRounds) {
    rounds++;
    const r = await restoreArchivedEntries(report, { signerKeypair, rpcImpl, sleepImpl });
    restored.push(...r.txs);
    restoreFailures.push(...r.failures);
    // Extend against the pre-restore report: due entries are live by
    // definition, restore only touched missing ones.
    const x = await extendDueEntries(report, { signerKeypair, rpcImpl, sleepImpl });
    extended.push(...x);
    if (r.txs.length === 0 && x.length === 0) break; // no progress possible
    report = await checkVaultTtl(checkOpts);
  }
  return guardJsonTree({
    contractId: o.contractId, healthy: report.summary.healthy, rounds,
    restored, extended, restoreFailures, before, after: report,
  });
}
