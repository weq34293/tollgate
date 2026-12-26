// Deterministic intent binding: owner-declared purpose per merchant.
//
// The contract decides how much an agent may spend and to whom
// (allowlist, caps, velocity — on-chain, unbypassable). It cannot
// know what a payment is FOR. This module binds each payment to a
// purpose the owner declared in advance: per allowlisted merchant a
// category ("data-api"), optionally the resource hosts that purpose
// may be bought from and a per-intent amount ceiling tighter than
// the per-tx cap. The agent declares the intent of every payment;
// a mismatch is denied with the same typed {code, message, fix}
// shape as contract denials, before any spend gate runs.
//
// Honest scope: this is NOT semantic/LLM review. It does not judge
// whether "data-api" is a good purchase, and it runs off-chain in
// the buyer's stack — a compromised agent that skips this preflight
// is still bounded by the contract's allowlist/caps/velocity, it
// just loses the purpose check. What it catches deterministically:
// merchant substitution (paying the search merchant for data),
// purpose drift after a prompt injection talks the agent into a
// different category than the owner funded, resource-host swaps
// (the 402 quote points at a lookalike host), and price gouging
// above the owner's declared per-intent ceiling.
//
// Fail-closed, house style: unknown fields at any level throw named
// (a typo'd guard is never silently ignored), a malformed owner
// policy throws named instead of disabling checks, and every
// payment-side problem is a typed denial, never a pass. Amounts
// parse through amount.js, so representation never changes a
// verdict between declaring and spending.
//
// Wired into the real buyer paths, not just composable:
// payViaFacilitator({intentPolicy, intent}) checks before the
// policy preflight and any facilitator call,
// new VaultClient({intentPolicy}) gates spend/checkSpend/
// requestSpend before any RPC, and the MCP server takes the policy
// from the owner's TOLLGATE_INTENT_POLICY env (JSON, validated at
// startup) with intent {category, resourceUrl?} on the three spend
// tools. All opt-in: no policy wired means the old behavior
// exactly, and passing intent without a policy is refused named
// instead of being silently ignored.

import { parseStroops } from "./amount.js";
import { sanitizeErrorText, termSafe, showValue, snapshotObject,
  snapshotArray, guardJsonTree } from "./lint.js";

const POLICY_FIELDS = new Set(["merchants", "requireIntent"]);
const MERCHANT_FIELDS = new Set(["category", "maxAmount", "hosts"]);
const PAYMENT_FIELDS = new Set(["to", "amount", "amountStroops", "intent"]);
const INTENT_FIELDS = new Set(["category", "resourceUrl"]);

function rejectUnknown(obj, allowed, path) {
  for (const key of Object.keys(obj))
    if (!allowed.has(key))
      throw new Error(
        `${path}.${sanitizeErrorText(termSafe(key))} is not a known field (known: ` +
        `${[...allowed].join(", ")}) — refusing to ignore it`);
}

function normCategory(value, path) {
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`${path} must be a non-empty category string`);
  // NFC so composed and decomposed spellings of the same category
  // bind alike; homoglyphs still differ and mismatch.
  return value.trim().normalize("NFC").toLowerCase();
}

