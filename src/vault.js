// Tollgate policy-vault client: the enforcement layer lives on-chain.
// The agent's key can only call `spend`; the contract holds the money and
// checks the owner's policy before any token moves. Denials come back as
// typed error codes — machine-readable, so an agent can self-correct.
import * as StellarSdk from "@stellar/stellar-sdk";
import { checkVaultTtl, maintainVaultTtl, SOROBAN_RPC_URL } from "./ttl.js";
import { toStroops, fromStroops, I128_MAX } from "./amount.js";
import { checkIntent, validateIntentPolicy } from "./intent.js";
import { checkStrKey, echoArg, sanitizeErrorText, sanitizeRpcErrorText, isNamedError, snapshotObject, snapshotArray, fieldValue, shadowPollution, guardJsonTree, guardFrozenTree, assertTestnetHost } from "./lint.js";

import { standaloneOpts, kindArg, keypairArg as ownerKeypairArg } from "./opts.js";

// Direct-return guard (2026-12-27 probe): result objects handed
// to a library caller stringified through Object.prototype.toJSON
// polluted before or after construction (MCP/dashboard paths
// were already jsonSafeValue-safe). Shadow the result node and
// its denied node — both built here; RPC-owned identity values
// riding inside (returnValue, diagnosticEvents) stay untouched,
// like snapshotArray elements.
function guardResult(r) {
  shadowPollution(r);
  if (r.denied && typeof r.denied === "object")
    shadowPollution(r.denied);
  return r;
}

export { toStroops, fromStroops } from "./amount.js";

export const SOROBAN_RPC = SOROBAN_RPC_URL;
export const rpc = new StellarSdk.rpc.Server(SOROBAN_RPC);

// Bring your own RPC: the default above is the public testnet
// endpoint, which is rate-limited (a fleet index scan takes ~1 min
// against its getEvents limits). An adopter running an agent for
// real points the clients at their own provider instead —
// VaultClient/OwnerClient {rpcUrl} (or {rpcImpl} for a prebuilt
// SDK Server / test double), MCP and the operate tools
// (dashboard/report/notify/ttl-keeper, via the indexer) via
// TOLLGATE_RPC_URL. Before this, rpcUrl was silently ignored by
// both clients and the env var by MCP and every operate tool:
// spends and reads kept going to the public endpoint the operator
// thought they had replaced, the same silently-ignored-config
// failure as a silently ignored guard. Transport rule matches the
// facilitator/webhook rule: https anywhere, plaintext http only to
// a loopback node/mock — a MITM on a plaintext route could fake
// simulations and confirmations for signed spends. Errors never
// echo the URL: provider API keys ride in its path/query.
const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
/** Shared endpoint discipline (Soroban RPC + Horizon): https
 *  anywhere, plaintext http only to a loopback node/mock, no
 *  userinfo/fragment, value never echoed (provider keys ride in
 *  the path/query). `kind` only changes the wording of the
 *  refusal; the rules are identical. Horizon adds one: no query
 *  string, because the base is path-appended (/accounts/…,
 *  /transactions/…) and a ?key=… base would silently break every
 *  scan instead of failing named at startup. Provably
 *  non-testnet hosts refuse too (assertTestnetHost in lint.js,
 *  mirrored in scripts/lib-endpoints.sh). */
