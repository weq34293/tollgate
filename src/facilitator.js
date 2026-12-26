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
import { checkStrKey, echoArg, sanitizeErrorText, isNamedError, errorMessageOf, snapshotObject, isRealmObjectPrototype, shadowPollution, guardJsonTree, assertTestnetHost } from "./lint.js";
import { standaloneOpts, kindArg, keypairArg, seedShaped }
  from "./opts.js";

const { xdr } = StellarSdk;

/** Estimated ledger close time the scheme uses for expiration math. */
export const ESTIMATED_LEDGER_SECONDS = 5;


/** Facilitator-entry opts discipline (2026-12-25 probe): the
 *  three entries destructured bare — unknown keys (netwrok
 *  believed to pick pubnet, an ownerKeypair seed believed to
 *  sign, api_key believed to authenticate while no Authorization
 *  header was sent, a chek typo silently skipping the policy
 *  gate and settling, intentPolic believed to bind purpose) and
 *  extra arguments were silently ignored, null threw unnamed, a
 *  throwing getter threw the seed itself, payTo rode the SDK
 *  address error whole (seed/ANSI/credentialed URL), a
 *  seed-shaped resource was embedded in the payload sent to the
 *  facilitator, a numeric/object/seed-shaped apiKey was coerced
 *  into the Bearer header and transmitted, timeoutMs/fetchImpl
 *  junk failed unnamed (in payViaFacilitator only after the
 *  policy check's side effects), a seed/circular/getter
 *  paymentPayload was transmitted or threw its seed at
 *  stringify, a seed in the facilitator URL path was sent, junk
 *  fetch responses returned a seed-shaped status verbatim, and
 *  a payment amount getter could show check() one amount and
 *  sign another. Same standaloneOpts snapshot + kindArg/
 *  keypairArg/seedShaped recipes as every other entry;
 *  everything validates before any signing, policy check or
 *  network call. Honest undefined optionals, exact
 *  requirements/body/auth header and verdict bytes unchanged. */
const U32_MAX = 4294967295;
const PAYMENT_FIELDS = ["vaultId", "tokenId", "payTo",
  "amountStroops", "agentKeypair", "currentLedger",
  "maxTimeoutSeconds", "network", "resource", "credentialsVersion"];
// Bounded both sides: an honest tx XDR's zero padding encodes
// to long "A" runs, so a bare substring scan false-positives
// on real payloads (measured in the seeded fuzz); a pasted
// seed stands as its own token.
const SEED_SHAPE = /(?<![A-Z2-7])S[A-Z2-7]{55}(?![A-Z2-7])/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function resourceArg(name, resource) {
  if (resource === undefined) return {
    url: "https://example.com/tollgate-facilitator-check",
    description:
      "Tollgate vault native x402 facilitator acceptance check",
    mimeType: "application/json",
  };
  const r = standaloneOpts(`${name} resource`, resource,
    ["url", "description", "mimeType"], [], {
      href: "the field is resource.url",
      desc: "the field is resource.description",
      mime: "the field is resource.mimeType",
    }, "a resource object {url, description, mimeType}");
  // The resource rides the payload to the facilitator verbatim:
  // a credentialed URL or seed-shaped text must never be sent.
  let url = null;
  if (typeof r.url === "string" && !CONTROL.test(r.url)
      && !SEED_SHAPE.test(r.url)) {
    try { url = new URL(r.url); } catch { url = null; }
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")
      || url.username || url.password)
    throw new Error(`${name} argument resource.url must be an ` +
      `http(s) URL without userinfo credentials; value not echoed`);
  const out = { url: r.url };
  for (const field of ["description", "mimeType"]) {
    if (r[field] === undefined) continue;
    if (typeof r[field] !== "string" || CONTROL.test(r[field])
        || SEED_SHAPE.test(r[field]))
      throw new Error(`${name} argument resource.${field} must ` +
        `be a string without control characters or a secret ` +
        `seed; value not echoed`);
    out[field] = r[field];
  }
  return out;
}

/** Snapshot + validate one payment argument set (shared by
 *  buildFacilitatorPayment and payViaFacilitator, so the amount/
 *  payee check() gates are byte-identical to the ones signed —
 *  a mutating getter cannot split them). Returns the plain
 *  payment snapshot plus the computed expiration. */