const HOST_LABELS =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// Normalize one owner-declared host to "hostname" or
// "hostname:port": IDN unicode and punycode spellings bind alike
// (URL parser punycodes), a trailing root dot is the same host,
// and a declared port binds exactly — no port declared means the
// https default, so a quote pointing at api.example.com:8443 is a
// different service than the owner funded, not the same host.
function normDeclaredHost(h, path) {
  let url = null;
  if (typeof h === "string" && h.trim() !== "" &&
      !/[\s/?#@\\]/.test(h.trim())) {
    try { url = new URL(`https://${h.trim()}`); } catch { url = null; }
  }
  const hostname = url?.hostname.replace(/\.$/, "") ?? "";
  if (!url || url.username || url.password ||
      !HOST_LABELS.test(hostname))
    throw new Error(`${path} entry ${showValue(h)} ` +
      "is not a bare hostname (no scheme, path, or credentials; " +
      "an explicit :port is allowed and binds exactly)");
  return url.port ? `${hostname}:${url.port}` : hostname;
}

// Validate + normalize the owner policy once per call (policies are
// small; correctness over caching). Throws named on any malformation.
function normalizePolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("intent policy must be an object");
  // Boundary snapshot (2026-12-26 probe): requireIntent was read
  // for its type check and again for the verdict (flip true ->
  // false disabled the guard), decl fields likewise, and a
  // throwing decl getter rode its seed out unnamed.
  policy = snapshotObject(policy, "owner intent declaration");
  rejectUnknown(policy, POLICY_FIELDS, "intentPolicy");
  let merchants = policy.merchants;
  if (merchants && typeof merchants === "object"
      && !Array.isArray(merchants))
    merchants = snapshotObject(merchants, "merchant intent declarations");
  if (!merchants || typeof merchants !== "object" ||
      Array.isArray(merchants) || Object.keys(merchants).length === 0)
    throw new Error(
      "intentPolicy.merchants must map each merchant address to " +
      "its declared purpose {category, maxAmount?, hosts?}");
  if (policy.requireIntent != null &&
      typeof policy.requireIntent !== "boolean")
    throw new Error("intentPolicy.requireIntent must be a boolean");
  const out = new Map();
  for (const [addr, rawDecl] of Object.entries(merchants)) {
    const decl = rawDecl && typeof rawDecl === "object"
        && !Array.isArray(rawDecl)
      ? snapshotObject(rawDecl, "merchant intent declaration")
      : rawDecl;
    if (decl && typeof decl === "object" && Array.isArray(decl.hosts))
      decl.hosts = snapshotArray(decl.hosts,
        "merchant intent declaration hosts");
    // A padded/empty key can never equal a payment's merchant:
    // name it at wiring instead of leaving a silently dead guard
    // that denies every payment as undeclared.
    if (addr === "" || addr !== addr.trim())
      throw new Error(
        `intentPolicy.merchants key ${sanitizeErrorText(termSafe(JSON.stringify(addr)))} is ` +
        "empty or whitespace-padded and can never match a " +
        "payment merchant — refusing a dead guard");
    const path = `intentPolicy.merchants.${sanitizeErrorText(termSafe(addr))}`;
    if (!decl || typeof decl !== "object" || Array.isArray(decl))
      throw new Error(`${path} must be an object {category, ...}`);
    rejectUnknown(decl, MERCHANT_FIELDS, path);
    const category = normCategory(decl.category, `${path}.category`);
    let maxStroops = null;
    if (decl.maxAmount != null) {
      try { maxStroops = parseStroops(decl.maxAmount); }
      catch (e) {
        throw new Error(`${path}.maxAmount: ${sanitizeErrorText(e)}`);
      }
      if (maxStroops <= 0n)
        throw new Error(`${path}.maxAmount must be positive`);
    }
    let hosts = null;
    if (decl.hosts != null) {
      if (!Array.isArray(decl.hosts) || decl.hosts.length === 0)
        throw new Error(`${path}.hosts must be a non-empty array ` +
          "of bare hostnames");
      hosts = decl.hosts.map((h) =>
        normDeclaredHost(h, `${path}.hosts`));
    }
    out.set(addr, { category, maxStroops, hosts });
  }
  return { merchants: out,
           requireIntent: policy.requireIntent ?? true };
}

// Direct-return guard (2026-12-27 probe): verdicts stringified
// by a library caller rode later Object.prototype.toJSON
// pollution. validateIntentPolicy still returns the caller's
// policy by identity and a gate's own result passes through
// untouched — caller-owned surfaces, pinned in the trust test.
const deny = (code, message, fix) =>
  guardJsonTree({ ok: false, denied: { code, message, fix } });
const okVerdict = () => guardJsonTree({ ok: true });

// Amount echo for the INTENT_AMOUNT_INVALID denial: `amount` keeps
// the JSON rendering via showValue's primitive gate; the
// amountStroops branch keeps its quoted String() rendering
// ("-5" for -5n, "null"/"undefined" when absent) for
// bigint/string/number/boolean/null/undefined only — bare
// String(amountStroops) ran an evil toString and echoed Symbol
// descriptions / function source (2026-12-26 probe).
const shownAmount = (amount, amountStroops) => amount != null
  ? showValue(amount)
  : amountStroops == null || typeof amountStroops === "bigint"
      || typeof amountStroops === "string"
      || typeof amountStroops === "number"
      || typeof amountStroops === "boolean"
    ? sanitizeErrorText(termSafe(JSON.stringify(String(amountStroops))))
    : "(value not echoed)";

/**
 * Validate an owner intent policy at wiring time (VaultClient
 * constructor, payViaFacilitator entry): throws named on any
 * malformation so a typo'd guard fails where it is wired, never
 * silently mid-payment. Returns the policy unchanged.
 */
export function validateIntentPolicy(intentPolicy) {
  normalizePolicy(intentPolicy);
  return intentPolicy;
}

/**
 * Check one payment against the owner's declared purposes.
 * intentPolicy: { merchants: { [address]: { category,
 *                   maxAmount?, hosts? } }, requireIntent? }
 * payment: { to, amount | amountStroops, intent?: { category,
 *            resourceUrl? } } — amount is the XLM decimal,
 *            amountStroops the exact BigInt the facilitator path
 *            already carries; exactly one of the two.
 * Returns {ok:true} or {ok:false, denied:{code,message,fix}}.
 * Throws (named) only on a malformed owner policy or unknown
 * fields — owner config errors must never read as a pass.
 */