function assertEndpointUrl(value, label, kind) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty https ${kind} URL string`);
  }
  const trimmed = value.trim();
  let url;
  try { url = new URL(trimmed); } catch {
    throw new Error(
      `${label} must be a valid https ${kind} URL (value not echoed: ` +
      `provider keys ride in the path${kind === "RPC" ? "/query" : ""})`);
  }
  if (url.username || url.password || url.hash
      || (kind === "Horizon" && url.search)) {
    throw new Error(
      `${label} must not carry userinfo${kind === "Horizon" ? ", a query string," : ""} ` +
      `or a fragment (value not echoed)`);
  }
  if (url.protocol !== "https:"
      && !(url.protocol === "http:" && LOOPBACK_HOST.test(url.hostname))) {
    throw new Error(
      `${label} must be https (http is only allowed for a loopback ` +
      `${kind} node): a plaintext route could fake ` +
      (kind === "RPC"
        ? `simulations and confirmations for signed spends`
        : `the denial history the dashboard and audit export present ` +
          `as on-chain fact`) +
      ` (value not echoed)`);
  }
  assertTestnetHost(url, label);
  return trimmed;
}

/** Validate an rpcUrl, return it trimmed. `label` names the
 *  config surface in errors (rpcUrl / TOLLGATE_RPC_URL). */
export function assertRpcUrl(rpcUrl, label = "rpcUrl") {
  return assertEndpointUrl(rpcUrl, label, "RPC");
}

/** Public testnet Horizon: the denial-history scan's default. */
export const HORIZON_URL = "https://horizon-testnet.stellar.org";

/** Validate a horizonUrl, return it trimmed with trailing
 *  slashes stripped (the base is path-appended, so a trailing
 *  slash would double up). `label` names the config surface in
 *  errors (horizonUrl / TOLLGATE_HORIZON_URL). */
export function assertHorizonUrl(horizonUrl, label = "horizonUrl") {
  return assertEndpointUrl(horizonUrl, label, "Horizon")
    .replace(/\/+$/, "");
}

/** {rpcUrl?, rpcImpl?} -> {rpcImpl, rpcUrl|null}: both set is
 *  ambiguous wiring and a malformed rpcImpl is a typo — both fail
 *  named at construction, not mid-spend. Neither set keeps the
 *  public testnet default exactly. */
function resolveRpc({ rpcUrl, rpcImpl } = {},
    methods = ["getAccount", "simulateTransaction",
               "sendTransaction", "getTransaction"]) {
  if (rpcUrl !== undefined && rpcImpl !== undefined) {
    throw new Error(
      "pass rpcUrl or rpcImpl, not both: rpcUrl builds an SDK RPC " +
      "server, rpcImpl is a prebuilt one — refusing to guess which " +
      "endpoint spends should use");
  }
  if (rpcImpl !== undefined) {
    for (const m of methods) {
      if (typeof rpcImpl?.[m] !== "function") {
        throw new Error(
          `rpcImpl must be a Soroban RPC server (missing ${m}()); ` +
          `pass rpcUrl for a plain endpoint URL instead`);
      }
    }
    return { rpcImpl, rpcUrl: null };
  }
  if (rpcUrl !== undefined) {
    const url = assertRpcUrl(rpcUrl);
    return {
      rpcImpl: new StellarSdk.rpc.Server(url,
        url.startsWith("http:") ? { allowHttp: true } : undefined),
      rpcUrl: url,
    };
  }
  return { rpcImpl: rpc, rpcUrl: null };
}

/** Own RPC endpoint from env, validated eagerly: trimmed,
 *  empty-means-unset, https (http loopback only), named
 *  TOLLGATE_RPC_URL, value never echoed. Returns the trimmed URL
 *  or undefined. Shared by MCP and the operate tools so every
 *  entry point applies the same discipline. */
export function rpcUrlFromEnv(env = process.env) {
  const raw = env.TOLLGATE_RPC_URL?.trim() || null;
  if (!raw) return undefined;
  return assertRpcUrl(raw, "TOLLGATE_RPC_URL");
}

/** {rpcImpl, rpcUrl|null} for TOLLGATE_RPC_URL: unset keeps the
 *  public testnet default exactly (rpcUrl null); set builds an
 *  SDK server for the operator's endpoint; junk throws named at
 *  startup instead of being silently ignored while reads keep
 *  going through the public endpoint. */
export function rpcFromEnv(env = process.env) {
  const rpcUrl = rpcUrlFromEnv(env);
  return shadowPollution(rpcUrl === undefined
    ? { rpcImpl: rpc, rpcUrl: null }
    : { rpcImpl: resolveRpc({ rpcUrl }).rpcImpl, rpcUrl });
}

/** Own Horizon endpoint from env, validated eagerly: trimmed,
 *  empty-means-unset, https (http loopback only), named
 *  TOLLGATE_HORIZON_URL, value never echoed. Returns the
 *  normalized URL or undefined. Denial history is the one read
 *  Soroban RPC cannot serve (denied txs emit no events), so it
 *  scans Horizon account history instead — dashboard/report via
 *  the indexer, verify-live's tx checks. Before this the base was
 *  a hardcoded public constant and the env var was silently
 *  ignored: an operator who configured their own Horizon kept
 *  scanning through the public endpoint, the same
 *  silently-ignored-config failure TOLLGATE_RPC_URL had. */
export function horizonUrlFromEnv(env = process.env) {
  const raw = env.TOLLGATE_HORIZON_URL?.trim() || null;
  if (!raw) return undefined;
  return assertHorizonUrl(raw, "TOLLGATE_HORIZON_URL");
}

/** {horizonUrl|null, horizonBase} for TOLLGATE_HORIZON_URL:
 *  unset keeps the public testnet default exactly (horizonUrl
 *  null, base HORIZON_URL); junk throws named at startup instead
 *  of being silently ignored while denial history keeps scanning
 *  the public endpoint. Callers log only the class (own/public),
 *  never the URL. */
export function horizonFromEnv(env = process.env) {
  const horizonUrl = horizonUrlFromEnv(env) ?? null;
  return guardJsonTree(
    { horizonUrl, horizonBase: horizonUrl ?? HORIZON_URL });
}

export const DENY_REASONS = guardFrozenTree({
  1: { code: "REVOKED", message: "policy revoked by owner", fix: "stop spending; ask the owner for a new vault (agent rotation cannot un-revoke)" },
  2: { code: "PAUSED", message: "policy paused by owner", fix: "wait for the owner to unpause" },
  3: { code: "EXPIRED", message: "policy expired", fix: "ask the owner to extend or replace the policy" },
  4: { code: "NON_POSITIVE_AMOUNT", message: "amount must be positive", fix: "send a positive amount" },
  5: { code: "PER_TX_CAP_EXCEEDED", message: "amount exceeds per-transaction cap", fix: "split the payment or lower the amount" },
  6: { code: "MERCHANT_NOT_ALLOWED", message: "merchant not on allowlist", fix: "pay an allowlisted merchant or ask the owner to add this one" },
  7: { code: "WINDOW_BUDGET_EXCEEDED", message: "rolling window budget exceeded", fix: "wait for the window to roll or spend less" },
  8: { code: "VELOCITY_EXCEEDED", message: "too many payments in this window", fix: "slow down until the window rolls" },
  9: { code: "INSUFFICIENT_VAULT_BALANCE", message: "vault balance too low", fix: "ask the owner to top up the vault" },
  10: { code: "INVALID_POLICY", message: "invalid policy parameters", fix: "check policy limits" },
  11: { code: "ALLOWLIST_EMPTY", message: "allowlist is empty (default-deny)", fix: "ask the owner to allowlist a merchant first" },
  12: { code: "ALLOWLIST_TOO_LARGE", message: "allowlist exceeds the 64-merchant cap", fix: "remove merchants or split agents across vaults (max 64 per vault)" },
  13: { code: "SELF_DEALING", message: "payee is the agent, owner, vault, or token contract (self-dealing)", fix: "pay an independent allowlisted merchant; the agent can never pay itself or the owner" },
  14: { code: "MERCHANT_CAP_EXCEEDED", message: "merchant sub-budget for this window exceeded", fix: "pay a different merchant, spend less, or wait for the window to roll" },
  15: { code: "APPROVAL_REQUIRED", message: "amount is above the approval threshold: a human must approve this spend", fix: "call requestSpend (request_spend) to queue it for owner approval instead of retrying spend" },
  16: { code: "PENDING_NOT_FOUND", message: "no pending approval request with this id", fix: "check getPending for live request ids (ids are never reused)" },
  17: { code: "PENDING_EXPIRED", message: "pending request expired before approval", fix: "file a fresh requestSpend; the owner can reject the stale one to clean up" },
  18: { code: "APPROVAL_QUEUE_FULL", message: "pending approval queue is full (32)", fix: "wait for the owner to approve or reject queued requests" },
  19: { code: "UNSUPPORTED_AUTH_CONTEXT", message: "native x402 authorization is not exactly one transfer of the policy token out of the vault", fix: "authorize a single transfer(from=vault, to=merchant, amount) on the policy token; allowances, other assets and batched calls are never authorized" },
  20: { code: "UNSUPPORTED_AGENT_KEY", message: "agent is not a plain ed25519 (G) account, so the native x402 signature cannot be verified", fix: "rotate the agent to a G account for native x402 payments, or keep using spend" },
});

/** Owner admin entry points (lib.rs): every state-changing method
 *  that is not a spend path. Typed refusals: deposit/withdraw #4
 *  (withdraw also #9), set_allowlist/add_merchant #13/#12,
 *  update_limits #10, rotate_agent #1/#10, set_merchant_cap
 *  #13/#10. pause/unpause/revoke/remove_merchant return no
 *  Result — their only failures are auth/resource traps with no
 *  typed code, which is exactly the kill-switch-did-not-take case
 *  denial history must still surface (diagnostic-or-unknown,
 *  never an invented code). Internal: not part of the package
 *  entry surface. */
// Read-only Set (2026-12-27 probe): a caller add("spend") /
// delete("pause") retargeted every consumer's admin-method
// classification (dashboard/report/indexer import this same
// set). Still a real Set for has/iteration; mutation throws.
class FrozenSet extends Set {
  constructor(values) {
    super();
    for (const v of values) super.add(v);
  }
  add() { throw new TypeError("OWNER_ADMIN_METHODS is read-only"); }
  delete() { throw new TypeError("OWNER_ADMIN_METHODS is read-only"); }
  clear() { throw new TypeError("OWNER_ADMIN_METHODS is read-only"); }
}
export const OWNER_ADMIN_METHODS = new FrozenSet([
  "deposit", "withdraw", "set_allowlist", "add_merchant",
  "remove_merchant", "update_limits", "rotate_agent", "revoke",
  "pause", "unpause", "set_merchant_cap",
]);

/** Typed denial from RPC error text ("Error(Contract, #n)"), or
 *  null. Internal: the text is untrusted RPC data (sim.error, or
 *  JSON.stringify of the send/get response), so garbage degrades
 *  to null — the caller's sanitized simulation-failed or
 *  hash-carrying SEND_FAILED/TX_FAILED — never a minted denial
 *  or a raw echo. Argument trust (2026-12-25 probe): String(text)
 *  called an arbitrary toString/valueOf (its throw rode a seed
 *  out of the spend path; a Symbol description, an array and a
 *  toString result each minted a typed denial from a non-string;
 *  a null-prototype object threw unnamed), the UNKNOWN branch
 *  echoed the text whole into denied.message (seed/ANSI/bidi/
 *  credentialed URL, 100k chars, even the non-string object
 *  itself as message), and a past-u32 digit string exported as
 *  the errorCode (1e+23; Infinity at 400 digits) shadowing a
 *  later valid code — decodeFailedSpend/extractContractErrorCode
 *  already refuse/skip that shape, since a contract error code
 *  is a u32. Only a string is read, the scan is bounded like
 *  the diagnostics decoder's single-event cap, the first
 *  u32-valid match wins (past-u32 matches are skipped, leading
 *  zeros keep decoding), and the UNKNOWN message goes through
 *  sanitizeErrorText like every other sim/send error surface:
 *  an honest short message is byte-identical, controls/bidi are
 *  stripped, seed/URL shapes redacted, length bounded. */
function parseContractError(text, ...rest) {
  if (rest.length)
    throw new Error(
      "parseContractError takes one argument (the RPC error text); "
      + "extra arguments are not accepted");
  if (typeof text !== "string") return null;
  const scanned = text.length > 262144 ? text.slice(0, 262144) : text;
  for (const m of scanned.matchAll(/Error\(Contract, #(\d+)\)/g)) {
    const digits = m[1].replace(/^0+/, "") || "0";
    if (digits.length > 10) continue;
    const n = Number(digits);
    if (n > 4294967295) continue;
    return DENY_REASONS[n] ? { errorCode: n, ...DENY_REASONS[n] }
      : { errorCode: n, code: "UNKNOWN",
          message: sanitizeErrorText(scanned) };
  }
  return null;
}

/** sim.error read once for the decode + the fallback throw: a
 *  throwing getter degrades to the sanitized unknown error and
 *  a stateful one cannot show the decoder one text and the
 *  throw another (the seed). Returns {denied, text}. */
function simErrorDenied(sim) {
  let text;
  try { text = sim.error; } catch { return { denied: null, text: undefined }; }
  return { denied: parseContractError(text), text };
}

/** Best-effort denial decode on the submission path: the field
 *  getters and JSON.stringify behind each decode are untrusted
 *  RPC shapes (circular/BigInt/toJSON-throwing/getter-throwing
 *  sent/got threw unnamed with the tx hash lost, 2026-12-25
 *  probe), so each decode degrades to null on its own and the
 *  caller reaches the next fallback or the named hash-carrying
 *  throw — same discipline as deniedFromDiagnostics. */
function bestEffortDenied(decode) {
  try { return decode(); } catch { return null; }
}

/** JSON text of an untrusted RPC shape, or undefined when the
 *  pick/serialize throws (circular/BigInt/toJSON/getter): the
 *  parse decode reads undefined as no denial and
 *  sanitizeErrorText names it "unknown error", so the
 *  SEND_FAILED fallback behind the decode cannot re-throw the
 *  same shape unnamed with the hash lost. */
function jsonTextOrUndefined(pick) {
  try { return JSON.stringify(pick()); } catch { return undefined; }
}

/** One field of an untrusted RPC response (sent/got status,
 *  sendError, ledger, returnValue), read once: a throwing getter
 *  rode the seed itself out of submitAndConfirmTx/invokeContract
 *  with the tx hash lost, and a stateful status getter showed
 *  the TRY_AGAIN_LATER and ERROR checks different answers
 *  (2026-12-25 probe). A throwing read is simply unknown — the
 *  caller polls on to TX_UNCONFIRMED carrying the hash, like
 *  ttl.js's sentStatus read — never a hash-less throw. */
function rpcField(obj, field) {
  try { return obj?.[field]; } catch { return undefined; }
}

/** Confirmed-tx ledger, read once and shape-gated: a junk RPC
 *  ledger (seed string, object) rode the success result as fact
 *  (2026-12-26 probe). Honest u32 ledger unchanged; anything
 *  else is unknown (undefined), never echoed. */
function rpcLedger(got) {
  const ledger = rpcField(got, "ledger");
  return Number.isSafeInteger(ledger) && ledger >= 0
    && ledger <= 4294967295 ? ledger : undefined;
}

/** Whether a simulateTransaction answer is an error answer. The
 *  SDK's isSimulationError is `"error" in sim`, which threw
 *  unnamed on a null/primitive sim (indexer readCall,
 *  getMerchantCap/getPending, invoke/checkSpend) and rode a
 *  proxy `has` trap's seed out (2026-12-25 probe). An unreadable
 *  or non-object sim is an error answer with no readable text:
 *  simErrorDenied names it the sanitized unknown error, and
 *  nothing is signed or submitted on it. Internal: shared with
 *  the indexer's readCall, not package entry surface. */
export function isSimError(sim) {
  try {
    return !sim || typeof sim !== "object" || "error" in sim;
  } catch { return true; }
}

/** Native value of a simulation result. A missing result/retval
 *  (or a throwing result/retval read, or a retval scValToNative
 *  chokes on) threw unnamed / rode the seed out of the indexer
 *  readCall and getMerchantCap/getPending (2026-12-25 probe);
 *  it names the malformed shape instead, like the decode*
 *  strict-shape refusals downstream. A primitive retval still
 *  maps to undefined for those decoders to refuse by field name,
 *  and an honest ScVal (void included) is unchanged. Internal:
 *  shared with the indexer's readCall. */
export function simResultNative(sim) {
  let retval;
  try { retval = sim.result?.retval; } catch { retval = undefined; }
  if (retval === undefined || retval === null)
    throw new Error("malformed simulation: result has the wrong shape");
  try { return guardJsonTree(StellarSdk.scValToNative(retval)); }
  catch {
    throw new Error("malformed simulation: result has the wrong shape");
  }
}

/** Success-shape criterion for a simulation about to be assembled
 *  and signed. isSimError only proves "not an error answer": a
 *  garbage success (sim={}, [], {result:{}}) went straight into
 *  assembleTransaction and threw unnamed ("reading 'auth'"), and
 *  a throwing transactionData.build / result.auth getter rode
 *  the seed out raw (2026-12-25 probe). A real success always
 *  carries a result object and a transactionData builder; anything
 *  else names the malformed shape before signing, value not
 *  echoed. The assemble wrap at the call site stays as backstop
 *  for deeper garbage (auth entries of the wrong shape). ttl.js
 *  submitFootprintTx applies the same criterion inline — it
 *  cannot import this module (vault imports ttl). Internal:
 *  shared with the demo scripts via demo-sim.js. */
export function assertSimSuccess(sim) {
  // Returns the snapshot assemble must use: assert and assemble
  // used to read sim.result/transactionData separately, so a
  // flip result swapped the checked auth for unchecked entries
  // between the two (2026-12-26 probe). The snapshot freezes
  // result/transactionData.build/minResourceFee as checked.
  let snap = null;
  try {
    const result = sim.result;
    const transactionData = sim.transactionData;
    const build = transactionData?.build;
    if (!!result && typeof result === "object"
        && !!transactionData && typeof transactionData === "object"
        && typeof build === "function")
      // auth/retval/minResourceFee read explicitly: a
      // non-enumerable throwing auth getter was dropped by the
      // spread and assemble defaulted auth to [] and sent.
      snap = { ...sim, _parsed: sim._parsed,
        minResourceFee: sim.minResourceFee,
        result: { ...result, auth: result.auth,
          retval: result.retval },
        transactionData: { build: build.bind(transactionData) } };
  } catch { snap = null; }
  if (!snap)
    throw new Error(
      "malformed simulation: success response has the wrong shape");
  // Shadow the wrapper nodes built here (snap/result/
  // transactionData); auth/_parsed stay RPC-owned identity.
  shadowPollution(snap);
  shadowPollution(snap.result);
  shadowPollution(snap.transactionData);
  return snap;
}

/** Success evidence for a simulation that is not assembled
 *  (checkSpend): a decodable ScVal retval, read once. sim={} /
 *  {result:{}} answered {ok:true} — a dry-run "safe to spend"
 *  minted from garbage (2026-12-25 probe). simResultNative alone
 *  is not enough here: a primitive retval maps to undefined for
 *  the decode* field refusals downstream, and checkSpend has no
 *  downstream decoder, so the ScVal shape itself is the check. */
export function assertSimRetval(sim) {
  let retval;
  try { retval = sim.result?.retval; } catch { retval = undefined; }
  if (!(retval instanceof StellarSdk.xdr.ScVal))
    throw new Error("malformed simulation: result has the wrong shape");
  try { StellarSdk.scValToNative(retval); }
  catch {
    throw new Error("malformed simulation: result has the wrong shape");
  }
}

/** Exact contract error code from a failed tx's diagnostic events.
 *  result_xdr only says "trapped"; the code lives in the diagnostic
 *  event topics ("error", Error(Contract, #n)) emitted by the vault,
 *  mirrored by host_fn_failed. Accepts base64 XDR strings (raw RPC)
 *  or parsed SDK objects. Prefers the vault's own error event over
 *  the host mirror; returns null if absent. (Lives here so the
 *  submission path and the indexer share one decoder.)
 *
 *  Argument trust (2026-12-25 probe): caller arguments refuse
 *  named like every other entry point — a non-array container
 *  threw unnamed "(diagnosticEvents ?? []) is not iterable", a
 *  single XDR string iterated its characters into a silent null,
 *  an unbounded iterable never returned, a seed/typo/G-address
 *  contractId silently matched nothing (or, null/empty, matched
 *  every vault), and extra arguments were ignored. Junk inside
 *  the diagnostics is untrusted RPC data and is skipped like the
 *  garbage XDR string already was: Number(code) coerced "0x10"
 *  to 16 and true to 1, returned -1/1.5/NaN/past-u32 codes that
 *  shadowed a later valid error (or overwrote the host mirror)
 *  and exported into the audit denialsByCode, a throwing getter
 *  anywhere in an element threw the seed itself, an arbitrary
 *  sym.toString() was called, and a numeric/huge contractId.value
 *  died in raw Buffer wording. A contract error code is a u32
 *  in XDR, so only that shape counts; honest XDR/parsed-object
 *  diagnostics, null/undefined, the no-filter form and code
 *  0/u32-max are unchanged. */
export function extractContractErrorCode(diagnosticEvents, contractId, ...rest) {
  if (rest.length)
    throw new Error(
      "extractContractErrorCode takes two arguments "
      + "(diagnosticEvents, contractId); extra arguments are not accepted");
  if (contractId !== undefined)
    kindArg("extractContractErrorCode", "contractId", contractId,
      "contract", "contract address (C...)");
  if (diagnosticEvents == null) return null;
  if (!Array.isArray(diagnosticEvents))
    throw new Error(
      "extractContractErrorCode argument diagnosticEvents must be an "
      + "array of diagnostic events (base64 XDR strings or parsed SDK "
      + "objects), or null/undefined; value not echoed");
  let length;
  try { length = diagnosticEvents.length; } catch {
    throw new Error(
      "extractContractErrorCode argument diagnosticEvents must be a "
      + "readable array; value not echoed");
  }
  if (length > 10000)
    throw new Error(
      "extractContractErrorCode argument diagnosticEvents must contain "
      + "at most 10000 diagnostic events; value not echoed");
  let hostCode = null;
  for (let i = 0; i < length; i++) {
    let ev;
    try {
      const raw = diagnosticEvents[i];
      if (typeof raw === "string") {
        if (raw.length > 262144) continue;
        ev = StellarSdk.xdr.DiagnosticEvent.fromXDR(raw, "base64");
      } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        ev = raw;
      } else continue;
      const topics = ev.event?.body?.v0?.topics;
      if (!Array.isArray(topics) || topics.length < 2) continue;
      const sym = topics[0]?.sym;
      // Honest sym shapes: SDK XdrString {bytes}, Buffer/string
      // in hand-built objects. Never an arbitrary toString().
      const symBytes = sym instanceof Uint8Array ? sym
        : sym && typeof sym === "object" ? sym.bytes : null;
      const head = symBytes instanceof Uint8Array && symBytes.length <= 32
        ? Buffer.from(symBytes).toString()
        : typeof sym === "string" ? sym
        : typeof topics[0]?.symbol === "string" ? topics[0].symbol
        : null;
      if (head !== "error" && head !== "host_fn_failed") continue;
      const error = topics[1]?.error;
      const code = error?.contractCode ?? error?.contract;
      if (typeof code !== "number" || !Number.isSafeInteger(code)
          || code < 0 || code > 4294967295) continue;
      if (head === "host_fn_failed") { hostCode = code; continue; }
      if (contractId === undefined) return code;
      const cidRaw = ev.event.contractId;
      let cid = null;
      if (typeof cidRaw === "string") cid = cidRaw;
      else if (cidRaw && typeof cidRaw === "object") {
        const value = cidRaw.value;
        // Capture each byte once (2026-12-26 probe): every()
        // checked one byte set and Uint8Array.from re-read
        // another, so flip accessors matched a contract the
        // checked bytes did not name.
        let bytes = null;
        if (value instanceof Uint8Array && value.length === 32)
          bytes = value;
        else if (Array.isArray(value) && value.length === 32) {
          const captured = [];
          for (let i = 0; i < 32; i++) {
            const b = value[i];
            if (!Number.isSafeInteger(b) || b < 0 || b > 255) break;
            captured.push(b);
          }
          if (captured.length === 32)
            bytes = Uint8Array.from(captured);
        }
        if (bytes) cid = StellarSdk.StrKey.encodeContract(Buffer.from(bytes));
      }
      if (cid === contractId) return code;
    } catch { continue; /* malformed element: skipped, never echoed */ }
  }
  return hostCode;
}

function deniedFromDiagnostics(events, contractId) {
  // Diagnostics are best-effort evidence from an untrusted RPC: a
  // junk container refuses named at the public boundary, but on
  // the submission path it must degrade to the parse/SEND_FAILED
  // fallback carrying the tx hash, never a hash-less throw.
  let n;
  try { n = extractContractErrorCode(events, contractId); }
  catch { return null; }
  return n == null ? null
    : DENY_REASONS[n] ? { errorCode: n, ...DENY_REASONS[n] }
    : { errorCode: n, code: "UNKNOWN", message: `contract error #${n}` };
}

