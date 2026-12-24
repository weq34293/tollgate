// Hand-built x402 v2 facilitator client for a Tollgate vault payer.
//
// No @x402/* packages: the payload is assembled directly from the
// exact-on-Stellar scheme spec (x402-foundation/x402,
// specs/schemes/exact/scheme_exact_stellar.md) and POSTed to a
// facilitator's /verify and /settle with plain fetch. The payment
// transaction carries exactly one invokeHostFunction
// transfer(from = vault, to = payTo, amount) whose single auth entry
// is the agent-signed native-x402 entry (src/x402-auth.js); the
// envelope itself is unsigned and the facilitator rebuilds it with
// its own source account and fee, as the scheme requires.
//
// Whether a given facilitator accepts a contract-account (C-address)
// payer with a BytesN<64> signature is an empirical question per
// facilitator — see docs/NATIVE-X402.md for measured results. This
// module only builds and sends; it never claims acceptance.
import * as StellarSdk from "@stellar/stellar-sdk";
import { buildNativeX402AuthEntry } from "./x402-auth.js";
import { checkIntent, validateIntentPolicy } from "./intent.js";
import { sanitizeErrorText } from "./lint.js";

const { xdr } = StellarSdk;

/** Estimated ledger close time the scheme uses for expiration math. */
export const ESTIMATED_LEDGER_SECONDS = 5;

/**
 * Build the x402 v2 { paymentPayload, paymentRequirements } pair for
 * one exact payment out of a vault.
 *
 * @param {object} opts
 * @param {string} opts.vaultId    C... vault contract id (payer)
 * @param {string} opts.tokenId    C... SEP-41 token contract id (asset)
 * @param {string} opts.payTo      merchant address
 * @param {bigint} opts.amountStroops  exact amount in token base units
 * @param {StellarSdk.Keypair} opts.agentKeypair  vault agent G keypair
 * @param {number} opts.currentLedger  latest ledger sequence; the auth
 *        entry expiration is set inside the scheme window
 *        currentLedger + ceil(maxTimeoutSeconds / 5), with a small
 *        margin so the facilitator's own (later) ledger read still
 *        sees it as in-window
 * @param {number} [opts.maxTimeoutSeconds]  default 300
 * @param {string} [opts.network]  CAIP-2 id, default "stellar:testnet"
 * @param {object} [opts.resource]  {url, description, mimeType}
 * @param {1|2} [opts.credentialsVersion]  auth credential arm, default 1
 */
export function buildFacilitatorPayment({
  vaultId,
  tokenId,
  payTo,
  amountStroops,
  agentKeypair,
  currentLedger,
  maxTimeoutSeconds = 300,
  network = "stellar:testnet",
  resource = {
    url: "https://example.com/tollgate-facilitator-check",
    description: "Tollgate vault native x402 facilitator acceptance check",
    mimeType: "application/json",
  },
  credentialsVersion = 1,
}) {
  if (!Number.isInteger(currentLedger) || currentLedger <= 0) {
    throw new Error("currentLedger must be a positive integer");
  }
  if (!Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds <= 0) {
    throw new Error("maxTimeoutSeconds must be a positive integer");
  }
  // The auth entry and envelope are signed for testnet (vault
  // checkSpend is testnet-only too). Accepting another network here
  // would silently produce testnet-signed bytes labelled as that
  // network in the requirements — reject instead of mislabelling.
  if (network !== "stellar:testnet") {
    throw new Error(`network ${sanitizeErrorText(network)} not supported: testnet only (stellar:testnet)`);
  }
  if (typeof amountStroops === "bigint" && amountStroops > (1n << 127n) - 1n) {
    throw new Error("amountStroops exceeds i128 range");
  }
  const ledgerWindow = Math.ceil(maxTimeoutSeconds / ESTIMATED_LEDGER_SECONDS);
  // Stay a few ledgers inside the window: the facilitator computes
  // its bound from its own later ledger read, and an expiration equal
  // to our bound could read as already-expired if settlement lags.
  const margin = Math.min(5, Math.floor(ledgerWindow / 4));
  const signatureExpirationLedger = currentLedger + ledgerWindow - margin;

  const { entry } = buildNativeX402AuthEntry({
    vaultId,
    tokenId,
    to: payTo,
    amountStroops,
    agentKeypair,
    signatureExpirationLedger,
    credentialsVersion,
  });

  // Client transaction per the scheme: one invokeHostFunction, fee is
  // a placeholder the facilitator must override, envelope unsigned.
  // The source account is the agent G account (a contract cannot be a
  // transaction source); the facilitator rebuilds with its own source
  // and sequence, so the sequence here is a dummy.
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: StellarSdk.Address.fromString(tokenId).toScAddress(),
      functionName: "transfer",
      args: [
        StellarSdk.Address.fromString(vaultId).toScVal(),
        StellarSdk.Address.fromString(payTo).toScVal(),
        StellarSdk.nativeToScVal(amountStroops, { type: "i128" }),
      ],
    }),
  );
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(agentKeypair.publicKey(), "0"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  )
    .addOperation(StellarSdk.Operation.invokeHostFunction({ func, auth: [entry] }))
    .setTimeout(0)
    .build();

  const paymentRequirements = {
    scheme: "exact",
    network,
    amount: amountStroops.toString(),
    asset: tokenId,
    payTo,
    maxTimeoutSeconds,
    extra: { areFeesSponsored: true },
  };
  const paymentPayload = {
    x402Version: 2,
    resource,
    accepted: paymentRequirements,
    payload: { transaction: tx.toXDR() },
  };
  return { paymentPayload, paymentRequirements, signatureExpirationLedger };
}

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

