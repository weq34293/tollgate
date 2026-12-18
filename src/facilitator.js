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
    throw new Error(`unknown facilitator route ${route}`);
  }
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetchImpl(`${facilitatorUrl.replace(/\/$/, "")}${route}`, {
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
  return { status: res.status, body };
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
 * @param {object} opts
 * @param {object} opts.payment  buildFacilitatorPayment arguments
 * @param {() => Promise<{ok:boolean, denied?:object}>} [opts.check]
 *        policy dry-run, normally `() => vault.checkSpend({to, amountXlm})`.
 *        Omit only if the caller checks policy itself; both gates are
 *        then skipped.
 * @param {string} opts.facilitatorUrl
 * @param {string} [opts.apiKey]  sent as Bearer, never returned/logged
 * @param {number} [opts.timeoutMs]  per facilitator call
 * @param {Function} [opts.fetchImpl]  injectable for tests
 * @returns {Promise<object>} { ok:true, stage:"settled", transaction,
 *   signatureExpirationLedger, verify, settle } or { ok:false, stage:
 *   "preflight"|"verify"|"pre-settle"|"settle", denied?, reason?,
 *   verify?, settle? }. Policy denials never throw; transport errors do.
 */
export async function payViaFacilitator({
  payment,
  check,
  facilitatorUrl,
  apiKey,
  timeoutMs,
  fetchImpl,
}) {
  if (check) {
    const pre = await check();
    if (!pre.ok) return { ok: false, stage: "preflight", denied: pre.denied };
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
  if (verify.body?.isValid !== true) {
    return {
      ok: false,
      stage: "verify",
      reason:
        verify.body?.invalidReason ?? verify.body?.error ?? `HTTP ${verify.status}`,
      verify,
    };
  }
  if (check) {
    const recheck = await check();
    if (!recheck.ok) {
      return { ok: false, stage: "pre-settle", denied: recheck.denied, verify };
    }
  }
  const settle = await post("/settle");
  if (settle.body?.success === true || settle.body?.transaction) {
    return {
      ok: true,
      stage: "settled",
      transaction: settle.body.transaction,
      signatureExpirationLedger,
      verify,
      settle,
    };
  }
  return {
    ok: false,
    stage: "settle",
    reason:
      settle.body?.errorReason ?? settle.body?.error ?? `HTTP ${settle.status}`,
    verify,
    settle,
  };
}