/** sendTransaction ERROR carrying tx_bad_seq, in whichever shape
 *  the RPC/SDK handed it back (parsed errorResult XDR object, its
 *  JSON form, or a plain string). */
function isTxBadSeq(sent) {
  // Untrusted shape: a throwing getter / circular / BigInt
  // errorResult must not throw unnamed (hash lost) ahead of the
  // denial decode behind it — it is simply not tx_bad_seq.
  try {
    if (sent?.errorResult?.result?.type === "txBadSeq") return true;
    return /tx_bad_seq|txBadSeq/.test(
      JSON.stringify(sent?.errorResult ?? sent?.errorResultXdr ?? ""));
  } catch { return false; }
}

function submitError(code, hash, message, extra = {}) {
  return Object.assign(new Error(message), { code, hash, ...extra });
}

/** Simulate, sign, submit and confirm one contract call.
 *  Returns {ok:true,hash,ledger,returnValue} or
 *  {ok:false,denied:{errorCode,code,message,fix},hash?} — a policy
 *  denial is a structured answer at every stage, including the
 *  sim/exec race where the tx fails on-chain (decoded from its
 *  diagnostic events, not result_xdr which only says "trapped").
 *  Submission ambiguity is never papered over:
 *   - TRY_AGAIN_LATER: RPC never accepted the tx; throws
 *     {code:"TRY_AGAIN_LATER", retryable:true, hash} immediately
 *     instead of polling NOT_FOUND for a minute. Safe to resubmit.
 *   - DUPLICATE: already submitted; polls that tx to confirmation.
 *   - send transport error: the tx may still have been ingested,
 *     so confirmation continues by the locally computed hash
 *     rather than throwing a hash-less error a caller might retry
 *     into a double spend.
 *   - transient getTransaction errors during polling are tolerated
 *     until the deadline; only then {code:"TX_UNCONFIRMED", hash}
 *     with a check-the-hash-before-retrying warning.
 *   - tx_bad_seq at send (another process/client with the same key
 *     consumed the sequence first): this envelope was never
 *     accepted and will not land, so {code:"TX_BAD_SEQ",
 *     retryable:true, hash} — safe to resubmit a fresh tx.
 *  Same-signer invokes serialize in-process (see the queue below):
 *  two parallel spends from one VaultClient would otherwise both
 *  read the same account sequence, build txs with it, and at most
 *  one could land — the other dying tx_bad_seq despite the policy
 *  allowing both. Different signers still run in parallel.
 *  rpcImpl/sleepImpl/poll budget are injectable for tests. */
export function invokeContract(opts, ...rest) {
  let snap, key;
  try {
    const raw = standaloneOpts("invokeContract", opts,
      ["contractId", "method", "args", "signer", "rpcImpl",
       "sleepImpl", "pollAttempts", "pollIntervalMs"], rest, {
        rpcUrl: "invokeContract takes rpcImpl (a prebuilt RPC " +
          "server), not rpcUrl — rpcUrl belongs on the " +
          "VaultClient/OwnerClient constructors",
        rpcURL: "invokeContract takes rpcImpl (a prebuilt RPC " +
          "server), not rpcURL",
        signerKeypair: "the signing key is signer",
        agentKeypair: "the signing key is signer",
        ownerKeypair: "the signing key is signer",
        contractID: "the vault is contractId",
      });
    snap = {
      contractId: contractIdArg("invokeContract", raw.contractId),
      method: methodArg("invokeContract", raw.method),
      args: argsArg("invokeContract", raw.args),
      signer: signerArg("invokeContract", raw.signer),
      rpcImpl: rpcArg("invokeContract", raw).rpcImpl,
      ...pollArg("invokeContract", raw, 30),
    };
    // Snapshot the validated public key once: getAccount and the
    // queue key use this, never a re-read a stateful signer
    // could turn into a seed after validation.
    key = snap.signer.publicKey();
    if (typeof key !== "string"
        || checkStrKey(key).kind !== "account")
      throw new Error("signer public key changed after validation");
    snap.signerPub = key;
  } catch (e) {
    // Refusals reject, never throw sync: callers chain .catch on
    // the documented promise.
    return Promise.reject(
      isNamedError(e, /^(unknown invokeContract|invokeContract (takes|arguments|argument)|rpcImpl must be|pass rpcUrl or rpcImpl)/) ? e
        : new Error(
          "invokeContract argument signer must be readable; " +
          "value not echoed"));
  }
  opts = snap;
  const prev = signerQueues.get(key) ?? Promise.resolve();
  // Chain on settle either way: one failed invoke must not poison
  // the queue for every later spend from this signer.
  const run = prev.then(
    () => invokeContractOnce(opts),
    () => invokeContractOnce(opts));
  signerQueues.set(key, run);
  const cleanup = () => {
    if (signerQueues.get(key) === run) signerQueues.delete(key);
  };
  run.then(cleanup, cleanup);
  return run;
}

// Per-signer submission queue (in-process only: a second process
// sharing the key can still race the sequence, which is what the
// TX_BAD_SEQ retryable error above is for). The tail promise is
// the only state; entries delete themselves when drained.
const signerQueues = new Map();

async function invokeContractOnce({ contractId, method, args, signer,
    signerPub, rpcImpl, sleepImpl, pollAttempts, pollIntervalMs }) {
  const account = await rpcImpl.getAccount(signerPub);
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await rpcImpl.simulateTransaction(tx);
  if (isSimError(sim)) {
    const { denied, text } = simErrorDenied(sim);
    if (denied) return guardResult({ ok: false, denied });
    throw new Error(`simulation failed: ${sanitizeErrorText(text)}`);
  }
  // Not-an-error is not success: garbage sim shapes name the
  // malformed response before signing (assertSimSuccess), and the
  // assemble wrap is the backstop for deeper garbage (auth of the
  // wrong shape, a throwing auth getter) — sanitized like ttl.js's
  // assemble/sign wrap, never the seed raw, nothing submitted.
  const simSnap = assertSimSuccess(sim);
  let prepared;
  try {
    prepared = StellarSdk.rpc.assembleTransaction(tx, simSnap).build();
  } catch (e) {
    throw new Error(`assemble transaction failed: ${sanitizeErrorText(e)}`);
  }
  prepared.sign(signer);
  const hash = Buffer.from(prepared.hash()).toString("hex");
  let sent;
  try {
    sent = await rpcImpl.sendTransaction(prepared);
  } catch (e) {
    // Transport failure after the bytes left: ingestion is unknown.
    // Poll by hash below; never surface a hash-less throw here.
    sent = { status: "PENDING", hash, sendError: e };
  }
  // Status/sendError are untrusted RPC fields, read once via
  // rpcField: sent=null threw unnamed here and a throwing getter
  // rode the seed out with the hash lost (2026-12-25 probe). An
  // unknown status polls on to TX_UNCONFIRMED carrying the hash.
  const sentStatus = rpcField(sent, "status");
  if (sentStatus === "TRY_AGAIN_LATER") {
    throw submitError("TRY_AGAIN_LATER", hash,
      `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was submitted; safe to resubmit: ${hash}`,
      { retryable: true });
  }
  if (sentStatus === "ERROR") {
    if (isTxBadSeq(sent)) {
      throw submitError("TX_BAD_SEQ", hash,
        `RPC rejected the tx (tx_bad_seq): the signer sequence moved `
        + `before this envelope landed, so it was not accepted and `
        + `will not land; safe to resubmit a fresh tx: ${hash}`,
        { retryable: true });
    }
    const denied = bestEffortDenied(() => deniedFromDiagnostics(
        sent.diagnosticEvents ?? sent.diagnosticEventsXdr, contractId))
      ?? parseContractError(
        jsonTextOrUndefined(() => sent.errorResult ?? sent));
    if (denied) return guardResult({ ok: false, denied, hash });
    throw submitError("SEND_FAILED", hash,
      `send failed: ${sanitizeErrorText(
        jsonTextOrUndefined(() => sent))}`);
  }
  // PENDING or DUPLICATE (or send transport error): confirm by hash.
  let lastRpcError = rpcField(sent, "sendError") ?? null;
  for (let i = 0; i < pollAttempts; i++) {
    let got;
    try {
      got = await rpcImpl.getTransaction(hash);
    } catch (e) {
      lastRpcError = e; // transient RPC failure: tx may have landed
    }
    const gotStatus = rpcField(got, "status");
    if (gotStatus === "SUCCESS") {
      return guardResult({ ok: true, hash, ledger: rpcLedger(got),
        returnValue: rpcField(got, "returnValue") });
    }
    if (gotStatus === "FAILED") {
      const denied = bestEffortDenied(() => deniedFromDiagnostics(
          got.diagnosticEventsXdr ?? got.diagnosticEvents, contractId))
        ?? parseContractError(
          jsonTextOrUndefined(() => got.resultXdr ?? got));
      if (denied) return guardResult({ ok: false, denied, hash });
      throw submitError("TX_FAILED", hash, `tx failed: ${hash}`);
    }
    if (i + 1 < pollAttempts) await sleepImpl(pollIntervalMs);
  }
  throw submitError("TX_UNCONFIRMED", hash,
    `tx not confirmed in time: ${hash} — check this hash on-chain before retrying; `
    + `a blind retry can double-spend if it landed`
    + (lastRpcError ? ` (last RPC error: ${sanitizeRpcErrorText(lastRpcError)})` : ""));
}