function paymentArg(name, opts, rest) {
  const snap = standaloneOpts(name, opts, PAYMENT_FIELDS, rest, {
    ownerKeypair: "the signer is agentKeypair (the vault agent)",
    signerKeypair: "the signer is agentKeypair (the vault agent)",
    secret: "pass agentKeypair, never a secret seed string",
    apiKey: "apiKey belongs to facilitatorPost/payViaFacilitator; " +
      "this entry only builds and signs",
    facilitatorUrl: "facilitatorUrl belongs to facilitatorPost/" +
      "payViaFacilitator; this entry only builds and signs",
    rpcUrl: "this entry is offline (currentLedger is supplied); " +
      "there is no RPC endpoint to point elsewhere",
    amount: "the field is amountStroops (exact BigInt base units)",
    payto: "the field is payTo (camelCase T)",
    to: "the field is payTo",
    vault: "the field is vaultId",
    token: "the field is tokenId",
  });
  const vaultId = kindArg(name, "vaultId", snap.vaultId,
    "contract", "contract address (C...)");
  const tokenId = kindArg(name, "tokenId", snap.tokenId,
    "contract", "contract address (C...)");
  if (typeof snap.payTo !== "string" || snap.payTo === "")
    throw new Error(`${name} argument payTo must be an address ` +
      `string (G.../M.../C...)`);
  const payToChecked = checkStrKey(snap.payTo);
  if (payToChecked.kind === "secret")
    throw new Error(`${name} argument payTo must be an address ` +
      `(G.../M.../C...), not a secret seed (S...): value not echoed`);
  if (payToChecked.error)
    throw new Error(`${name} argument payTo ${echoArg(snap.payTo)} ` +
      `is not a valid Stellar address (G.../M.../C...)`);
  if (typeof snap.amountStroops !== "bigint"
      || snap.amountStroops <= 0n)
    throw new Error("amountStroops must be a positive BigInt");
  if (snap.amountStroops > (1n << 127n) - 1n)
    throw new Error("amountStroops exceeds i128 range");
  const agentKeypair = keypairArg(name, snap.agentKeypair,
    "agentKeypair");
  let canSign;
  try {
    canSign = typeof agentKeypair.canSign === "function"
      ? agentKeypair.canSign() : true;
  } catch { canSign = false; }
  if (!canSign)
    throw new Error(`${name} argument agentKeypair must be a ` +
      `signing keypair (secret key available); a public-only ` +
      `keypair cannot sign — value not echoed`);
  if (!Number.isInteger(snap.currentLedger)
      || snap.currentLedger <= 0)
    throw new Error("currentLedger must be a positive integer");
  if (snap.currentLedger > U32_MAX)
    throw new Error("currentLedger must be a u32 ledger sequence");
  const maxTimeoutSeconds = snap.maxTimeoutSeconds === undefined
    ? 300 : snap.maxTimeoutSeconds;
  if (!Number.isInteger(maxTimeoutSeconds)
      || maxTimeoutSeconds <= 0)
    throw new Error("maxTimeoutSeconds must be a positive integer");
  const network = snap.network === undefined
    ? "stellar:testnet" : snap.network;
  // The auth entry and envelope are signed for testnet (vault
  // checkSpend is testnet-only too). Accepting another network
  // here would silently produce testnet-signed bytes labelled
  // as that network in the requirements — reject instead.
  if (network !== "stellar:testnet")
    throw new Error(`network ${sanitizeErrorText(network)} not ` +
      `supported: testnet only (stellar:testnet)`);
  const credentialsVersion = snap.credentialsVersion === undefined
    ? 1 : snap.credentialsVersion;
  if (credentialsVersion !== 1 && credentialsVersion !== 2)
    throw new Error("credentialsVersion must be 1 or 2");
  const ledgerWindow =
    Math.ceil(maxTimeoutSeconds / ESTIMATED_LEDGER_SECONDS);
  // Stay a few ledgers inside the window: the facilitator
  // computes its bound from its own later ledger read, and an
  // expiration equal to our bound could read as already-expired
  // if settlement lags.
  const margin = Math.min(5, Math.floor(ledgerWindow / 4));
  const signatureExpirationLedger =
    snap.currentLedger + ledgerWindow - margin;
  if (signatureExpirationLedger > U32_MAX)
    throw new Error("maxTimeoutSeconds pushes the signature " +
      "expiration past the u32 ledger range");
  return {
    payment: {
      vaultId, tokenId, payTo: snap.payTo,
      amountStroops: snap.amountStroops, agentKeypair,
      currentLedger: snap.currentLedger, maxTimeoutSeconds,
      network, resource: resourceArg(name, snap.resource),
      credentialsVersion,
    },
    signatureExpirationLedger,
    resourceDeclared: snap.resource !== undefined,
  };
}

/** apiKey shape: a non-empty string without control characters
 *  (header injection) and never seed-shaped — a Stellar secret
 *  pasted as the facilitator key must refuse named, not be
 *  transmitted as a Bearer token. Value never echoed. */
function apiKeyArg(name, apiKey) {
  if (apiKey === undefined) return undefined;
  if (typeof apiKey !== "string" || apiKey === ""
      || CONTROL.test(apiKey) || SEED_SHAPE.test(apiKey))
    throw new Error(`${name} argument apiKey must be a non-empty ` +
      `string without control characters (and never a Stellar ` +
      `secret seed); value not echoed`);
  return apiKey;
}