export function checkIntent(intentPolicy, payment) {
  const policy = normalizePolicy(intentPolicy);
  if (!payment || typeof payment !== "object" ||
      Array.isArray(payment))
    throw new Error("payment must be an object {to, amount, intent?}");
  payment = snapshotObject(payment, "payment");
  rejectUnknown(payment, PAYMENT_FIELDS, "payment");
  const { to, amount, amountStroops } = payment;
  let intent = payment.intent;
  if (intent && typeof intent === "object" && !Array.isArray(intent))
    intent = snapshotObject(intent, "payment.intent");
  if (typeof to !== "string" || to === "")
    throw new Error("payment.to must be a merchant address string");
  if (amount != null && amountStroops != null)
    throw new Error("payment.amount and payment.amountStroops are " +
      "both set — declare the amount once, in one unit");

  let stroops;
  if (amountStroops != null) {
    stroops = typeof amountStroops === "bigint" ? amountStroops : null;
  } else {
    try { stroops = parseStroops(amount); }
    catch { stroops = null; }
  }
  if (stroops === null || stroops <= 0n)
    return deny("INTENT_AMOUNT_INVALID",
      `amount ${shownAmount(amount, amountStroops)} ` +
      "is not a positive stroop-exact amount",
      "declare the exact positive amount from the merchant quote");

  const decl = policy.merchants.get(to);
  if (!decl) {
    if (!policy.requireIntent) return okVerdict();
    return deny("INTENT_UNDECLARED_MERCHANT",
      `no purpose declared for merchant ${sanitizeErrorText(termSafe(to))}`,
      "ask the owner to declare what this merchant is for " +
      "(category, hosts, ceiling) before paying it");
  }
  if (intent == null) {
    if (!policy.requireIntent) return okVerdict();
    return deny("INTENT_MISSING",
      `payment to ${sanitizeErrorText(termSafe(to))} declares no intent; the owner funded it ` +
      `for "${decl.category}"`,
      `declare intent {category: "${sanitizeErrorText(termSafe(decl.category))}", resourceUrl} ` +
      "so the payment can be bound to its declared purpose");
  }
  if (typeof intent !== "object" || Array.isArray(intent))
    throw new Error("payment.intent must be an object " +
      "{category, resourceUrl?}");
  rejectUnknown(intent, INTENT_FIELDS, "payment.intent");

  let category;
  try { category = normCategory(intent.category,
                                 "payment.intent.category"); }
  catch {
    return deny("INTENT_CATEGORY_MISMATCH",
      "declared intent has no category",
      `declare the purpose category the owner funded: ` +
      `"${decl.category}"`);
  }
  if (category !== decl.category)
    return deny("INTENT_CATEGORY_MISMATCH",
      `intent category "${sanitizeErrorText(termSafe(category))}" does not match the purpose ` +
      `the owner declared for ${sanitizeErrorText(termSafe(to))}: "${sanitizeErrorText(termSafe(decl.category))}"`,
      `only pay ${sanitizeErrorText(termSafe(to))} for "${sanitizeErrorText(termSafe(decl.category))}"; a different purpose ` +
      "needs the owner to declare it first");

  if (decl.maxStroops !== null && stroops > decl.maxStroops)
    return deny("INTENT_AMOUNT_ABOVE_DECLARED",
      `amount exceeds the owner's per-intent ceiling for ` +
      `"${sanitizeErrorText(termSafe(decl.category))}" payments to ${sanitizeErrorText(termSafe(to))}`,
      "buy a smaller unit, or ask the owner to raise the " +
      "declared per-intent ceiling");

  if (decl.hosts !== null) {
    let host = null;
    // String only, never coerced: an array/object with a helpful
    // toString must not pass here while the MCP boundary rejects
    // the same intent — one verdict on every path. The port binds
    // too (explicit :443 normalizes away in the URL parser), and
    // a trailing root dot is the same host.
    const resourceUrl = intent.resourceUrl;
    try {
      if (typeof resourceUrl !== "string")
        throw new Error("resourceUrl is not a string");
      const url = new URL(resourceUrl);
      if (url.protocol === "https:" && !url.username &&
          !url.password)
        host = url.hostname.replace(/\.$/, "") +
          (url.port ? `:${url.port}` : "");
    } catch { host = null; }
    if (host === null || !decl.hosts.includes(host))
      return deny("INTENT_HOST_MISMATCH",
        `resource ${showValue(resourceUrl)} ` +
        `is not on a host the owner declared for "${sanitizeErrorText(termSafe(decl.category))}" ` +
        `(${decl.hosts.join(", ")})`,
        "fetch the resource from a declared https host; a " +
        "lookalike host in a 402 quote is a substitution attempt");
  }
  return okVerdict();
}

/**
 * Compose intent binding in front of a spend gate (the quickstart's
 * policyGate shape, or a VaultClient.spend wrapper): an intent
 * denial returns {ok:false, denied} and the gate is never called,
 * so no spend is attempted for an undeclared purpose.
 * gate: async (to, amount) => {ok, ...}
 * Returns async (to, amount, intent) => same shape as gate.
 */
export function withIntentGate(gate, intentPolicy) {
  if (typeof gate !== "function")
    throw new Error("withIntentGate: gate must be a function");
  normalizePolicy(intentPolicy); // fail at wiring time, not mid-loop
  return async (to, amount, intent) => {
    const verdict = checkIntent(intentPolicy, { to, amount, intent });
    if (!verdict.ok) return verdict;
    return gate(to, amount);
  };
}