/** Sign (when signer given), submit and confirm an already-built tx
 *  envelope — the submission half of invokeContractOnce for callers
 *  that build their own envelope (the native x402 demo's auth-entry
 *  payment). The RPC is untrusted for evidence: confirmation is
 *  only ever SUCCESS/FAILED for the LOCALLY computed hash of the
 *  signed envelope; the hash sendTransaction returns is never
 *  polled or reported (a foreign/junk hash must not mint evidence
 *  for a tx that was not this payment, least of all over a
 *  bring-your-own RPC). TRY_AGAIN_LATER throws {code, retryable,
 *  hash} without polling (nothing was submitted); send ERROR throws
 *  SEND_FAILED with the local hash; a send transport throw or
 *  transient poll errors keep confirming by local hash instead of
 *  surfacing a hash-less error a caller might rerun into a double
 *  settle; unknown send/get statuses never confirm — the poll
 *  budget ends in TX_UNCONFIRMED carrying the hash to check before
 *  retrying. Returns {hash, status, ledger, diagnosticEvents,
 *  diagnosticEventsXdr}. */
export async function submitAndConfirmTx(tx, opts, ...rest) {
  const raw = standaloneOpts("submitAndConfirmTx",
    opts === undefined ? {} : opts,
    ["rpcImpl", "signer", "pollAttempts", "pollIntervalMs",
     "sleepImpl"], rest, {
      rpcUrl: "submitAndConfirmTx takes rpcImpl (a prebuilt RPC " +
        "server), not rpcUrl",
      rpcURL: "submitAndConfirmTx takes rpcImpl (a prebuilt RPC " +
        "server), not rpcURL",
      signerKeypair: "the signing key is signer",
      agentKeypair: "the signing key is signer",
      ownerKeypair: "the signing key is signer",
      contractId: "the envelope is already built; " +
        "submitAndConfirmTx only signs, submits and confirms it",
      method: "the envelope is already built; " +
        "submitAndConfirmTx only signs, submits and confirms it",
      args: "the envelope is already built; " +
        "submitAndConfirmTx only signs, submits and confirms it",
    },
    "two arguments (tx, the options object {rpcImpl, signer, " +
    "pollAttempts, pollIntervalMs, sleepImpl})");
  let signFn, hashFn;
  try {
    if (!tx || typeof tx !== "object"
        || typeof tx.hash !== "function")
      throw new Error("shape");
    signFn = tx.sign;
    hashFn = tx.hash;
  } catch {
    throw new Error(
      "submitAndConfirmTx argument tx must be a built transaction " +
      "envelope (hash()); value not echoed");
  }
  const signer = raw.signer === undefined || raw.signer === null
    ? null : signerArg("submitAndConfirmTx", raw.signer);
  if (signer && typeof signFn !== "function")
    throw new Error(
      "submitAndConfirmTx argument tx.sign must be a function " +
      "when signer is given; value not echoed");
  // Only send/get are needed here; honest two-method test
  // doubles stay valid (resolveRpc's four-method default is
  // for the simulate path).
  const rpcImpl = rpcArg("submitAndConfirmTx", raw,
    ["sendTransaction", "getTransaction"]).rpcImpl;
  const { pollAttempts, pollIntervalMs, sleepImpl } =
    pollArg("submitAndConfirmTx", raw, 45);
  if (signer) {
    try { signFn.call(tx, signer); } catch {
      throw new Error(
        "submitAndConfirmTx argument tx.sign(signer) failed; " +
        "value not echoed — nothing was submitted");
    }
  }
  let hashBytes;
  try { hashBytes = hashFn.call(tx); } catch {
    throw new Error(
      "submitAndConfirmTx argument tx.hash() must be readable; " +
      "value not echoed — nothing was submitted");
  }
  if (!(hashBytes instanceof Uint8Array) || hashBytes.length !== 32)
    throw new Error(
      "submitAndConfirmTx argument tx.hash() must return the " +
      "32-byte envelope hash; value not echoed — nothing was " +
      "submitted");
  const hash = Buffer.from(hashBytes).toString("hex");
  let sent;
  try {
    sent = await rpcImpl.sendTransaction(tx);
  } catch (e) {
    sent = { status: "PENDING", sendError: e };
  }
  // Status/sendError read once via rpcField, like invokeContract:
  // a throwing getter rode the seed out with the hash lost and a
  // stateful one showed each check a different answer
  // (2026-12-25 probe). Unknown status polls on to
  // TX_UNCONFIRMED carrying the hash.
  const sentStatus = rpcField(sent, "status");
  if (sentStatus === "TRY_AGAIN_LATER") {
    throw submitError("TRY_AGAIN_LATER", hash,
      `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was submitted; safe to resubmit: ${hash}`,
      { retryable: true });
  }
  if (sentStatus === "ERROR") {
    // jsonTextOrUndefined, like the invokeContract send-ERROR
    // decode: a circular/BigInt/toJSON-throwing/getter-throwing
    // sent threw unnamed here with the hash lost (or rode the
    // seed out), the rerun-into-double-spend shape.
    throw submitError("SEND_FAILED", hash,
      `send rejected: ${sanitizeErrorText(
        jsonTextOrUndefined(() => sent.errorResult ?? sent))}`);
  }
  let lastRpcError = rpcField(sent, "sendError") ?? null;
  for (let i = 0; i < pollAttempts; i++) {
    let got;
    try {
      got = await rpcImpl.getTransaction(hash);
    } catch (e) {
      lastRpcError = e;
    }
    const gotStatus = rpcField(got, "status");
    if (gotStatus === "SUCCESS" || gotStatus === "FAILED") {
      return shadowPollution({
        hash, status: gotStatus, ledger: rpcLedger(got),
        diagnosticEvents: rpcField(got, "diagnosticEvents"),
        diagnosticEventsXdr: rpcField(got, "diagnosticEventsXdr"),
      });
    }
    if (i + 1 < pollAttempts) await sleepImpl(pollIntervalMs);
  }
  throw submitError("TX_UNCONFIRMED", hash,
    `tx not confirmed in time: ${hash} — check this hash on-chain before retrying; `
    + `a blind retry can double-spend if it landed`
    + (lastRpcError ? ` (last RPC error: ${sanitizeRpcErrorText(lastRpcError)})` : ""));
}

const invoke = invokeContract;

const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const i128 = (v) => StellarSdk.nativeToScVal(BigInt(v), { type: "i128" });

const U32_MAX = 4294967295;
const U64_MAX = 2n ** 64n - 1n;
// Safe echo for a rejected scalar argument (2026-12-25 probe):
// the old show() rendered strings whole (a seed/ANSI/huge u32 or
// request-id value rode the refusal unbounded) and String(v) on
// an object called its toString — a seed return rode the error,
// a throwing valueOf/toString threw the seed itself. Strings go
// through echoArg (seed/URL redaction, termSafe, length cap) and
// stay quoted as before; numbers/booleans/bigints render bounded;
// anything else names its type without coercing it.
const show = (v) => {
  if (typeof v === "string") return JSON.stringify(echoArg(v));
  if (typeof v === "number" || typeof v === "boolean"
      || typeof v === "bigint") return echoArg(String(v));
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  return Array.isArray(v) ? "an array" : `a ${typeof v}`;
};

/** u32 contract argument with the field named: the SDK's raw
 *  "invalid value (-1) for type u32" / BigInt conversion errors do
 *  not say which owner-supplied field was wrong. */
function u32Arg(name, v) {
  if (!Number.isInteger(v) || v < 0 || v > U32_MAX) {
    throw new Error(
      `${name} must be an integer in [0, ${U32_MAX}] (u32 on-chain), got ${show(v)}`);
  }
  return StellarSdk.nativeToScVal(v, { type: "u32" });
}

/** Approval-queue request id (u64 on-chain). Accepts the shapes
 *  getPending returns and callers naturally pass (number, bigint,
 *  digit string); everything else fails named instead of a raw
 *  BigInt/SDK conversion error. */
function requestIdArg(id, name) {
  let v = null;
  if (typeof id === "bigint") v = id;
  else if (typeof id === "number" && Number.isInteger(id)) v = BigInt(id);
  else if (typeof id === "string" && /^\d+$/.test(id)) v = BigInt(id);
  if (v === null || v < 0n || v > U64_MAX) {
    throw new Error(
      `${name ? `${name} argument id` : "id"} must be a non-negative ` +
      `integer request id (u64 on-chain), got ${show(id)}`);
  }
  return StellarSdk.nativeToScVal(v, { type: "u64" });
}

/** OwnerClient write-argument discipline (2026-12-25 probe):
 *  extra arguments were silently ignored on every write method —
 *  an identity object passed trailing was believed to retarget
 *  the write while it landed on this client's vault — address
 *  fields rode the SDK's "Unsupported address type" error whole
 *  (seed/ANSI/huge/credentialed-URL/toString result), and amount
 *  fields leaked a seed-shaped value's 32-char prefix with no
 *  field named. Same recipes as the spend entry points:
 *  checkStrKey kind check, echoArg, sanitizeErrorText. G/M/C
 *  addresses all stay valid (the contract's own #10/#13 rules
 *  decide self-dealing); zero amounts stay the contract's
 *  verdict (#4, cap-clear), never a client throw. */
function noExtraArgs(name, rest, takes) {
  if (rest.length)
    throw new Error(
      `${name} takes ${takes}; extra arguments are not accepted — ` +
      `the vault and owner key are fixed by the OwnerClient ` +
      `constructor, construct a client for that vault instead of ` +
      `retargeting this one per call`);
}

function ownerAmount(name, field, value) {
  try {
    return toStroops(value);
  } catch (e) {
    throw new Error(
      `${name} argument ${field}: ${sanitizeErrorText(e)}`);
  }
}

function ownerAddrString(name, field, value) {
  if (typeof value !== "string" || value === "")
    throw new Error(
      `${name} argument ${field} must be an address string ` +
      `(G.../M.../C...)`);
  const checked = checkStrKey(value);
  if (checked.kind === "secret")
    throw new Error(
      `${name} argument ${field} must be an address ` +
      `(G.../M.../C...), not a secret seed (S...): value not echoed`);
  if (checked.error)
    throw new Error(
      `${name} argument ${field} ${echoArg(value)} is not a valid ` +
      `Stellar address (G.../M.../C...)`);
  return value;
}

const ownerAddr = (name, field, value) =>
  addr(ownerAddrString(name, field, value));

const contractIdArg = (name, v) =>
  kindArg(name, "contractId", v, "contract", "contract address (C...)");
const sourceAccountArg = (name, v) =>
  kindArg(name, "sourceAccount", v, "account", "public key (G...)");

/** resolveRpc with the function named: its own refusals (both
 *  set, junk rpcImpl, credentialed/plaintext rpcUrl) pass
 *  through byte-identical; a throwing rpcImpl method getter
 *  refuses named instead of throwing its seed. */