function timeoutArg(name, timeoutMs) {
  if (timeoutMs === undefined) return undefined;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)
      || timeoutMs <= 0 || timeoutMs > 3_600_000)
    throw new Error(`${name} argument timeoutMs must be a finite ` +
      `number in (0, 3600000]; value not echoed`);
  return timeoutMs;
}

function fetchArg(name, fetchImpl) {
  if (fetchImpl === undefined) return undefined;
  if (typeof fetchImpl !== "function")
    throw new Error(`${name} argument fetchImpl must be a ` +
      `function (url, init) => Promise<Response>; value not echoed`);
  return fetchImpl;
}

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
export function buildFacilitatorPayment(opts, ...rest) {
  const { payment, signatureExpirationLedger } =
    paymentArg("buildFacilitatorPayment", opts, rest);
  const { vaultId, tokenId, payTo, amountStroops, agentKeypair,
    maxTimeoutSeconds, network, resource, credentialsVersion } =
    payment;

  let entry, tx;
  try {
    ({ entry } = buildNativeX402AuthEntry({
      vaultId,
      tokenId,
      to: payTo,
      amountStroops,
      agentKeypair,
      signatureExpirationLedger,
      credentialsVersion,
    }));

    // Client transaction per the scheme: one invokeHostFunction,
    // fee is a placeholder the facilitator must override, envelope
    // unsigned. The source account is the agent G account (a
    // contract cannot be a transaction source); the facilitator
    // rebuilds with its own source and sequence, so the sequence
    // here is a dummy.
    const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress:
          StellarSdk.Address.fromString(tokenId).toScAddress(),
        functionName: "transfer",
        args: [
          StellarSdk.Address.fromString(vaultId).toScVal(),
          StellarSdk.Address.fromString(payTo).toScVal(),
          StellarSdk.nativeToScVal(amountStroops, { type: "i128" }),
        ],
      }),
    );
    tx = new StellarSdk.TransactionBuilder(
      new StellarSdk.Account(agentKeypair.publicKey(), "0"),
      { fee: StellarSdk.BASE_FEE,
        networkPassphrase: StellarSdk.Networks.TESTNET },
    )
      .addOperation(StellarSdk.Operation.invokeHostFunction(
        { func, auth: [entry] }))
      .setTimeout(0)
      .build();
  } catch {
    // Every field was validated above; a failure here is the
    // keypair's sign()/publicKey() misbehaving (throwing or
    // returning junk, possibly the seed itself) — refuse named,
    // never echo the thrown value.
    throw new Error("buildFacilitatorPayment argument " +
      "agentKeypair could not sign the auth entry; value not echoed");
  }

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
  return guardJsonTree({ paymentPayload, paymentRequirements,
    signatureExpirationLedger });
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
export function validateFacilitatorUrl(facilitatorUrl, ...rest) {
  if (rest.length)
    throw new Error("validateFacilitatorUrl takes one argument " +
      "(the facilitator base URL); extra arguments are not accepted");
  if (typeof facilitatorUrl !== "string" || !facilitatorUrl) {
    throw new Error("facilitatorUrl must be a non-empty string");
  }
  // The URL parser silently strips tabs/newlines, and a seed
  // pasted into the path would be transmitted (and logged by
  // every proxy) — refuse both named, value never echoed.
  if (CONTROL.test(facilitatorUrl) || SEED_SHAPE.test(facilitatorUrl)) {
    throw new Error("facilitatorUrl must not carry control " +
      "characters or a secret seed (value not echoed)");
  }
  let url;
  try { url = new URL(facilitatorUrl); } catch {
    throw new Error("facilitatorUrl must be a valid https URL (value not echoed: it may carry credentials)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("facilitatorUrl must not carry userinfo, a query string, or a fragment (value not echoed)");
  }
  // Same network discipline as the RPC/Horizon endpoints
  // (assertTestnetHost in lint.js): the payload network is
  // pinned stellar:testnet, but a mainnet-named facilitator
  // would still receive the apiKey and signed payload.
  assertTestnetHost(url, "facilitatorUrl");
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
export async function facilitatorPost(opts, ...rest) {
  const snap = standaloneOpts("facilitatorPost", opts,
    ["facilitatorUrl", "route", "paymentPayload",
     "paymentRequirements", "apiKey", "timeoutMs", "fetchImpl"],
    rest, {
      api_key: "the field is apiKey (camelCase K) — a misspelling " +
        "would send the payment unauthenticated",
      apikey: "the field is apiKey (camelCase K)",
      authorization: "pass apiKey; the Authorization Bearer " +
        "header is built here",
      headers: "headers are built here; pass apiKey for auth",
      method: "the method follows route (/supported GET, else POST)",
      timeout: "the field is timeoutMs",
      fetch: "the field is fetchImpl",
      url: "the field is facilitatorUrl",
      endpoint: "the field is facilitatorUrl",
      agentKeypair: "facilitatorPost sends an already-built " +
        "payload; signing is buildFacilitatorPayment's agentKeypair",
      ownerKeypair: "facilitatorPost signs nothing; the payload " +
        "is already built and signed",
      signerKeypair: "facilitatorPost signs nothing; the payload " +
        "is already built and signed",
    });
  const { route } = snap;
  if (route !== "/verify" && route !== "/settle"
      && route !== "/supported") {
    throw new Error(`unknown facilitator route ${sanitizeErrorText(route)}`);
  }
  const base = validateFacilitatorUrl(snap.facilitatorUrl);
  const apiKey = apiKeyArg("facilitatorPost", snap.apiKey);
  // Measured 2026-12-18: both public Stellar facilitators'
  // backend routes (/verify POST, authenticated /supported)
  // produced no response headers within 120s from the test
  // egress, while static routes answered in ~1s and a malformed
  // {} /verify hung identically to a real payload. Default to
  // the long bound so a merely-slow facilitator still gets to
  // answer; callers can tighten it.
  const timeoutMs = timeoutArg("facilitatorPost", snap.timeoutMs)
    ?? 120_000;
  const fetchImpl = fetchArg("facilitatorPost", snap.fetchImpl)
    ?? fetch;
  // Payload/requirements snapshot before any network call: a
  // circular/BigInt value refuses named here instead of
  // throwing its seed at stringify mid-send, and a seed-shaped
  // string anywhere in the body refuses instead of being
  // transmitted. The snapshot walks own enumerable DATA
  // descriptors only (2026-12-26 probe): JSON.stringify ran
  // accessor getters and toJSON, so a toJSON rewrote the
  // amount/payTo actually sent away from the data properties a
  // caller inspected before sending, and the seed scan below
  // only ever saw the rewritten shape. Accessor/toJSON shapes
  // (own or inherited — Date, Buffer, class instances with
  // toJSON) refuse named; no accessor/toJSON user code runs
  // (a Proxy's own traps necessarily run — the snapshot they
  // report is the shape sent and scanned). Honest plain JSON
  // (buildFacilitatorPayment's output) snapshots byte-identical:
  // undefined/function/Symbol omit in objects and null in
  // arrays, symbol keys and non-enumerables drop, shared (DAG)
  // references copy at each site, as JSON.stringify did.
  // Depth/Proxy bounds (2026-12-26 probe): the prototype walk
  // had no bound (a getPrototypeOf trap returning itself or a
  // fresh proxy each time hung the send), array length was a
  // plain property read (a get trap ran every iteration and a
  // growing length never converged), and total size was
  // unbounded (sparse length 2e9, a depth-28 DAG copied at
  // every site, five million reported own keys — all hung
  // instead of refusing). A top-level revoked proxy threw a
  // bare TypeError, wrapper/Map shapes silently mangled to {}
  // and inherited enumerable fields silently dropped, so the
  // sent shape was not the inspected shape. Now: a total
  // node/key/length budget, descriptor-read array length, a
  // capped repeat-checked prototype walk that also refuses
  // inherited enumerable fields and exotic (Symbol.toStringTag
  // / wrapper) shapes, all named, no fetch.
  const bodyArg = (field, value) => {
    const bad = () => {
      throw new Error(`facilitatorPost argument ${field} must be ` +
        `JSON-serializable plain data (no accessor or toJSON ` +
        `shapes); value not echoed`);
    };
    let isArr;
    try { isArr = Array.isArray(value); } catch { bad(); }
    if (!value || typeof value !== "object" || isArr)
      throw new Error(`facilitatorPost argument ${field} must be ` +
        `an object (build one with buildFacilitatorPayment)`);
    // Total snapshot work per field: every value, reported
    // key and array slot spends from one budget, charged
    // BEFORE the loop it bounds. The honest x402 body is a
    // few dozen nodes; 10k is generous headroom, and a shape
    // past it refuses named instead of hanging the send.
    let budget = 10_000;
    const spend = (n) => { budget -= n; if (budget < 0) bad(); };
    const snapshot = (v, seen, depth) => {
      spend(1);
      if (v === null || typeof v === "string"
          || typeof v === "number" || typeof v === "boolean")
        return v;
      if (typeof v !== "object" || depth >= 1000) bad();
      if (seen.has(v)) bad();
      const arr = Array.isArray(v);
      // Prototype walk, capped and repeat-checked: toJSON
      // anywhere JSON.stringify would find it (own enumerable
      // or not, or inherited callable/accessor), any inherited
      // enumerable field (the snapshot would silently drop a
      // field a caller inspected — amount/payTo included), and
      // exotic shapes carrying Symbol.toStringTag (Map/Set/
      // Promise/typed arrays snapshot to a mangled {} or index
      // object) all refuse. Well-known prototypes are checked
      // for enumerable pollution but not charged to the budget
      // (their key sets are fixed and trap-free).
      let toJsonChecked = false;
      const protos = new Set();
      for (let o = v, steps = 0; o;
           o = Object.getPrototypeOf(o), steps++) {
        if (steps >= 100 || protos.has(o)) bad();
        protos.add(o);
        // Realm Object.prototype pollution (toJSON/tag/enumerable
        // fields) is not a caller shape: the copy is
        // null-prototype, so none of it enters the body.
        if (o !== v && isRealmObjectPrototype(o)) continue;
        if (!toJsonChecked) {
          const d = Object.getOwnPropertyDescriptor(o, "toJSON");
          if (d) {
            if (!("value" in d) || typeof d.value === "function")
              bad();
            toJsonChecked = true; // data toJSON shadows the rest
          }
        }
        if (Object.getOwnPropertyDescriptor(o, Symbol.toStringTag))
          bad();
        // Primitive wrappers (String/Number/Boolean/BigInt/
        // Symbol) carry no toStringTag of their own but JSON
        // unboxes them (or throws for BigInt) while a
        // descriptor snapshot mangles them to {} / an index
        // object. Prototype identity, not toString.call: that
        // would Get Symbol.toStringTag and run a Proxy get trap.
        if (o === String.prototype || o === Number.prototype
            || o === Boolean.prototype || o === BigInt.prototype
            || o === Symbol.prototype) bad();
        if (o !== v) {
          const keys = Reflect.ownKeys(o);
          if (o !== Array.prototype)
            spend(keys.length);
          for (const k of keys) {
            if (typeof k !== "string") continue;
            const d = Object.getOwnPropertyDescriptor(o, k);
            if (d && d.enumerable) bad();
          }
        }
      }
      seen.add(v);
      try {
        if (arr) {
          // Length from its own descriptor, read once: a plain
          // v.length read ran a Proxy get trap every iteration.
          const ld = Object.getOwnPropertyDescriptor(v, "length");
          if (!ld || !("value" in ld)
              || !Number.isInteger(ld.value) || ld.value < 0
              || ld.value > 4294967295) bad();
          spend(ld.value);
          const out = new Array(ld.value);
          for (let i = 0; i < ld.value; i++) {
            const d = Object.getOwnPropertyDescriptor(v, i);
            if (!d || !d.enumerable) { out[i] = null; continue; }
            if (!("value" in d)) bad();
            out[i] = d.value === undefined
                || typeof d.value === "function"
                || typeof d.value === "symbol"
              ? null : snapshot(d.value, seen, depth + 1);
          }
          // Arrays pre-shadow toJSON like the null-prototype
          // objects: a polluted Object.prototype.toJSON ran on
          // request arrays and rewrote the sent shape
          // (2026-12-26 probe).
          return shadowPollution(out);
        }
        const keys = Reflect.ownKeys(v);
        spend(keys.length);
        // Null-prototype: polluted Object.prototype.toJSON
        // must not run in the body stringify below.
        const out = Object.create(null);
        for (const k of keys) {
          if (typeof k !== "string") continue;
          const d = Object.getOwnPropertyDescriptor(v, k);
          if (!d || !d.enumerable) continue;
          if (!("value" in d)) bad();
          if (d.value === undefined
              || typeof d.value === "function"
              || typeof d.value === "symbol") continue;
          Object.defineProperty(out, k, {
            value: snapshot(d.value, seen, depth + 1),
            enumerable: true, writable: true, configurable: true,
          });
        }
        return out;
      } finally { seen.delete(v); }
    };
    let parsed;
    try { parsed = snapshot(value, new Set(), 0); }
    catch (e) {
      if (e instanceof Error
          && e.message.includes("JSON-serializable plain data"))
        throw e;
      bad();
    }
    // Scan keys AND string values for a seed / credentialed URL
    // (2026-12-26 probe: a seed as a KEY, a seed under any nested
    // "transaction" key, a credentialed URL value and a seed
    // embedded between base32 neighbours all transmitted — the
    // scan checked bounded seed shapes in values only and
    // exempted every "transaction" key at any depth). The one
    // honest exemption is the opaque base64 XDR at
    // paymentPayload.payload.transaction (zero padding = "A"
    // runs make a seed shape meaningless there); requirements
    // carry no transaction at all. Outside that path a seed
    // substring is a seed wherever it sits, and a userinfo URL
    // is a credential wherever it sits — honest resource URLs
    // carry no userinfo.
    const SEED_ANY = /S[A-Z2-7]{55}/;
    const CRED_URL = /\/\/[^\s/@]+:[^\s/@]+@/;
    // Path as segments, not a dotted string: a "payload.transaction"
    // key or payload:[{transaction}] must not spoof the exemption.
    const scan = (v, path) => {
      if (typeof v === "string")
        return !(field === "paymentPayload" && path.length === 2
            && path[0] === "payload" && path[1] === "transaction")
          && (SEED_ANY.test(v) || CRED_URL.test(v));
      if (Array.isArray(v))
        return v.some((x) => scan(x, [...path, "[]"]));
      if (v && typeof v === "object")
        return Object.entries(v).some(([k, val]) =>
          SEED_ANY.test(k) || CRED_URL.test(k)
          || scan(val, [...path, k]));
      return false;
    };
    let seedHit;
    try { seedHit = scan(parsed, []); } catch { bad(); }
    if (seedHit)
      throw new Error(`facilitatorPost argument ${field} must ` +
        `not carry a secret seed; value not echoed`);
    return parsed;
  };
  let body;
  if (route === "/supported") {
    if (snap.paymentPayload !== undefined
        || snap.paymentRequirements !== undefined)
      throw new Error("facilitatorPost route /supported takes no " +
        "paymentPayload/paymentRequirements (nothing is sent); " +
        "use /verify or /settle to send a payment");
  } else {
    body = JSON.stringify(Object.assign(Object.create(null), {
      x402Version: 2,
      paymentPayload: bodyArg("paymentPayload", snap.paymentPayload),
      paymentRequirements: bodyArg("paymentRequirements",
        snap.paymentRequirements),
    }));
  }
  const headers = { "Content-Type": "application/json",
    Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // Transport errors from fetch itself propagate unchanged
  // (pinned behavior); the response shape is facilitator-
  // controlled, so junk there refuses named instead of
  // returning a seed-shaped status or crashing unnamed.
  const res = await fetchImpl(`${base}${route}`, {
    method: route === "/supported" ? "GET" : "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers,
    body,
  });
  // Response size cap (2026-12-26 probe): res.text() buffered
  // the whole body unbounded — an 8 MiB padded settle body was
  // produced, parsed, scrub-copied, retained and read as
  // "settled", and a slow drip was bounded only by the timeout
  // (memory = bandwidth x time). An honest /supported with 50
  // kinds is ~5 KB; verify/settle bodies are a few hundred
  // bytes, so 1 MiB is generous headroom. A streamed body is
  // read to the cap and cancelled past it (never drained); a
  // text()-only fake is byte-measured after the fact. Oversized
  // returns the not-echoed marker below, so verify is never
  // accepted and settle reads "unknown" — reconcile, never a
  // blind retry on a padded verdict.
  const MAX_RESPONSE_BYTES = 1_048_576;
  let status, text, tooLarge = false;
  try {
    if (!res || typeof res !== "object"
        || !Number.isInteger(res.status))
      throw new Error("shape");
    status = res.status;
    if (typeof res.body?.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || typeof value.byteLength !== "number")
            throw new Error("shape");
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            tooLarge = true;
            try { await reader.cancel(); } catch { /* done */ }
            break;
          }
          text += decoder.decode(value, { stream: true });
        }
      } finally {
        try { reader.releaseLock(); } catch { /* cancelled */ }
      }
      if (!tooLarge) text += decoder.decode();
    } else if (typeof res.text === "function") {
      text = await res.text();
      if (typeof text !== "string") throw new Error("shape");
      tooLarge = Buffer.byteLength(text, "utf8")
        > MAX_RESPONSE_BYTES;
    } else {
      throw new Error("shape");
    }
  } catch {
    throw new Error("facilitatorPost response must be a fetch " +
      "Response {status, text()}; value not echoed");
  }
  let parsed;
  if (tooLarge) {
    parsed = { raw: "(response body too large; not echoed)" };
  } else {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  // A facilitator (or proxy) that echoes the Authorization
  // header in an error body must not turn "apiKey never
  // returned" into a lie: scrub the key out of whatever we
  // hand back. Structural, over the parsed body (2026-12-26
  // probe): splitting the stringified body missed a
  // quote/backslash/lone-surrogate key (JSON-escaped in the
  // text, exact in the value), never scrubbed a primitive
  // string body, and apiKey "true"/"1" corrupted JSON syntax
  // into an unnamed SyntaxError. Strings and keys redact at
  // any depth; booleans/numbers are never touched.
  // The bounded rebuild runs whether or not a key is set
  // (2026-12-26 probe): gating it on apiKey meant the same
  // deeply nested body was depth-capped with a key and handed
  // back raw without one, so a caller's JSON.stringify of the
  // returned body took a bare RangeError from facilitator-
  // controlled input. With no key the rebuild is the identity
  // on honest shallow bodies (byte-identical stringify,
  // __proto__ keys stay own data properties).
  {
    const hasKey = apiKey !== undefined;
    // Short-key tradeoff (2026-12-26 probe): substring-scrubbing
    // a short plain-word key ("e", "success") cut response
    // FIELD NAMES apart (success -> succ[redacted]ss) and mangles
    // hex transaction hashes containing it, turning a settled
    // verdict unknown; even whole-key equality redacts the
    // verdict field itself when the key IS "success". So a
    // 1-7 char plain-word key never scrubs keys and only a
    // whole string value equal to it redacts — an embedded
    // short substring is not a meaningful secret, and
    // verdict-field integrity is. Keys >= 8 chars, and short
    // keys with distinctive characters (quote/backslash/lone
    // surrogate — substring collision with honest fields is
    // implausible, pinned behavior), keep substring scrubbing
    // everywhere.
    const substringScrub = hasKey && (apiKey.length >= 8
      || /[^A-Za-z0-9_-]/.test(apiKey));
    const scrubText = (s) => !hasKey ? s : substringScrub
      ? s.split(apiKey).join("[redacted]")
      : s === apiKey ? "[redacted]" : s;
    const scrubKey = (k) => substringScrub
      ? k.split(apiKey).join("[redacted]") : k;
    const scrub = (v, depth = 0) => {
      if (typeof v === "string") return scrubText(v);
      // A deeply nested facilitator body must not RangeError the
      // scrub unnamed; past the cap nothing is handed back.
      if (depth >= 100) return "(value nested too deep; not echoed)";
      if (Array.isArray(v))
        return shadowPollution(v.map((x) => scrub(x, depth + 1)));
      if (v && typeof v === "object") {
        const out = {};
        for (const [k, val] of Object.entries(v))
          Object.defineProperty(out, scrubKey(k),
            { value: scrub(val, depth + 1), enumerable: true,
              writable: true, configurable: true });
        // Pre-shadowed toJSON: the caller stringifies the
        // returned body later; pollution landing in between
        // must not hijack it (2026-12-26 probe).
        return shadowPollution(out);
      }
      return v;
    };
    parsed = scrub(parsed);
  }
  return shadowPollution({ status, body: parsed });
}