/** Validate + normalize a facilitator base URL. The requests carry a
 *  Bearer apiKey and a signed payment payload, so plaintext http to
 *  a non-loopback host is refused outright (loopback http stays legal
 *  for a local mock facilitator). A query/fragment would silently
 *  swallow the appended route, and userinfo puts credentials in a
 *  URL that gets logged — both rejected. The value is never echoed
 *  in errors: it may carry userinfo secrets. Returns the base with
 *  trailing slashes stripped, path prefix preserved. */
export function validateFacilitatorUrl(facilitatorUrl) {
  if (typeof facilitatorUrl !== "string" || !facilitatorUrl) {
    throw new Error("facilitatorUrl must be a non-empty string");
  }
  let url;
  try { url = new URL(facilitatorUrl); } catch {
    throw new Error("facilitatorUrl must be a valid https URL (value not echoed: it may carry credentials)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("facilitatorUrl must not carry userinfo, a query string, or a fragment (value not echoed)");
  }
  const loopback = LOOPBACK_HOST.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(
      "facilitatorUrl must be https (http is only allowed for a loopback facilitator): "
      + "the apiKey and signed payment payload must never travel in cleartext");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * POST one facilitator route (/verify or /settle) with the v2 body
 * { x402Version, paymentPayload, paymentRequirements }.
 * Returns { status, body } with body parsed as JSON when possible;
 * transport errors throw. The API key, when given, is sent as a
 * Bearer token and never logged or returned.
 */
export async function facilitatorPost({
  facilitatorUrl,
  route,
  paymentPayload,
  paymentRequirements,
  apiKey,
  // Measured 2026-12-18: both public Stellar facilitators' backend
  // routes (/verify POST, authenticated /supported) produced no
  // response headers within 120s from the test egress, while static
  // routes answered in ~1s and a malformed {} /verify hung identically
  // to a real payload. Default to the long bound so a merely-slow
  // facilitator still gets to answer; callers can tighten it.
  timeoutMs = 120_000,
  fetchImpl = fetch,
}) {
  if (route !== "/verify" && route !== "/settle" && route !== "/supported") {
    throw new Error(`unknown facilitator route ${sanitizeErrorText(route)}`);
  }
  const base = validateFacilitatorUrl(facilitatorUrl);
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetchImpl(`${base}${route}`, {
    method: route === "/supported" ? "GET" : "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers,
    body:
      route === "/supported"
        ? undefined
        : JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  // A facilitator (or proxy) that echoes the Authorization header in
  // an error body must not turn "apiKey never returned" into a lie:
  // scrub the key out of whatever we hand back.
  if (apiKey && body && typeof body === "object") {
    body = JSON.parse(JSON.stringify(body).split(apiKey).join("[redacted]"));
  }
  return { status: res.status, body };
}

/**
 * Verdict on a facilitator /verify response ({status, body} as
 * facilitatorPost returns). Accepted only on a 2xx status AND
 * body.isValid === true: an error response (500/404/redirect) whose
 * body happens to carry isValid:true must never authorize a settle.
 * The facilitator is untrusted input. payViaFacilitator and the live
 * evidence demo share this one discipline.
 */
export function facilitatorVerifyAccepted(resp) {
  return !!resp
    && Number.isInteger(resp.status)
    && resp.status >= 200 && resp.status < 300
    && resp.body?.isValid === true;
}

/**
 * Verdict on a facilitator /settle response. "settled" only on a 2xx
 * status AND body.success === true AND a non-empty transaction
 * string; "refused" only on 2xx + success === false (definitive,
 * even if a transaction field rides along); everything else —
 * non-2xx, missing/non-boolean success, success without a hash,
 * non-JSON — is "unknown": the payment may have landed, so callers
 * must reconcile before retrying and must not record
 * settled-looking evidence (explorer links) for it.
 */
export function facilitatorSettleVerdict(resp) {
  const httpOk = !!resp
    && Number.isInteger(resp.status)
    && resp.status >= 200 && resp.status < 300;
  const body = resp?.body;
  if (httpOk && body?.success === true
      && typeof body.transaction === "string" && body.transaction.length > 0) {
    return { outcome: "settled", transaction: body.transaction };
  }
  if (httpOk && body?.success === false) return { outcome: "refused" };
  return { outcome: "unknown" };
}

/**
 * One-call buyer path: pay a merchant through a facilitator with the
 * vault's policy checked on both sides of the facilitator round-trip.
 *
 * Order: preflight policy check -> sign/build -> /verify -> policy
 * re-check -> /settle. The re-check is the verify/settle race
 * mitigation (docs/NATIVE-X402.md gap 4): policy or budget can change
 * between the facilitator's /verify simulation and settlement, and
 * without a re-check that surfaces as a failed on-chain transaction or
 * an opaque facilitator error. Re-checking immediately before /settle
 * shrinks the window to the settle call itself and turns a caught
 * change into the same typed denial VaultClient.spend returns, so the
 * agent self-corrects instead of retrying blind. It does not eliminate
 * the race — a change landing during /settle still fails cleanly
 * on-chain, never as an over-limit payment.
 *
 * Result discipline (adversarially tested in
 * test/facilitator-pay-adversarial.test.js):
 * - ok:true only on a 2xx /settle with success===true AND a non-empty
 *   transaction hash. success:false is a definitive refusal even if a
 *   transaction field rides along.
 * - Any other settle outcome — transport error, non-2xx, non-JSON,
 *   missing success flag, success without a hash — returns
 *   outcomeUnknown:true instead of throwing or reading as a clean
 *   failure: the payment may have landed, and every call signs a
 *   fresh auth nonce, so a blind retry can double-pay. Reconcile
 *   (check the vault/merchant balance or recent transfers) first.
 * - Policy refusals always carry a typed {code,message,fix} denial;
 *   a malformed check() result fails closed with a synthesized one.
 * - Facilitator refusals carry a non-empty string reason.
 * - /verify transport errors still throw: nothing has settled and
 *   retrying is safe. A check() that throws (e.g. RPC down inside
 *   checkSpend) also propagates — that is infrastructure, not denial.
 *
 * @param {object} opts
 * @param {object} opts.payment  buildFacilitatorPayment arguments
 * @param {(arg:{to:string, amountStroops:bigint}) =>
 *        Promise<{ok:boolean, denied?:object}>} [opts.check]
 *        policy dry-run, normally
 *        `({to, amountStroops}) => vault.checkSpend({to, amountXlm})`.
 *        It is handed the exact payee/amount being paid and MUST gate
 *        those — checking some other amount gates nothing. Omit only
 *        if the caller checks policy itself; both gates are then
 *        skipped.
 * @param {string} opts.facilitatorUrl
 * @param {string} [opts.apiKey]  sent as Bearer, never returned/logged
 * @param {number} [opts.timeoutMs]  per facilitator call
 * @param {Function} [opts.fetchImpl]  injectable for tests
 * @param {object} [opts.intentPolicy]  owner-declared purposes per
 *        merchant (src/intent.js). When wired, the payment is bound
 *        to its declared purpose before the policy preflight and
 *        before any facilitator call: a mismatch returns stage
 *        "intent" with a typed INTENT_* denial and neither check()
 *        nor the facilitator is contacted. Malformed policy throws
 *        named at entry. Omit for the old behavior exactly.
 * @param {object} [opts.intent]  agent-declared purpose for this
 *        payment {category, resourceUrl?}; resourceUrl defaults to
 *        payment.resource.url (the resource in the 402 quote) when
 *        the caller set one. Passing intent without intentPolicy
 *        throws named — a declared guard is never silently ignored.
 * @returns {Promise<object>} { ok:true, stage:"settled", transaction,
 *   signatureExpirationLedger, verify, settle } or { ok:false, stage:
 *   "intent"|"preflight"|"verify"|"pre-settle"|"settle", denied?,
 *   reason?, outcomeUnknown?, verify?, settle? }
 */
export async function payViaFacilitator({
  payment,
  check,
  facilitatorUrl,
  apiKey,
  timeoutMs,
  fetchImpl,
  intentPolicy,
  intent,
}) {
  // Validate before the policy check runs: a check has side effects
  // (RPC simulation, budget reads) and must not fire for a payment
  // that cannot even be built or sent.
  validateFacilitatorUrl(facilitatorUrl);
  if (check !== undefined && typeof check !== "function") {
    throw new Error("check must be a function");
  }
  if (intent !== undefined && intentPolicy === undefined) {
    throw new Error("intent declared but no intentPolicy wired: " +
      "pass intentPolicy (owner-declared purposes) or drop intent — " +
      "refusing to silently ignore a declared guard");
  }
  if (intentPolicy !== undefined) validateIntentPolicy(intentPolicy);
  if (
    !payment ||
    typeof payment.amountStroops !== "bigint" ||
    payment.amountStroops <= 0n ||
    payment.amountStroops > (1n << 127n) - 1n
  ) {
    throw new Error("payment.amountStroops must be a positive BigInt within i128 range");
  }
  if (payment.network !== undefined && payment.network !== "stellar:testnet") {
    throw new Error(`network ${sanitizeErrorText(payment.network)} not supported: testnet only (stellar:testnet)`);
  }

  const gate = async () => {
    const r = await check({ to: payment.payTo, amountStroops: payment.amountStroops });
    if (r?.ok === true) return null;
    const d = r?.denied;
    if (
      r?.ok === false &&
      d && typeof d === "object" &&
      typeof d.code === "string" && typeof d.message === "string" &&
      typeof d.fix === "string"
    ) {
      return d;
    }
    // Malformed check result: fail closed with a typed denial rather
    // than crashing on r.ok or returning denied:undefined.
    return {
      code: "POLICY_CHECK_MALFORMED",
      message: "policy check returned a malformed result; refusing to pay",
      fix: "make check() return {ok:true} or {ok:false, denied:{code,message,fix}} (VaultClient.checkSpend does)",
    };
  };
  const reasonOf = (...candidates) => {
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) {
        // Facilitator-supplied reason text is untrusted: shared
        // redaction after the apiKey split (seed/ANSI/credentialed
        // URL rode reason verbatim, 2026-12-24 probe).
        return sanitizeErrorText(
          apiKey ? c.split(apiKey).join("[redacted]") : c);
      }
    }
    return null;
  };

  // Intent binding first: purpose mismatch must not spend a policy
  // simulation or a facilitator round-trip. Amount is the exact
  // stroops being paid; the resource host defaults to the URL in
  // the quote being paid for.
  if (intentPolicy !== undefined) {
    const declared = intent && typeof intent === "object" &&
        !Array.isArray(intent) && intent.resourceUrl === undefined &&
        typeof payment.resource?.url === "string"
      ? { ...intent, resourceUrl: payment.resource.url }
      : intent;
    const verdict = checkIntent(intentPolicy, {
      to: payment.payTo,
      amountStroops: payment.amountStroops,
      intent: declared,
    });
    if (!verdict.ok) {
      return { ok: false, stage: "intent", denied: verdict.denied };
    }
  }

  if (check) {
    const denied = await gate();
    if (denied) return { ok: false, stage: "preflight", denied };
  }
  const { paymentPayload, paymentRequirements, signatureExpirationLedger } =
    buildFacilitatorPayment(payment);
  const post = (route) =>
    facilitatorPost({
      facilitatorUrl,
      route,
      paymentPayload,
      paymentRequirements,
      apiKey,
      timeoutMs,
      fetchImpl,
    });

  const verify = await post("/verify");
  if (!facilitatorVerifyAccepted(verify)) {
    return {
      ok: false,
      stage: "verify",
      reason:
        reasonOf(verify.body?.invalidReason, verify.body?.error) ??
        `HTTP ${verify.status}`,
      verify,
    };
  }
  if (check) {
    const denied = await gate();
    if (denied) return { ok: false, stage: "pre-settle", denied, verify };
  }
  let settle;
  try {
    settle = await post("/settle");
  } catch (err) {
    return {
      ok: false,
      stage: "settle",
      outcomeUnknown: true,
      reason:
        `settle outcome unknown (${reasonOf(err?.message) ?? "transport error"}): ` +
        "the payment may have landed — reconcile before retrying, a blind retry can double-pay",
      verify,
    };
  }
  const body = settle.body;
  const verdict = facilitatorSettleVerdict(settle);
  if (verdict.outcome === "settled") {
    return {
      ok: true,
      stage: "settled",
      transaction: verdict.transaction,
      signatureExpirationLedger,
      verify,
      settle,
    };
  }
  if (verdict.outcome === "refused") {
    return {
      ok: false,
      stage: "settle",
      reason: reasonOf(body.errorReason, body.error) ?? `HTTP ${settle.status}`,
      verify,
      settle,
    };
  }
  return {
    ok: false,
    stage: "settle",
    outcomeUnknown: true,
    reason:
      `settle outcome unknown (HTTP ${settle.status}, ` +
      `${reasonOf(body?.errorReason, body?.error) ?? "no definitive success/failure in response"}): ` +
      "the payment may have landed — reconcile before retrying, a blind retry can double-pay",
    verify,
    settle,
  };
}