function rpcArg(name, snap, methods = undefined) {
  try {
    return resolveRpc({ rpcUrl: snap.rpcUrl, rpcImpl: snap.rpcImpl },
      methods);
  } catch (e) {
    if (isNamedError(e, /^(pass rpcUrl or rpcImpl|rpcImpl must be|rpcUrl must)/))
      throw e;
    throw new Error(
      `${name} argument rpcImpl must be readable; value not echoed`);
  }
}

/** invokeContract/submitAndConfirmTx opts discipline
 *  (2026-12-25 probe): both submission entry points
 *  destructured bare — unknown keys (typo'd rpcURL/rpcUrl
 *  believed to route to the operator's RPC while the public
 *  default served, signerKeypair believed to sign) and extra
 *  positional arguments were silently ignored while the call
 *  proceeded, string opts on submit silently took every
 *  default and polled the public RPC, a throwing field getter
 *  threw the seed itself, contractId rode "Invalid contract
 *  ID" whole after a getAccount round-trip, a signer whose
 *  publicKey() returned a seed sent that seed to getAccount,
 *  a seed-string/no-sign/public-only signer failed unnamed
 *  only after simulation, method/args junk died in unnamed
 *  envelope errors, pollAttempts 0/NaN submitted then polled
 *  zero times, a junk pollIntervalMs rode into sleepImpl, a
 *  non-function sleepImpl threw hash-less AFTER send (a blind
 *  retry can double-spend), a junk rpcImpl failed unnamed
 *  mid-flow or masqueraded as a send transport error, submit
 *  accepted a seed-string signer as "signed", and a tx.hash()
 *  returning a seed string minted that seed's bytes as the
 *  evidence hash. Same standaloneOpts snapshot + recipes;
 *  everything validates before any RPC or signing. Poll caps
 *  are generous sanity bounds (honest callers use <=45
 *  attempts at 2 s), not tuning police. */
function signerArg(name, value) {
  const signer = ownerKeypairArg(name, value, "signer");
  let can;
  try {
    can = typeof signer.canSign === "function" ? signer.canSign() : true;
  } catch { can = false; }
  if (!can)
    throw new Error(
      `${name} argument signer must be a signing keypair (secret ` +
      `key available); a public-only keypair cannot sign — ` +
      `value not echoed`);
  return signer;
}

function methodArg(name, value) {
  if (typeof value !== "string"
      || !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(value))
    throw new Error(
      `${name} argument method must be a contract function name ` +
      `(Symbol, at most 32 chars [A-Za-z0-9_]); value not echoed`);
  return value;
}

function argsArg(name, value) {
  if (!Array.isArray(value))
    throw new Error(
      `${name} argument args must be an array of ScVal ` +
      `(build with nativeToScVal/Address.toScVal)`);
  const out = [];
  for (let i = 0; i < value.length; i++) {
    let el, ok;
    try {
      el = value[i];
      ok = !!el && typeof el === "object"
        && typeof el.toXDR === "function";
    } catch { ok = false; }
    if (!ok)
      throw new Error(
        `${name} argument args[${i}] must be an ScVal ` +
        `(build with nativeToScVal/Address.toScVal); ` +
        `value not echoed`);
    out.push(el);
  }
  return out;
}

function pollArg(name, snap, defaultAttempts) {
  const pollAttempts = snap.pollAttempts === undefined
    ? defaultAttempts : snap.pollAttempts;
  if (!Number.isInteger(pollAttempts)
      || pollAttempts < 1 || pollAttempts > 10000)
    throw new Error(
      `${name} argument pollAttempts must be an integer in ` +
      `[1, 10000]; value not echoed`);
  const pollIntervalMs = snap.pollIntervalMs === undefined
    ? 2000 : snap.pollIntervalMs;
  if (typeof pollIntervalMs !== "number"
      || !Number.isFinite(pollIntervalMs)
      || pollIntervalMs < 0 || pollIntervalMs > 600000)
    throw new Error(
      `${name} argument pollIntervalMs must be a finite number ` +
      `in [0, 600000]; value not echoed`);
  const sleepImpl = snap.sleepImpl === undefined
    ? (ms) => new Promise((r) => setTimeout(r, ms)) : snap.sleepImpl;
  if (typeof sleepImpl !== "function")
    throw new Error(
      `${name} argument sleepImpl must be a function ` +
      `(ms) => Promise; value not echoed`);
  return { pollAttempts, pollIntervalMs, sleepImpl };
}

/** Owner rotates the agent key (compromised or routine rotation)
 *  without redeploying or resetting the window budget: the new agent
 *  inherits the old agent's spent/tx counts, and a revoked vault
 *  cannot be resurrected by rotating (#1 REVOKED). Rotating to the
 *  owner, token, or vault is #10 INVALID_POLICY. Returns the same
 *  shape as spend: {ok:true,hash,ledger} or {ok:false,denied:{...}}. */
export async function rotateAgent(opts, ...rest) {
  const snap = standaloneOpts("rotateAgent", opts,
    ["contractId", "ownerKeypair", "newAgent", "rpcUrl", "rpcImpl"], rest);
  return invoke({
    contractId: contractIdArg("rotateAgent", snap.contractId),
    method: "rotate_agent",
    args: [ownerAddr("rotateAgent", "newAgent", snap.newAgent)],
    signer: ownerKeypairArg("rotateAgent", snap.ownerKeypair),
    rpcImpl: rpcArg("rotateAgent", snap).rpcImpl,
  });
}

/** Owner sets (or clears, capXlm "0") one merchant's rolling-window
 *  sub-budget inside the global window budget: no single merchant can
 *  eat the whole window. Spends already made this window count
 *  against a newly set/lowered cap. Cap on the agent/owner/vault/
 *  token is #13 SELF_DEALING. Same return shape as rotateAgent. */
export async function setMerchantCap(opts, ...rest) {
  const snap = standaloneOpts("setMerchantCap", opts,
    ["contractId", "ownerKeypair", "merchant", "capXlm",
     "rpcUrl", "rpcImpl"], rest);
  return invoke({
    contractId: contractIdArg("setMerchantCap", snap.contractId),
    method: "set_merchant_cap",
    args: [ownerAddr("setMerchantCap", "merchant", snap.merchant),
           i128(ownerAmount("setMerchantCap", "capXlm", snap.capXlm))],
    signer: ownerKeypairArg("setMerchantCap", snap.ownerKeypair),
    rpcImpl: rpcArg("setMerchantCap", snap).rpcImpl,
  });
}

/** Strict shape for a simulated i128 amount answer
 *  (get_merchant_cap / vault_balance): scValToNative maps the
 *  contract's honest i128 to a non-negative bigint, so a
 *  type-confused RPC answer is distinguishable — bare BigInt()
 *  silently reinterpreted hex/digit-string, bool, vec[u32] and
 *  u32 answers into a real cap/balance, bool false / vec[] /
 *  negative cap into 0 = "no sub-budget" (the guard vanished,
 *  merchantCapsError null), a past-i128 u128 into a value the
 *  contract cannot hold, and a symbol threw an unnamed
 *  SyntaxError. Refuse named instead; callers ride their
 *  existing error paths (merchantCapsError / named FAIL). A
 *  u64/u128 in range stays accepted (bigint, value-exact). */
export function decodeSimAmount(raw, field) {
  if (typeof raw !== "bigint" || raw < 0n || raw > I128_MAX)
    throw new Error(`malformed simulation: ${field} has the wrong shape`);
  return raw;
}

/** Strict shapes for the simulated policy/window structs
 *  (get_policy / window_state / merchant_window_state /
 *  get_allowlist). The contract structs are i128 amounts, u32
 *  ledgers/counts, bool kill-switches and Address identities, so
 *  scValToNative maps an honest answer to bigint / number /
 *  boolean / StrKey string. Passing the structs through raw let
 *  bare BigInt()/Number() at the consumers silently reinterpret
 *  type-confused RPC XDR into real fact: per_tx_cap hex-string as
 *  a real cap, window_limit bool-false/vec[] as limit 0,
 *  approval_threshold hex "0x0" as no approval tier,
 *  effective_spent bool-false/hex as 0 spent (budgetRemaining
 *  back to the full limit, merchant sub-budget unused), negative
 *  spent inflating budgetRemaining past the limit, a past-i128
 *  u128 limit the contract cannot hold, owner bool / token vec[]
 *  riding into preview and token filters — merchantCapsError
 *  null, dashboard stateMalformed false. Refuse named instead:
 *  malformed policy/window/allowlist throw (the indexer's
 *  stateError partial coverage), a malformed merchant window
 *  rides merchantCapsError with the cap kept. Legacy structs
 *  missing newer optional fields keep their exact defaults
 *  (threshold/max-txs/expires 0, paused/revoked false,
 *  effective_spent = spent). Unknown extra fields drop
 *  (2026-12-26 probe): pass-through rode a seed-shaped extra
 *  value/key, a symbol extra and a toJSON extra into the
 *  returned struct and a caller's stringify, while every
 *  downstream consumer (dashboard, policyFromState, preview)
 *  reads known fields only — the struct return was the
 *  reachable surface. Dropping, not refusing, keeps a newer
 *  contract's added field from darkening the whole state read;
 *  known fields keep their supplied order, so an honest legacy
 *  struct is byte-identical. */
const simStruct = (raw, name) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`malformed simulation: ${name} has the wrong shape`);
  // Snapshot once: the spread pass-through and the field decoders
  // used to read each field separately (a throwing getter rode
  // its seed out of the spread unnamed; 2026-12-26 probe).
  try { return snapshotObject(raw, name); } catch {
    throw new Error(`malformed simulation: ${name} has the wrong shape`);
  }
};
const simAmountField = (raw, name, field, fallback) => {
  const v = raw[field];
  if (v === undefined && fallback !== undefined) return fallback;
  try { return decodeSimAmount(v, field); }
  catch { throw new Error(
    `malformed simulation: ${name}.${field} has the wrong shape`); }
};
const simU32Field = (raw, name, field, { min = 0, fallback } = {}) => {
  const rawValue = raw[field];
  const v = rawValue === undefined ? fallback : rawValue;
  if (typeof v !== "number" || !Number.isSafeInteger(v)
      || v < min || v > 4294967295)
    throw new Error(
      `malformed simulation: ${name}.${field} has the wrong shape`);
  return v;
};
const simBoolField = (raw, name, field) => {
  const rawValue = raw[field];
  const v = rawValue === undefined ? false : rawValue;
  if (typeof v !== "boolean")
    throw new Error(
      `malformed simulation: ${name}.${field} has the wrong shape`);
  return v;
};
const simAddrField = (raw, name, field) => {
  const v = raw[field];
  if (v === undefined) return undefined;
  if (typeof v !== "string"
      || !(StellarSdk.StrKey.isValidEd25519PublicKey(v)
           || StellarSdk.StrKey.isValidContract(v)))
    throw new Error(
      `malformed simulation: ${name}.${field} has the wrong shape`);
  return v;
};
// Rebuild a decoded struct with only its known fields, in the
// order the snapshot carried them (missing known fields append
// in decode order, as the old spread-then-override literal did).
const knownStruct = (snap, decoded) => {
  const out = {};
  for (const key of Reflect.ownKeys(snap))
    if (Object.hasOwn(decoded, key)) out[key] = decoded[key];
  for (const key of Object.keys(decoded))
    if (!Object.hasOwn(out, key)) out[key] = decoded[key];
  return guardJsonTree(out);
};
export function decodePolicyState(raw) {
  const p = simStruct(raw, "policy");
  return knownStruct(p, {
    owner: simAddrField(p, "policy", "owner"),
    agent: simAddrField(p, "policy", "agent"),
    token: simAddrField(p, "policy", "token"),
    per_tx_cap: simAmountField(p, "policy", "per_tx_cap"),
    approval_threshold: simAmountField(p, "policy", "approval_threshold", 0n),
    window_limit: simAmountField(p, "policy", "window_limit"),
    window_ledgers: simU32Field(p, "policy", "window_ledgers", { min: 1 }),
    max_txs_per_window: simU32Field(p, "policy", "max_txs_per_window",
      { fallback: 0 }),
    expires_ledger: simU32Field(p, "policy", "expires_ledger",
      { fallback: 0 }),
    revoked: simBoolField(p, "policy", "revoked"),
    paused: simBoolField(p, "policy", "paused"),
  });
}
export function decodeWindowState(raw) {
  const w = simStruct(raw, "window");
  const spent = simAmountField(w, "window", "spent");
  return knownStruct(w, {
    window_start_ledger: simU32Field(w, "window", "window_start_ledger",
      { fallback: 0 }),
    spent,
    prev_spent: simAmountField(w, "window", "prev_spent", 0n),
    tx_count: simU32Field(w, "window", "tx_count"),
    prev_tx_count: simU32Field(w, "window", "prev_tx_count",
      { fallback: 0 }),
    effective_spent: simAmountField(w, "window", "effective_spent", spent),
  });
}
export function decodeMerchantWindowState(raw) {
  const w = simStruct(raw, "merchant window");
  const spent = simAmountField(w, "merchant window", "spent");
  return knownStruct(w, {
    window_start_ledger: simU32Field(w, "merchant window",
      "window_start_ledger", { fallback: 0 }),
    spent,
    prev_spent: simAmountField(w, "merchant window", "prev_spent", 0n),
    effective_spent: simAmountField(w, "merchant window",
      "effective_spent", spent),
  });
}
export function decodeAllowlist(raw) {
  if (!Array.isArray(raw))
    throw new Error("malformed simulation: allowlist has the wrong shape");
  // Snapshot each element once (2026-12-26 probe): the some()
  // check read one address and the spread returned another (a
  // seed); a hole slipped some() and returned undefined.
  let elements;
  // Bounded snapshot, not bare Array.from (2026-12-26 probe):
  // a sparse length-2e8 allowlist densified hang and a custom
  // iterator substituted the index shape checked below.
  try { elements = snapshotArray(raw, "allowlist"); } catch {
    throw new Error("malformed simulation: allowlist has the wrong shape");
  }
  const out = [];
  for (let i = 0; i < elements.length; i++) {
    const a = elements[i];
    if (typeof a !== "string"
        || !(StellarSdk.StrKey.isValidEd25519PublicKey(a)
             || StellarSdk.StrKey.isValidContract(a)))
      throw new Error("malformed simulation: allowlist has the wrong shape");
    out.push(a);
  }
  return guardJsonTree(out);
}