/**
 * Verdict on a facilitator /verify response ({status, body} as
 * facilitatorPost returns). Accepted only on a 2xx status AND
 * body.isValid === true: an error response (500/404/redirect) whose
 * body happens to carry isValid:true must never authorize a settle.
 * The facilitator is untrusted input. payViaFacilitator and the live
 * evidence demo share this one discipline.
 */
export function facilitatorVerifyAccepted(resp, ...rest) {
  if (rest.length)
    throw new Error("facilitatorVerifyAccepted takes one " +
      "argument (the {status, body} response); extra arguments " +
      "are not accepted");
  // The response is untrusted: a throwing getter fails closed
  // instead of throwing its seed at the caller.
  try {
    return !!resp
      && Number.isInteger(resp.status)
      && resp.status >= 200 && resp.status < 300
      && resp.body?.isValid === true;
  } catch { return false; }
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
export function facilitatorSettleVerdict(resp, ...rest) {
  if (rest.length)
    throw new Error("facilitatorSettleVerdict takes one " +
      "argument (the {status, body} response); extra arguments " +
      "are not accepted");
  try {
    const httpOk = !!resp
      && Number.isInteger(resp.status)
      && resp.status >= 200 && resp.status < 300;
    const body = resp?.body;
    // A seed-shaped or control-carrying "transaction" is not
    // settlement evidence: never return it as a hash (the same
    // discipline as a seed-returning tx.hash()); the outcome
    // reads unknown so the caller reconciles.
    if (httpOk && body?.success === true
        && typeof body.transaction === "string"
        && body.transaction.length > 0
        && !CONTROL.test(body.transaction)
        && !SEED_SHAPE.test(body.transaction)) {
      return shadowPollution({ outcome: "settled", transaction: body.transaction });
    }
    if (httpOk && body?.success === false)
      return shadowPollution({ outcome: "refused" });
  } catch { /* untrusted response: fail closed below */ }
  return shadowPollution({ outcome: "unknown" });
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
export async function payViaFacilitator(opts, ...rest) {
  const snap = standaloneOpts("payViaFacilitator", opts,
    ["payment", "check", "facilitatorUrl", "apiKey", "timeoutMs",
     "fetchImpl", "intentPolicy", "intent"], rest, {
      chek: "the field is check — a misspelling would skip the " +
        "policy gate and settle unchecked",
      checkSpend: "the field is check (wrap vault.checkSpend)",
      policyCheck: "the field is check",
      api_key: "the field is apiKey (camelCase K) — a " +
        "misspelling would send the payment unauthenticated",
      apikey: "the field is apiKey (camelCase K)",
      timeout: "the field is timeoutMs",
      fetch: "the field is fetchImpl",
      url: "the field is facilitatorUrl",
      endpoint: "the field is facilitatorUrl",
      intentPolic: "the field is intentPolicy — a misspelling " +
        "would leave the declared purpose unbound",
      agentKeypair: "the signer is payment.agentKeypair",
      ownerKeypair: "the signer is payment.agentKeypair; the " +
        "owner key never signs a payment",
      signerKeypair: "the signer is payment.agentKeypair",
      amount: "the amount is payment.amountStroops",
      payTo: "the merchant is payment.payTo",
    });
  const { check, facilitatorUrl, intentPolicy } = snap;
  // Validate everything before the policy check runs: a check
  // has side effects (RPC simulation, budget reads) and must
  // not fire for a payment that cannot even be built or sent,
  // and junk apiKey/timeoutMs/fetchImpl must not surface only
  // after the gate. The payment snapshot also binds check() to
  // the exact payee/amount that gets signed.
  validateFacilitatorUrl(facilitatorUrl);
  const apiKey = apiKeyArg("payViaFacilitator", snap.apiKey);
  const timeoutMs = timeoutArg("payViaFacilitator", snap.timeoutMs);
  const fetchImpl = fetchArg("payViaFacilitator", snap.fetchImpl);
  if (check !== undefined && typeof check !== "function") {
    throw new Error("check must be a function");
  }
  const intent = snap.intent === undefined ? undefined
    : standaloneOpts("payViaFacilitator intent", snap.intent,
        ["category", "resourceUrl"], [], null,
        "an intent object {category, resourceUrl?}");
  if (intent !== undefined && intentPolicy === undefined) {
    throw new Error("intent declared but no intentPolicy wired: " +
      "pass intentPolicy (owner-declared purposes) or drop intent — " +
      "refusing to silently ignore a declared guard");
  }
  // intentPolicy's own named refusals pass through byte-identical;
  // a throwing getter inside it refuses named, seed never thrown.
  const intentPolicyCall = (fn) => {
    try { return fn(); } catch (e) {
      if (isNamedError(e, /^(intentPolicy|intent policy)/))
        throw e;
      throw new Error("payViaFacilitator argument intentPolicy " +
        "must be readable; value not echoed");
    }
  };
  if (intentPolicy !== undefined)
    intentPolicyCall(() => validateIntentPolicy(intentPolicy));
  const { payment, resourceDeclared } =
    paymentArg("payViaFacilitator payment",
    snap.payment, []);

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
    return shadowPollution({
      code: "POLICY_CHECK_MALFORMED",
      message: "policy check returned a malformed result; refusing to pay",
      fix: "make check() return {ok:true} or {ok:false, denied:{code,message,fix}} (VaultClient.checkSpend does)",
    });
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
    // Bounded snapshot, not {...intent} (2026-12-26 spread
    // probe): the bare spread walked a huge-ownKeys intent
    // and ran every getter before checkIntent's own snapshot.
    let declared = intent;
    if (intent && typeof intent === "object"
        && !Array.isArray(intent) && intent.resourceUrl === undefined
        && resourceDeclared && typeof payment.resource?.url === "string") {
      declared = snapshotObject(intent, "payment.intent");
      declared.resourceUrl = payment.resource.url;
    }
    const verdict = intentPolicyCall(() => checkIntent(intentPolicy, {
      to: payment.payTo,
      amountStroops: payment.amountStroops,
      intent: declared,
    }));
    if (!verdict.ok) {
      return shadowPollution({ ok: false, stage: "intent", denied: verdict.denied });
    }
  }

  if (check) {
    const denied = await gate();
    if (denied) return shadowPollution({ ok: false, stage: "preflight", denied });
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
    return shadowPollution({
      ok: false,
      stage: "verify",
      reason:
        reasonOf(verify.body?.invalidReason, verify.body?.error) ??
        `HTTP ${verify.status}`,
      verify,
    });
  }
  if (check) {
    const denied = await gate();
    if (denied) return shadowPollution({ ok: false, stage: "pre-settle", denied, verify });
  }
  let settle;
  try {
    settle = await post("/settle");
  } catch (err) {
    return shadowPollution({
      ok: false,
      stage: "settle",
      outcomeUnknown: true,
      reason:
        `settle outcome unknown (${reasonOf(errorMessageOf(err)) ?? "transport error"}): ` +
        "the payment may have landed — reconcile before retrying, a blind retry can double-pay",
      verify,
    });
  }
  const body = settle.body;
  const verdict = facilitatorSettleVerdict(settle);
  if (verdict.outcome === "settled") {
    return shadowPollution({
      ok: true,
      stage: "settled",
      transaction: verdict.transaction,
      signatureExpirationLedger,
      verify,
      settle,
    });
  }
  if (verdict.outcome === "refused") {
    return shadowPollution({
      ok: false,
      stage: "settle",
      reason: reasonOf(body.errorReason, body.error) ?? `HTTP ${settle.status}`,
      verify,
      settle,
    });
  }
  return shadowPollution({
    ok: false,
    stage: "settle",
    outcomeUnknown: true,
    reason:
      `settle outcome unknown (HTTP ${settle.status}, ` +
      `${reasonOf(body?.errorReason, body?.error) ?? "no definitive success/failure in response"}): ` +
      "the payment may have landed — reconcile before retrying, a blind retry can double-pay",
    verify,
    settle,
  });
}
