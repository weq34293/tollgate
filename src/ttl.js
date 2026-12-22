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

function assertLedgerCount(name, v) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new Error(`${name} must be a positive integer number of ledgers, got ${v}`);
  }
  // extendTo lands in the extendFootprintTtl op's u32 field and
  // liveUntilLedgerSeq is a u32 sequence: past u32max the SDK dies
  // with an XDR path error mid-maintain (after the check pass), and
  // a threshold past u32max marks every entry due forever. Reject
  // named, up front.
  if (v > 0xffffffff) {
    throw new Error(`${name} must fit a u32 ledger count (<= 4294967295), got ${v}`);
  }
}

export function validateTtlParams({ thresholdLedgers, extendToLedgers }) {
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
  return persistentKey(contractId, StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance());
}
export function merchantCapLedgerKey(contractId, merchant) {
  return persistentKey(contractId, merchantDataKey("MerchantCap", merchant));
}
export function merchantWindowLedgerKey(contractId, merchant) {
  return persistentKey(contractId, merchantDataKey("MerchantWindow", merchant));
}
/** SEP-41 token Balance(vault) entry in the token contract. */
export function tokenBalanceLedgerKey(tokenContractId, contractId) {
  return persistentKey(tokenContractId, merchantDataKey("Balance", contractId));
}
export function codeLedgerKey(wasmHash) {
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
export function assessTtl(entries, { latestLedger, thresholdLedgers }) {
  assertLedgerCount("thresholdLedgers", thresholdLedgers);
  if (!Number.isInteger(latestLedger) || latestLedger < 0) {
    throw new Error(`latestLedger must be a non-negative integer, got ${latestLedger}`);
  }
  return entries.map((e) => {
    if (e.liveUntilLedgerSeq == null) {
      return { ...e, remainingLedgers: null,
        status: CRITICAL_KINDS.has(e.kind) ? "archived-or-absent" : "absent" };
    }
    const remainingLedgers = e.liveUntilLedgerSeq - latestLedger;
    return { ...e, remainingLedgers,
      status: remainingLedgers <= thresholdLedgers ? "due" : "ok" };
  });
}

export function summarizeTtl(assessed) {
  const count = (s) => assessed.filter((e) => e.status === s).length;
  const live = assessed.filter((e) => e.remainingLedgers != null);
  return {
    ok: count("ok"), due: count("due"), absent: count("absent"),
    archivedOrAbsent: count("archived-or-absent"),
    minRemainingLedgers: live.length
      ? Math.min(...live.map((e) => e.remainingLedgers)) : null,
    // Healthy = nothing to extend and nothing critical missing.
    // Absent merchant entries are fine by design.
    healthy: count("due") === 0 && count("archived-or-absent") === 0,
  };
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
  if (!entry) return out;
  const problem = (area, message) => out.problems.push({ area, message });
  const instance = entry?.val?.contractData?.val?.instance;
  if (!instance || typeof instance !== "object") {
    problem("instance",
      "instance entry present but unparseable (no contract instance " +
      "in the ledger entry); allowlist/token/code discovery incomplete");
    return out;
  }
  const exec = instance.executable;
  const hash = exec?.value;
  if (exec?.type === "contractExecutableWasm"
      && ((hash instanceof Uint8Array && hash.length === 32)
        || (typeof hash === "string" && /^[0-9a-fA-F]{64}$/.test(hash)))) {
    out.wasmHash = hash;
  } else {
    problem("executable",
      `instance executable is ${exec?.type ?? "missing"}, not a wasm ` +
      "hash; contract code entry untracked");
  }
  if (!Array.isArray(instance.storage)) {
    problem("storage",
      "instance storage is not an array; Allowlist/Policy discovery " +
      "incomplete, merchant/token entries may be untracked");
    return out;
  }
  let allowSeen = false, policySeen = false;
  instance.storage.forEach((item, i) => {
    try {
      const key = StellarSdk.scValToNative(item.key);
      const variant = Array.isArray(key) ? key[0] : key;
      if (variant === "Allowlist") {
        allowSeen = true;
        const list = StellarSdk.scValToNative(item.val);
        if (!Array.isArray(list)) {
          problem("allowlist",
            "Allowlist storage value is not an address array; " +
            "merchant entries untracked");
        } else {
          const valid = list.filter((m) => typeof m === "string"
            && (StellarSdk.StrKey.isValidEd25519PublicKey(m)
              || StellarSdk.StrKey.isValidContract(m)));
          if (valid.length !== list.length)
            problem("allowlist",
              `Allowlist contains ${list.length - valid.length} ` +
              "entr(ies) that are not valid addresses; those " +
              "merchant entries untracked");
          out.merchants = valid;
        }
      } else if (variant === "Policy") {
        policySeen = true;
        const policy = StellarSdk.scValToNative(item.val);
        if (typeof policy?.token === "string"
            && StellarSdk.StrKey.isValidContract(policy.token)) {
          out.token = policy.token;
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
        `instance storage item ${i} unparseable (${e?.message ?? e}); ` +
        "discovery may be incomplete");
    }
  });
  if (!allowSeen)
    problem("allowlist",
      "instance storage has no Allowlist item; merchant entries untracked");
  if (!policySeen)
    problem("policy",
      "instance storage has no Policy item; token-balance entry untracked");
  return out;
}

// ---- check -------------------------------------------------------------------

async function fetchEntries(rpcImpl, tracked) {
  // getLedgerEntries omits missing keys; match by XDR, never by index.
  const byKey = new Map();
  let latestLedger = null;
  for (let i = 0; i < tracked.length; i += TTL_FOOTPRINT_CHUNK) {
    const chunk = tracked.slice(i, i + TTL_FOOTPRINT_CHUNK);
    const res = await rpcImpl.getLedgerEntries(...chunk.map((t) => t.ledgerKey));
    latestLedger = res.latestLedger;
    for (const e of res.entries ?? []) byKey.set(keyId(e.key), e);
  }
  return { byKey, latestLedger };
}

/** Read-only TTL report for one vault. Merchants/token are discovered
 *  from the instance storage; pass merchants/tokenContractId to add
 *  entries discovery cannot see (e.g. a merchant removed from the
 *  allowlist whose bucket still matters, or an archived instance).
 *  Returns {contractId, latestLedger, thresholdLedgers,
 *  extendToLedgers, discovered:{merchants,token,problems},
 *  discoveryProblems, entries, summary}. discoveryProblems are the
 *  incomplete-discovery gaps nothing compensated for; any one
 *  breaks summary.healthy — untracked entries cannot read healthy.
 *  Explicit merchants/tokenContractId compensate their area (the
 *  caller asserts completeness discovery cannot see, as with an
 *  archived instance); the raw problems stay in discovered.
 *  Each entry: {kind, label, merchant?, liveUntilLedgerSeq,
 *  remainingLedgers, status, ledgerKey} — ledgerKey is the XDR object
 *  maintainVaultTtl puts in footprints; strip it before serializing. */
export async function checkVaultTtl({
  contractId,
  merchants = [],
  tokenContractId = null,
  includeTokenBalance = true,
  thresholdLedgers = DEFAULT_TTL_THRESHOLD_LEDGERS,
  extendToLedgers = DEFAULT_TTL_EXTEND_TO_LEDGERS,
  rpcImpl = new StellarSdk.rpc.Server(SOROBAN_RPC_URL),
} = {}) {
  validateTtlParams({ thresholdLedgers, extendToLedgers });
  StellarSdk.Address.fromString(contractId); // loud on a malformed id

  const instanceKey = instanceLedgerKey(contractId);
  const first = await fetchEntries(rpcImpl, [{ ledgerKey: instanceKey }]);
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

  const { byKey, latestLedger } = await fetchEntries(rpcImpl, tracked);
  const entries = assessTtl(tracked.map((t) => ({
    ...t,
    liveUntilLedgerSeq: byKey.get(keyId(t.ledgerKey))?.liveUntilLedgerSeq ?? null,
  })), { latestLedger, thresholdLedgers });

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
  if (discoveryProblems.length) summary.healthy = false;

  return {
    contractId, latestLedger, thresholdLedgers, extendToLedgers,
    discovered: { merchants: discovered.merchants, token: discovered.token,
      problems: discovered.problems.map((p) => p.message) },
    discoveryProblems,
    entries, summary,
  };
}

/** JSON-safe view of a check/maintain report (drops XDR ledger keys). */
export function ttlReportJson(report) {
  const strip = ({ ledgerKey, ...rest }) => rest;
  return {
    ...report,
    entries: report.entries?.map(strip),
    ...(report.before ? { before: ttlReportJson(report.before) } : {}),
    ...(report.after ? { after: ttlReportJson(report.after) } : {}),
  };
}

// ---- extend / restore transactions -------------------------------------------

async function submitFootprintTx({ rpcImpl, signerKeypair, operation, sorobanData, sleepImpl }) {
  const account = await rpcImpl.getAccount(signerKeypair.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
    sorobanData,
  }).addOperation(operation).setTimeout(60).build();
  const sim = await rpcImpl.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signerKeypair);
  const hash = Buffer.from(prepared.hash()).toString("hex");
  let sent;
  try {
    sent = await rpcImpl.sendTransaction(prepared);
  } catch (e) {
    sent = { status: "PENDING", hash, sendError: e }; // may have been ingested
  }
  if (sent.status === "TRY_AGAIN_LATER") {
    // RPC never accepted it: fail fast retryable instead of polling
    // NOT_FOUND for a minute (same contract as vault.invokeContract).
    throw Object.assign(new Error(
      `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was submitted; safe to resubmit: ${hash}`),
      { code: "TRY_AGAIN_LATER", hash, retryable: true });
  }
  if (sent.status === "ERROR") {
    throw Object.assign(new Error(`send failed: ${JSON.stringify(sent).slice(0, 400)}`),
      { code: "SEND_FAILED", hash });
  }
  let lastRpcError = sent.sendError ?? null;
  for (let i = 0; i < 30; i++) {
    let got;
    try { got = await rpcImpl.getTransaction(hash); }
    catch (e) { lastRpcError = e; } // transient: tx may have landed
    if (got?.status === "SUCCESS") return { hash, ledger: got.ledger };
    if (got?.status === "FAILED") {
      throw Object.assign(new Error(`tx failed: ${hash}`), { code: "TX_FAILED", hash });
    }
    if (i + 1 < 30) await sleepImpl(2000);
  }
  throw Object.assign(new Error(
    `tx not confirmed in time: ${hash} — check this hash on-chain before retrying`
    + (lastRpcError ? ` (last RPC error: ${lastRpcError.message ?? lastRpcError})` : "")),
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
export async function extendDueEntries(report, {
  signerKeypair, rpcImpl, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const due = report.entries.filter((e) => e.status === "due");
  const txs = [];
  for (const chunk of chunked(due)) {
    const r = await submitFootprintTx({
      rpcImpl, signerKeypair, sleepImpl,
      operation: StellarSdk.Operation.extendFootprintTtl(
        { extendTo: report.extendToLedgers }),
      sorobanData: new StellarSdk.SorobanDataBuilder()
        .setReadOnly(chunk.map((e) => e.ledgerKey)).build(),
    });
    txs.push({ ...r, entries: chunk.map((e) => e.label) });
  }
  return txs;
}

/** Restore every archived-or-absent critical entry in a check report
 *  (read-write footprint). A chunk whose simulation fails (entry never
 *  existed / wrong contract id) is reported in failures, not sent,
 *  and does not block other chunks. */
export async function restoreArchivedEntries(report, {
  signerKeypair, rpcImpl, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const archived = report.entries.filter((e) => e.status === "archived-or-absent");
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
      failures.push({ entries: chunk.map((x) => x.label), error: e.message });
    }
  }
  return { txs, failures };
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
export async function maintainVaultTtl({
  contractId, signerKeypair, maxRounds = 3,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  ...checkOpts
} = {}) {
  if (!signerKeypair?.publicKey) {
    throw new Error("maintainVaultTtl needs signerKeypair (fee payer; anyone may pay)");
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error(`maxRounds must be a positive integer, got ${maxRounds}`);
  }
  const rpcImpl = checkOpts.rpcImpl ?? new StellarSdk.rpc.Server(SOROBAN_RPC_URL);
  const opts = { ...checkOpts, contractId, rpcImpl };

  const before = await checkVaultTtl(opts);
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
    report = await checkVaultTtl(opts);
  }
  return {
    contractId, healthy: report.summary.healthy, rounds,
    restored, extended, restoreFailures, before, after: report,
  };
}