/** Read a merchant's sub-budget cap via simulation (no signing):
 *  {ok:true, capStroops: BigInt, capXlm: string}; 0 = no cap.
 *  Throws on vaults deployed before merchant caps existed (no such
 *  method) — callers indexing old vaults should catch and treat as
 *  no caps. sourceAccount is any funded public key for the sim tx. */
export async function getMerchantCap(opts, ...rest) {
  const snap = standaloneOpts("getMerchantCap", opts,
    ["contractId", "merchant", "sourceAccount", "rpcUrl", "rpcImpl"],
    rest);
  const contractId = contractIdArg("getMerchantCap", snap.contractId);
  const merchant = ownerAddr("getMerchantCap", "merchant", snap.merchant);
  const sourceAccount =
    sourceAccountArg("getMerchantCap", snap.sourceAccount);
  const server = rpcArg("getMerchantCap", snap).rpcImpl;
  const account = await server.getAccount(sourceAccount);
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call("get_merchant_cap", merchant))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (isSimError(sim)) {
    // sim.error read once and only as a string, like
    // simErrorDenied: sanitizeErrorText(sim.error) rode a
    // throwing getter's seed out and coerced non-strings
    // (arbitrary toString called, Symbol/array echoed redacted).
    const { text } = simErrorDenied(sim);
    throw new Error(`simulation failed: ${sanitizeErrorText(
      typeof text === "string" ? text : undefined)}`);
  }
  const capStroops = decodeSimAmount(simResultNative(sim), "merchant cap");
  return guardJsonTree(
    { ok: true, capStroops, capXlm: fromStroops(capStroops) });
}

/** Owner approves a queued request (approve_spend). The contract
 *  re-validates against current policy/budget at decision time; a
 *  denial (budget eaten, merchant removed, paused, revoked #1,
 *  expired #17, unknown id #16) leaves the request queued. Same
 *  return shape as spend. */
export async function approveSpend(opts, ...rest) {
  const snap = standaloneOpts("approveSpend", opts,
    ["contractId", "ownerKeypair", "id", "rpcUrl", "rpcImpl"], rest);
  return invoke({
    contractId: contractIdArg("approveSpend", snap.contractId),
    method: "approve_spend",
    args: [requestIdArg(snap.id)],
    signer: ownerKeypairArg("approveSpend", snap.ownerKeypair),
    rpcImpl: rpcArg("approveSpend", snap).rpcImpl,
  });
}

/** Owner rejects a queued request (reject_spend): removed, no money
 *  moves. Works while paused/revoked/expired (cleanup). */
export async function rejectSpend(opts, ...rest) {
  const snap = standaloneOpts("rejectSpend", opts,
    ["contractId", "ownerKeypair", "id", "rpcUrl", "rpcImpl"], rest);
  return invoke({
    contractId: contractIdArg("rejectSpend", snap.contractId),
    method: "reject_spend",
    args: [requestIdArg(snap.id)],
    signer: ownerKeypairArg("rejectSpend", snap.ownerKeypair),
    rpcImpl: rpcArg("rejectSpend", snap).rpcImpl,
  });
}

/** Strict shape for a decoded get_pending queue. The contract
 *  returns Vec<PendingRequest> (id u64, to Address, amount i128,
 *  requested/expires u32), so scValToNative maps an honest queue
 *  to bigint / address string / bigint / number / number. A
 *  malformed or compromised RPC can return type-confused XDR
 *  instead, and bare Number()/BigInt() silently reinterpreted it
 *  into a real approval request — amount hex-string/bool/vec as
 *  stroops, id hex-string/bool as another request's id, an id
 *  past the safe-integer range rounded, expires bool/vec[] as 0,
 *  a negative or past-i128 amount, a bool/symbol payee — flowing
 *  into notify/report/dashboard as fact. Refuse named instead:
 *  getPending throws, the indexer's fetchVaultState rides its
 *  existing pendingError partial-coverage path. A u64 in the
 *  i128 slot stays accepted (bigint, value-exact, in range). */
export function decodePendingQueue(raw) {
  const bad = (field) => {
    throw new Error(`malformed pending: ${field} has the wrong shape`);
  };
  if (!Array.isArray(raw)) bad("queue");
  let elements;
  // Bounded snapshot (2026-12-26 probe): sparse/custom-iterator
  // queues hung or substituted the checked index shape.
  try { elements = snapshotArray(raw, "queue"); }
  catch { bad("queue"); }
  return guardJsonTree(elements.map((r) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) bad("request");
    // Fields read once (2026-12-26 probe): id/to/amount/ledgers
    // flipped after their checks and the queue carried a seed
    // payee / NaN id as fact; a throwing field getter names the
    // malformed request instead of riding its seed out.
    let id, to, amount, requested_ledger, expires_ledger;
    try {
      ({ id, to, amount, requested_ledger, expires_ledger } = r);
    } catch { bad("request"); }
    if (typeof id !== "bigint" || id < 0n
        || id > BigInt(Number.MAX_SAFE_INTEGER)) bad("id");
    if (typeof to !== "string"
        || !(StellarSdk.StrKey.isValidEd25519PublicKey(to)
             || StellarSdk.StrKey.isValidContract(to))) bad("to");
    if (typeof amount !== "bigint" || amount < 0n
        || amount > I128_MAX) bad("amount");
    for (const [f, v] of [["requested_ledger", requested_ledger],
        ["expires_ledger", expires_ledger]]) {
      if (typeof v !== "number" || !Number.isSafeInteger(v)
          || v < 0 || v > U32_MAX) bad(f);
    }
    return { id: Number(id), to, amount,
      requestedLedger: requested_ledger,
      expiresLedger: expires_ledger };
  }));
}

/** Strict shape for a confirmed request_spend return value.
 *  The contract returns the new request id as u64, ids start at
 *  1 and only increase, so scValToNative maps an honest answer
 *  to a bigint >= 1. Bare Number() silently reinterpreted a
 *  type-confused getTransaction answer into a real approval id
 *  — hex/digit string, bool true, vec[u32] and u32 as id 7/1,
 *  bool false / vec[] / void / u64 0 as id 0 (never issued), a
 *  negative i128 as id -5, a symbol as NaN, an id past the
 *  safe-integer range rounded onto a different request's id —
 *  handed to the agent/MCP caller as the id to approve/reject
 *  with ok:true; a missing returnValue threw an unnamed
 *  TypeError. Refuse named instead (requestSpend attaches the
 *  confirmed hash: the request may already be queued, so the
 *  caller checks getPending() before any retry). A
 *  wider-integer bigint in range stays accepted (value-exact,
 *  same convention as decodeSimAmount / decodePendingQueue). */
export function decodeRequestId(raw) {
  if (typeof raw !== "bigint" || raw < 1n
      || raw > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(
      "malformed return value: request id has the wrong shape");
  return Number(raw);
}

/** The owner's review queue via simulation (no signing):
 *  [{id, to, amountStroops, amountXlm, requestedLedger,
 *  expiresLedger}], oldest first. Throws on vaults deployed before
 *  approvals existed (no get_pending) — callers indexing old vaults
 *  should catch and treat as an empty queue. */
export async function getPending(opts, ...rest) {
  const snap = standaloneOpts("getPending", opts,
    ["contractId", "sourceAccount", "rpcUrl", "rpcImpl"], rest);
  const contractId = contractIdArg("getPending", snap.contractId);
  const sourceAccount = sourceAccountArg("getPending", snap.sourceAccount);
  const server = rpcArg("getPending", snap).rpcImpl;
  const account = await server.getAccount(sourceAccount);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(contractId).call("get_pending"))
    .setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (isSimError(sim)) {
    // Only a string sim.error is read, like getMerchantCap.
    const { text } = simErrorDenied(sim);
    throw new Error(`simulation failed: ${sanitizeErrorText(
      typeof text === "string" ? text : undefined)}`);
  }
  return guardJsonTree(decodePendingQueue(simResultNative(sim))
    .map((r) => ({ id: r.id, to: r.to, amountStroops: r.amount,
      amountXlm: fromStroops(r.amount),
      requestedLedger: r.requestedLedger,
      expiresLedger: r.expiresLedger })));
}

export class VaultClient {
  /** intentPolicy (optional, src/intent.js): owner-declared purpose
   *  per merchant. When wired, spend/checkSpend/requestSpend bind
   *  each payment to its declared intent before any RPC and return
   *  {ok:false, denied:{code:"INTENT_*",message,fix}} on mismatch.
   *  Malformed policy throws named here, at wiring time. Omit for
   *  the old behavior exactly. */
  constructor(opts, ...rest) {
    // Constructor argument discipline (2026-12-25 probe): bare
    // destructuring silently ignored unknown keys (a typo'd
    // rpcURL believed to route to the operator's RPC while the
    // public default served, a contractID typo constructing a
    // client with no vault, a keypair/ownerKeypair believed to
    // sign) and extra arguments, array/string options built a
    // junk client, a throwing getter threw the seed itself, and
    // contractId/agentKeypair accepted seed/G/missing/junk shapes
    // that only failed later unnamed. Same standaloneOpts
    // snapshot + contractIdArg/ownerKeypairArg/rpcArg recipes as
    // the standalone functions; honest wiring (explicit rpcImpl,
    // rpcUrl, public-only agent, undefined optionals) unchanged.
    const snap = standaloneOpts("VaultClient constructor", opts,
      ["contractId", "agentKeypair", "intentPolicy", "rpcUrl",
       "rpcImpl"], rest, {
        keypair: "the agent key is agentKeypair",
        signerKeypair: "the agent key is agentKeypair",
        ownerKeypair: "the agent key is agentKeypair — an owner " +
          "key here would sign spends as the owner",
      });
    this.contractId =
      contractIdArg("VaultClient constructor", snap.contractId);
    this.agentKeypair = ownerKeypairArg("VaultClient constructor",
      snap.agentKeypair, "agentKeypair");
    if (snap.intentPolicy !== undefined) {
      try {
        validateIntentPolicy(snap.intentPolicy);
      } catch (e) {
        // Honest malformed-policy refusals keep their named
        // bytes; a throwing policy getter must not throw its
        // seed through validation.
        if (isNamedError(e, /^(intent policy|intentPolicy)/))
          throw e;
        throw new Error(
          "VaultClient constructor argument intentPolicy must be " +
          "readable; value not echoed");
      }
    }
    this.intentPolicy = snap.intentPolicy;
    // rpcUrl/rpcImpl: bring your own RPC (see resolveRpc); neither
    // keeps the public testnet default. Validated here, at wiring
    // time, so a plaintext/junk endpoint refuses before any spend.
    ({ rpcImpl: this.rpcImpl, rpcUrl: this.rpcUrl } =
      rpcArg("VaultClient constructor", snap));
  }

  // Argument snapshot shared by the three spend entry points
  // (2026-12-25 probe): bare destructuring silently ignored
  // unknown keys — a contractId/agentKeypair the caller believed
  // retargeted the spend while money moved from this client's
  // vault, a typo'd `amount` surfacing only as a bare missing-
  // amount error — null/undefined threw an unnamed destructure
  // TypeError, and a throwing getter threw the seed itself.
  // intent is snapshotted too: checkIntent reads resourceUrl
  // twice, and the second read (denial message) threw a getter's
  // seed past its own guard. Known fields are read once; unknown
  // keys refuse named (echoArg redacts a seed-shaped key name).
  #spendArgs(opts, name) {
    if (!opts || typeof opts !== "object" || Array.isArray(opts))
      throw new Error(
        `${name} arguments must be an object {to, amountXlm, intent?}`);
    let keys;
    try { keys = Object.keys(opts); } catch {
      throw new Error(
        `${name} arguments must be a readable object; value not echoed`);
    }
    for (const k of keys) {
      if (k === "contractId" || k === "agentKeypair")
        throw new Error(
          `${name} argument ${k} is not accepted: the vault and ` +
          `agent key are fixed by the VaultClient constructor — ` +
          `construct a client for that vault instead of ` +
          `retargeting this one per call`);
      if (!["to", "amountXlm", "intent"].includes(k))
        throw new Error(
          `unknown ${name} argument ${echoArg(k)} (must be one of ` +
          `to|amountXlm|intent); a typo'd argument must not ` +
          `silently drop what it meant to declare`);
    }
    const out = {};
    for (const k of ["to", "amountXlm", "intent"]) {
      try { out[k] = fieldValue(opts, k); } catch {
        throw new Error(
          `${name} argument ${k} must be readable; value not echoed`);
      }
    }
    const intent = out.intent;
    if (intent && typeof intent === "object" && !Array.isArray(intent)) {
      let intentKeys;
      try { intentKeys = Object.keys(intent); } catch {
        throw new Error(
          `${name} argument intent must be a readable object; ` +
          `value not echoed`);
      }
      for (const k of intentKeys)
        if (!["category", "resourceUrl"].includes(k))
          throw new Error(
            `${name} argument intent.${echoArg(k)} is not a known ` +
            `field (known: category, resourceUrl) — refusing to ` +
            `ignore it`);
      const snap = {};
      for (const k of ["category", "resourceUrl"]) {
        try { snap[k] = fieldValue(intent, k); } catch {
          throw new Error(
            `${name} argument intent.${k} must be readable; ` +
            `value not echoed`);
        }
      }
      out.intent = snap;
    }
    return out;
  }

  // Payee/amount shape, validated after the intent gate (a wired
  // policy still answers malformed payments with its typed
  // INTENT_* denial, byte-identical) and before any RPC —
  // checkSpend used to call getAccount first, so a junk payee
  // cost an RPC round-trip and an RPC outage masked the real
  // error. The SDK's Address.fromString echoed a seed-shaped
  // `to` whole (ANSI/huge values unbounded) and toStroops leaked
  // a seed-shaped amount's first 32 chars; checkStrKey/echoArg/
  // sanitizeErrorText are the shared recipes. G/M/C payees all
  // stay valid (muxed and contract merchants spend today).
  // Returns the exact stroops so the amount parses once.
  #spendShape({ to, amountXlm }, name) {
    if (typeof to !== "string" || to === "")
      throw new Error(
        `${name} argument to must be a merchant address string ` +
        `(G.../M.../C...)`);
    const checked = checkStrKey(to);
    if (checked.kind === "secret")
      throw new Error(
        `${name} argument to must be a merchant address ` +
        `(G.../M.../C...), not a secret seed (S...): value not echoed`);
    if (checked.error)
      throw new Error(
        `${name} argument to ${echoArg(to)} is not a valid ` +
        `Stellar address (G.../M.../C...)`);
    try {
      return toStroops(amountXlm);
    } catch (e) {
      throw new Error(
        `${name} argument amountXlm: ${sanitizeErrorText(e)}`);
    }
  }

  // Intent gate shared by the three spend entry points. Returns a
  // denial result or null. Intent declared without a wired policy
  // throws named — never silently ignored.
  #intentGate(to, amountXlm, intent) {
    if (intent !== undefined && this.intentPolicy === undefined)
      throw new Error("intent declared but no intentPolicy wired: " +
        "pass intentPolicy to the VaultClient constructor or drop " +
        "intent — refusing to silently ignore a declared guard");
    if (this.intentPolicy === undefined) return null;
    const verdict = checkIntent(this.intentPolicy,
      { to, amount: amountXlm, intent });
    return verdict.ok ? null
      : guardResult({ ok: false, denied: verdict.denied });
  }

  /** Spend from the vault. Returns {ok:true,hash,ledger} or
   *  {ok:false,denied:{errorCode,code,message,fix}}. Never throws on a
   *  policy denial — denial is a normal, structured answer. */
  async spend(opts) {
    const { to, amountXlm, intent } = this.#spendArgs(opts, "spend");
    const denied = this.#intentGate(to, amountXlm, intent);
    if (denied) return denied;
    const stroops = this.#spendShape({ to, amountXlm }, "spend");
    return invoke({
      contractId: this.contractId,
      method: "spend",
      args: [addr(to), i128(stroops)],
      signer: this.agentKeypair,
      rpcImpl: this.rpcImpl,
    });
  }

  /** Dry-run via check_spend simulation: same denial shape, no money moves. */
  async checkSpend(opts) {
    const { to, amountXlm, intent } = this.#spendArgs(opts, "checkSpend");
    const denied = this.#intentGate(to, amountXlm, intent);
    if (denied) return denied;
    const stroops = this.#spendShape({ to, amountXlm }, "checkSpend");
    const account = await this.rpcImpl.getAccount(this.agentKeypair.publicKey());
    const contract = new StellarSdk.Contract(this.contractId);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(contract.call("check_spend", addr(to), i128(stroops)))
      .setTimeout(60)
      .build();
    const sim = await this.rpcImpl.simulateTransaction(tx);
    if (isSimError(sim)) {
      const { denied, text } = simErrorDenied(sim);
      if (denied) return guardResult({ ok: false, denied });
      throw new Error(`simulation failed: ${sanitizeErrorText(text)}`);
    }
    // Not-an-error is not success: sim={} / {result:{}} answered
    // {ok:true} — a dry-run "safe to spend" minted from garbage
    // (2026-12-25 probe). The success evidence is a decodable
    // ScVal result.retval (void for check_spend).
    assertSimRetval(sim);
    return guardResult({ ok: true });
  }

  /** Queue a large spend for owner approval (request_spend). The
   *  contract validates everything except the threshold up front, so
   *  an unqualified request returns the usual {ok:false,denied}
   *  instead of entering the queue. Success adds requestId. Filing
   *  reserves no budget: approval re-validates at decision time. */
  async requestSpend(opts) {
    const { to, amountXlm, intent } = this.#spendArgs(opts, "requestSpend");
    const denied = this.#intentGate(to, amountXlm, intent);
    if (denied) return denied;
    const stroops = this.#spendShape({ to, amountXlm }, "requestSpend");
    const r = await invoke({
      contractId: this.contractId,
      method: "request_spend",
      args: [addr(to), i128(stroops)],
      signer: this.agentKeypair,
      rpcImpl: this.rpcImpl,
    });
    if (r.ok) {
      try {
        r.requestId = decodeRequestId(
          StellarSdk.scValToNative(r.returnValue));
      } catch {
        // The tx confirmed on-chain, so the request may already
        // be queued: name the hash and the check-before-retry
        // step instead of handing back a reinterpreted id (or
        // an unnamed TypeError a caller might blind-retry into
        // a duplicate queue entry).
        throw submitError("MALFORMED_RETURN_VALUE", r.hash,
          "malformed return value: request id has the wrong shape "
          + `(tx ${r.hash} confirmed on-chain; the request may `
          + "already be queued — check getPending() before "
          + "retrying, a blind retry queues a duplicate)");
      }
    }
    return r;
  }

  /** This vault's pending approval queue (see getPending). */
  async getPending() {
    return getPending({
      contractId: this.contractId,
      sourceAccount: this.agentKeypair.publicKey(),
      rpcImpl: this.rpcImpl,
    });
  }
}

// String-only + echoArg: a non-string hash/id ran its toString
// into the URL (seed return echoed whole) and a seed-shaped
// string rode verbatim (2026-12-26 probe). Honest 64-hex hash /
// C... contract id pass byte-identical.
const explorerArg = (v) =>
  typeof v === "string" ? echoArg(v) : "(value not echoed)";
export const explorerTx = (h) =>
  `https://stellar.expert/explorer/testnet/tx/${explorerArg(h)}`;
export const explorerContract = (id) =>
  `https://stellar.expert/explorer/testnet/contract/${explorerArg(id)}`;

/** Snapshot OwnerClient TTL options at the boundary (2026-12-25
 *  probe): the old trailing {...opts} spread let per-call options
 *  silently replace the client's identity — checkTtl({contractId})
 *  reported on a different vault, maintainTtl({contractId,
 *  signerKeypair}) fee-paid that vault's maintenance with another
 *  key, rpcImpl:undefined discarded the configured RPC for the
 *  public default, null/array options silently meant defaults,
 *  and a throwing option getter threw the seed itself. Identity
 *  (contractId, signerKeypair) is the constructor's and refuses
 *  named; unknown keys refuse named (echoArg redacts a seed-shaped
 *  key name); known fields are read once. An explicit rpcImpl
 *  override stays — it is the documented delegate seam — but
 *  undefined means the client's RPC, never the public default. */
function snapshotTtlOpts(opts, allowed, name) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts))
    throw new Error(`${name} options must be an object`);
  let keys;
  try { keys = Object.keys(opts); } catch {
    throw new Error(`${name} options must be a readable object; value not echoed`);
  }
  for (const k of keys) {
    if (k === "contractId")
      throw new Error(
        `${name} option contractId is not accepted: the vault is ` +
        `fixed by the OwnerClient constructor — construct a client ` +
        `for that vault instead of retargeting this one per call`);
    if (k === "signerKeypair")
      throw new Error(name === "maintainTtl"
        ? `maintainTtl option signerKeypair is not accepted: the ` +
          `owner keypair from the constructor pays the fee — ` +
          `construct a client with that keypair instead`
        : `checkTtl option signerKeypair is not accepted: ` +
          `checkTtl is read-only and signs nothing`);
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

/** Owner-side client: every owner method of the policy vault behind
 *  one object, so owners (and the approval notifier / dashboard) do
 *  not hand-roll invoke() calls. The owner key never spends: it sets
 *  policy, funds/withdraws, rotates the agent, and decides queued
 *  large spends. Every method returns {ok:true,hash,ledger} or
 *  {ok:false,denied:{errorCode,code,message,fix}} — a policy denial
 *  is a structured answer, never an exception. invokeImpl is
 *  injectable for tests. */
export class OwnerClient {
  constructor(opts, ...rest) {
    // Same constructor discipline as VaultClient (2026-12-25
    // probe): unknown/typo/identity keys, extra arguments,
    // non-object options, throwing getters, seed/G/missing
    // contractId and seed/missing/junk ownerKeypair all refuse
    // named at wiring time; a non-function invokeImpl used to
    // construct and fail unnamed at the first write.
    const snap = standaloneOpts("OwnerClient constructor", opts,
      ["contractId", "ownerKeypair", "invokeImpl", "rpcUrl",
       "rpcImpl"], rest, {
        keypair: "the owner key is ownerKeypair",
        signerKeypair: "the owner key is ownerKeypair",
        agentKeypair: "the owner key is ownerKeypair — an agent " +
          "key here would sign policy writes as the agent",
      });
    this.contractId =
      contractIdArg("OwnerClient constructor", snap.contractId);
    this.ownerKeypair =
      ownerKeypairArg("OwnerClient constructor", snap.ownerKeypair);
    if (snap.invokeImpl !== undefined
        && typeof snap.invokeImpl !== "function")
      throw new Error(
        "OwnerClient constructor argument invokeImpl must be a " +
        "function (the invokeContract-shaped submission path); " +
        "value not echoed");
    // invokeImpl replaces the whole submission path, so combining it
    // with rpcUrl/rpcImpl is ambiguous: the operator would believe
    // writes route to their RPC while the custom invoke decides.
    // Refuse instead of guessing; a custom invoke can close over
    // its own RPC.
    if (snap.invokeImpl !== undefined
        && (snap.rpcUrl !== undefined || snap.rpcImpl !== undefined)) {
      throw new Error(
        "pass invokeImpl or rpcUrl/rpcImpl, not both: invokeImpl " +
        "replaces the submission path and would silently override " +
        "the RPC routing");
    }
    ({ rpcImpl: this.rpcImpl, rpcUrl: this.rpcUrl } =
      rpcArg("OwnerClient constructor", snap));
    this.invokeImpl = snap.invokeImpl
      ?? ((opts) => invoke({ ...opts, rpcImpl: this.rpcImpl }));
  }

  async #call(method, args) {
    const result = await this.invokeImpl({
      contractId: this.contractId, method, args, signer: this.ownerKeypair,
    });
    // Snapshot the invoke result once: a flip ok/hash getter on
    // an injected invokeImpl's return showed the caller a
    // different verdict on each read (2026-12-26 probe). Honest
    // {ok,hash,ledger,denied} results are byte-identical.
    if (!result || typeof result !== "object") return result;
    try {
      return guardResult(snapshotObject(result, "invoke result"));
    } catch {
      throw new Error(
        "invoke result must be a readable object; value not echoed");
    }
  }

  deposit(amountXlm, ...rest) {
    noExtraArgs("deposit", rest, "one argument (amountXlm)");
    return this.#call("deposit",
      [i128(ownerAmount("deposit", "amountXlm", amountXlm))]);
  }
  withdraw(amountXlm, ...rest) {
    noExtraArgs("withdraw", rest, "one argument (amountXlm)");
    return this.#call("withdraw",
      [i128(ownerAmount("withdraw", "amountXlm", amountXlm))]);
  }

  /** Replace the whole allowlist (deduped on-chain, max 64; a
   *  self-dealing entry anywhere rejects the whole list #13).
   *  Elements are snapshotted by index: a sparse hole was
   *  silently dropped while the rest was written, an element
   *  getter threw its seed itself, and a stray property (a
   *  contractId believed to retarget) was silently ignored. */
  setAllowlist(merchants, ...rest) {
    noExtraArgs("setAllowlist", rest, "one argument (merchants)");
    if (!Array.isArray(merchants))
      throw new Error(
        "setAllowlist argument merchants must be an array of addresses");
    let keys;
    try { keys = Object.keys(merchants); } catch {
      throw new Error(
        "setAllowlist argument merchants must be a readable array; " +
        "value not echoed");
    }
    for (const k of keys) {
      const idx = Number(k);
      if (!Number.isInteger(idx) || idx < 0 || String(idx) !== k
          || idx >= merchants.length)
        throw new Error(
          `setAllowlist argument merchants has unknown property ` +
          `${echoArg(k)}; pass a plain array of merchant addresses`);
    }
    const snap = [];
    for (let i = 0; i < merchants.length; i++) {
      let present;
      try { present = i in merchants; } catch {
        throw new Error(
          `setAllowlist argument merchants[${i}] must be readable; ` +
          `value not echoed`);
      }
      if (!present)
        throw new Error(
          `setAllowlist argument merchants[${i}] is missing (sparse ` +
          `array): refusing to write an allowlist with an entry ` +
          `silently dropped`);
      try { snap.push(merchants[i]); } catch {
        throw new Error(
          `setAllowlist argument merchants[${i}] must be readable; ` +
          `value not echoed`);
      }
    }
    return this.#call("set_allowlist", [
      StellarSdk.nativeToScVal(
        snap.map((m, i) => StellarSdk.Address.fromString(
          ownerAddrString("setAllowlist", `merchants[${i}]`, m))),
        { type: "address" }),
    ]);
  }
  addMerchant(merchant, ...rest) {
    noExtraArgs("addMerchant", rest, "one argument (merchant)");
    return this.#call("add_merchant",
      [ownerAddr("addMerchant", "merchant", merchant)]);
  }
  removeMerchant(merchant, ...rest) {
    noExtraArgs("removeMerchant", rest, "one argument (merchant)");
    return this.#call("remove_merchant",
      [ownerAddr("removeMerchant", "merchant", merchant)]);
  }

  /** Update caps/threshold/expiry atomically. approvalThresholdXlm
   *  "0" disables the approval tier. The contract's #10 rules
   *  (per_tx_cap > 0, window_limit >= per_tx_cap) are mirrored
   *  client-side so an invalid combo fails named before a tx is
   *  built, and a dead approval tier is refused outright: the
   *  contract accepts approval_threshold >= per_tx_cap silently,
   *  but validate() denies amount > per_tx_cap (#5) long before
   *  the approval check (#15), so no spend would ever queue — the
   *  owner would believe large spends need approval when they do
   *  not (lint APPROVAL_TIER_DEAD; the recommender never emits
   *  one either). Unlike the recommender this does not silently
   *  rewrite the owner's number to "0": it refuses and says why. */
  updateLimits(opts, ...rest) {
    noExtraArgs("updateLimits", rest, "one argument (the limits object)");
    // Snapshot like the spend entry points: bare destructuring
    // silently ignored unknown/identity keys while limits were
    // written to this client's vault, null threw unnamed, and a
    // throwing getter threw the seed itself.
    const fields = ["perTxCapXlm", "windowLimitXlm", "maxTxsPerWindow",
                    "expiresLedger", "approvalThresholdXlm"];
    if (!opts || typeof opts !== "object" || Array.isArray(opts))
      throw new Error(
        `updateLimits arguments must be an object {${fields.join(", ")}}`);
    let keys;
    try { keys = Object.keys(opts); } catch {
      throw new Error(
        "updateLimits arguments must be a readable object; value not echoed");
    }
    for (const k of keys) {
      if (k === "contractId" || k === "ownerKeypair"
          || k === "signerKeypair")
        throw new Error(
          `updateLimits argument ${k} is not accepted: the vault ` +
          `and owner key are fixed by the OwnerClient constructor — ` +
          `construct a client for that vault instead of ` +
          `retargeting this one per call`);
      if (!fields.includes(k))
        throw new Error(
          `unknown updateLimits argument ${echoArg(k)} (must be one ` +
          `of ${fields.join("|")}); a typo'd argument must not ` +
          `silently drop what it meant to declare`);
    }
    const snap = {};
    for (const k of fields) {
      try { snap[k] = fieldValue(opts, k); } catch {
        throw new Error(
          `updateLimits argument ${k} must be readable; value not echoed`);
      }
    }
    const { perTxCapXlm, windowLimitXlm, maxTxsPerWindow,
            expiresLedger, approvalThresholdXlm } = snap;
    const cap = ownerAmount("updateLimits", "perTxCapXlm", perTxCapXlm);
    const limit = ownerAmount("updateLimits", "windowLimitXlm", windowLimitXlm);
    const threshold = ownerAmount(
      "updateLimits", "approvalThresholdXlm", approvalThresholdXlm);
    if (cap <= 0n) {
      throw new Error(
        `perTxCapXlm must be positive (the contract rejects ` +
        `per_tx_cap <= 0 with #10 INVALID_POLICY), got ${fromStroops(cap)}`);
    }
    if (limit < cap) {
      throw new Error(
        `windowLimitXlm (${fromStroops(limit)}) < perTxCapXlm ` +
        `(${fromStroops(cap)}): the contract rejects ` +
        `window_limit < per_tx_cap with #10 INVALID_POLICY`);
    }
    if (threshold > 0n && threshold >= cap) {
      throw new Error(
        `approvalThresholdXlm (${fromStroops(threshold)}) >= ` +
        `perTxCapXlm (${fromStroops(cap)}): dead approval tier — ` +
        `amounts above the threshold already deny #5 ` +
        `PER_TX_CAP_EXCEEDED, so #15 APPROVAL_REQUIRED can never ` +
        `fire and no spend will ever queue for approval; lower ` +
        `approvalThresholdXlm below perTxCapXlm for a live tier, ` +
        `or pass "0" to disable it explicitly`);
    }
    return this.#call("update_limits", [
      i128(cap), i128(limit),
      u32Arg("maxTxsPerWindow", maxTxsPerWindow),
      u32Arg("expiresLedger", expiresLedger),
      i128(threshold),
    ]);
  }

  pause(...rest) {
    noExtraArgs("pause", rest, "no arguments");
    return this.#call("pause", []);
  }
  unpause(...rest) {
    noExtraArgs("unpause", rest, "no arguments");
    return this.#call("unpause", []);
  }
  /** One-way: a revoked vault cannot be un-revoked, even by rotating
   *  the agent key. Funds stay withdrawable by the owner. */
  revoke(...rest) {
    noExtraArgs("revoke", rest, "no arguments");
    return this.#call("revoke", []);
  }

  rotateAgent(newAgent, ...rest) {
    noExtraArgs("rotateAgent", rest, "one argument (newAgent)");
    return this.#call("rotate_agent",
      [ownerAddr("rotateAgent", "newAgent", newAgent)]);
  }
  setMerchantCap(merchant, capXlm, ...rest) {
    noExtraArgs("setMerchantCap", rest, "two arguments (merchant, capXlm)");
    return this.#call("set_merchant_cap", [
      ownerAddr("setMerchantCap", "merchant", merchant),
      i128(ownerAmount("setMerchantCap", "capXlm", capXlm))]);
  }
  approveSpend(id, ...rest) {
    noExtraArgs("approveSpend", rest, "one argument (id)");
    return this.#call("approve_spend", [requestIdArg(id, "approveSpend")]);
  }
  rejectSpend(id, ...rest) {
    noExtraArgs("rejectSpend", rest, "one argument (id)");
    return this.#call("reject_spend", [requestIdArg(id, "rejectSpend")]);
  }

  /** Pending approval queue via simulation (no signing). */
  getPending() {
    return getPending({
      contractId: this.contractId,
      sourceAccount: this.ownerKeypair.publicKey(),
      rpcImpl: this.rpcImpl,
    });
  }

  /** Storage-TTL report (read-only, no signing): instance, contract
   *  code, allowlisted merchants' cap/window entries and the token
   *  balance, each ok/due/absent/archived-or-absent. See src/ttl.js.
   *  Options tune the pass only (merchants/token/thresholds, an
   *  explicit rpcImpl); the vault identity is the constructor's —
   *  see snapshotTtlOpts. */
  async checkTtl(opts = {}) {
    const o = snapshotTtlOpts(opts,
      ["merchants", "tokenContractId", "includeTokenBalance",
       "thresholdLedgers", "extendToLedgers", "rpcImpl"], "checkTtl");
    return checkVaultTtl({ ...o, contractId: this.contractId,
      rpcImpl: o.rpcImpl === undefined ? this.rpcImpl : o.rpcImpl });
  }

  /** Keeper pass: restore archived critical entries, extend entries
   *  at/under the threshold (~7 days) back to ~30 days, re-check.
   *  The owner key only pays fees — TTL extension/restore needs no
   *  contract auth, so this also works while paused/revoked. */
  async maintainTtl(opts = {}) {
    const o = snapshotTtlOpts(opts,
      ["merchants", "tokenContractId", "includeTokenBalance",
       "thresholdLedgers", "extendToLedgers", "rpcImpl",
       "maxRounds", "sleepImpl"], "maintainTtl");
    return maintainVaultTtl({ ...o, contractId: this.contractId,
      signerKeypair: this.ownerKeypair,
      rpcImpl: o.rpcImpl === undefined ? this.rpcImpl : o.rpcImpl });
  }
}
