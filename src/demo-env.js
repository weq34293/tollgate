// Env configuration for the demos: fail closed, named, and BEFORE
// any secret is read, any network call, or any spend.
//
// The demos used to parse numerics with bare BigInt()/Number():
// AMOUNT_STROOPS="" became 0n and "0x10" became 16 stroops (a silent
// wrong-amount settle), "1e5"/"abc" died as an unnamed SyntaxError,
// TIMEOUT_MS=abc became NaN and surfaced as an unnamed RangeError
// from AbortSignal.timeout after the payment was already built, and
// TIMEOUT_MS above 2^31-1 overflowed Node's timer to 1 ms. Missing
// env in the approval/usdc demos died inside the SDK with
// "TypeError: encoded argument must be of type String", naming no
// variable. Numeric parsing also ran after the secret read, so a
// bad number was masked by a missing-secret error.
//
// Rules (mirroring ttl-keeper/notify strict-decimal parsing):
// - numerics are strict decimal digits only; unset means default,
//   set-but-empty/malformed/out-of-bounds is a named config error;
// - required env is checked for presence (all missing named at
//   once) before anything else happens;
// - secrets are parsed through needSecret/optionalSecret so a
//   malformed value names its variable and never echoes the value.
import { readTextFileBounded } from "./safe-read.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { checkStrKey, echoArg, sanitizeErrorText, termSafe,
  errorMessageOf, showValue, guardJsonTree, shadowPollution }
  from "./lint.js";

const I128_MAX = 2n ** 127n - 1n;
// Node timers overflow above 2^31-1 ms (warning + clamped to 1 ms),
// and AbortSignal.timeout rejects NaN/negative with an unnamed
// RangeError; bound timeouts to what the runtime actually honors.
const MAX_TIMEOUT_MS = 2_147_483_647;

function missing(names, hint) {
  return new Error(
    `set ${names.join(", ")}${hint ? ` (${hint})` : ""}`);
}

// Presence check for every required variable at once: the operator
// fixes the whole config in one pass instead of one stack per run.
export function assertEnvPresent(names, env = process.env, hint = "") {
  const absent = names.filter((n) => !env[n]);
  if (absent.length) throw missing(absent, hint);
}

export function needEnv(name, env = process.env, hint = "") {
  if (!env[name]) throw missing([name], hint);
  return env[name];
}

// Env values are strings from process.env; a JS-API env object can
// carry anything, and the digit regex coerced raw before the echo
// ever ran — an evil toString ran (a digit-returning one was even
// accepted as the value), Symbol crashed unnamed, and the
// JSON.stringify echo ran toJSON / crashed on BigInt/circular
// (2026-12-26 probe). Only string/number/bigint raw (the shapes
// that worked) reach coercion; a bigint renders quoted, as the
// amountStroops echo does, instead of crashing JSON.stringify.
const shownRaw = (raw) => sanitizeErrorText(echoArg(
  JSON.stringify(typeof raw === "bigint" ? String(raw) : raw)));

function strictDecimal(name, raw, expectation) {
  if (typeof raw !== "string" && typeof raw !== "number"
      && typeof raw !== "bigint") {
    throw new Error(
      `${name} must be a decimal integer ${expectation}, ` +
      `got (value not echoed); unset it to use the default`);
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `${name} must be a decimal integer ${expectation}, ` +
      `got ${shownRaw(raw)}; unset it to use the default`);
  }
  return raw;
}

// Optional BigInt env (e.g. AMOUNT_STROOPS): default only when
// unset; bounds default to a positive i128 (the contract amount
// type), so an over-i128 value fails named here, not in XDR encoding.
export function envBigInt(name, defaultValue, { env = process.env, min = 1n, max = I128_MAX } = {}) {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  strictDecimal(name, raw, `between ${min} and ${max}`);
  const value = BigInt(raw);
  if (value < min || value > max) {
    throw new Error(
      `${name} must be a decimal integer between ${min} and ${max}, ` +
      `got ${shownRaw(raw)}; unset it to use the default`);
  }
  return value;
}

// Optional integer env (e.g. TIMEOUT_MS, MAX_TIMEOUT_SECONDS):
// default only when unset; default bounds are a positive timeout
// Node honors without overflow.
export function envInt(name, defaultValue, { env = process.env, min = 1, max = MAX_TIMEOUT_MS } = {}) {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  strictDecimal(name, raw, `between ${min} and ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `${name} must be a decimal integer between ${min} and ${max}, ` +
      `got ${shownRaw(raw)}; unset it to use the default`);
  }
  return value;
}

function parseSecret(name, raw) {
  try {
    return StellarSdk.Keypair.fromSecret(raw);
  } catch {
    // Never echo the value: it may be a real secret with a typo.
    throw new Error(
      `${name} is set but is not a valid Stellar secret key ` +
      `(expected an S... strkey); value not shown`);
  }
}

export function needSecret(name, env = process.env, hint = "") {
  return parseSecret(name, needEnv(name, env, hint));
}

// Optional secret: unset/empty means absent; set-but-malformed is a
// named error up front, not an SDK stack after earlier steps ran.
export function optionalSecret(name, env = process.env) {
  if (!env[name]) return null;
  return parseSecret(name, env[name]);
}

// ---- demo deployment/evidence files ---------------------------------
// The facilitator demo trusted demo/native-x402-deployment.json and
// demo/facilitator-evidence.json blindly: merchant set to the token
// contract built a payment paying the token contract itself, a
// missing merchant died late in the SDK after secret + RPC, a missing
// agent blamed the secret, network:"mainnet" was ignored, malformed
// JSON named no file, non-array attempts died as an unnamed
// TypeError, and attempts for a new vault were appended to an
// evidence file still labelled with the previous vault. Validate
// shape/kinds up front, named, before any secret/network/spend.
// "got" echo for a deployment/evidence field value: lint's
// showValue primitive gate — a seed pasted as merchant/network/
// name rode whole before shared redaction (2026-12-24 probe), and
// sanitize-after-JSON.stringify still ran an evil value's toJSON
// / crashed on BigInt/circular via the JS-API validators
// (2026-12-26 probe); honest primitives pass byte-identical.
const got = showValue;

export function parseDemoJson(text, label) {
  try {
    // Direct-return guard (2026-12-27 probe): the parsed tree
    // is fresh JSON data; readOptionalDemoJson rides this.
    return guardJsonTree(JSON.parse(text));
  } catch {
    // No V8 detail: its excerpt echoes the file's first bytes (a
    // seed prefix rode it), as mcp intent policy already learned.
    throw new Error(`${label} is not valid JSON; fix or regenerate it before running the demo`);
  }
}

const DEPLOYMENT_FIELDS = [
  ["contractId", "contract", "contract (C...)"],
  ["token", "contract", "contract (C...)"],
  ["merchant", "account", "account (G...)"],
  ["agent", "account", "account (G...)"],
];

export function validateFacilitatorDeployment(dep, label = "demo/native-x402-deployment.json") {
  if (!dep || typeof dep !== "object" || Array.isArray(dep))
    throw new Error(`${label} must contain a deployment object with contractId/token/merchant/agent; regenerate it with demo/native-x402-demo.js`);
  const problems = [];
  if (dep.network !== undefined && dep.network !== "testnet")
    problems.push(`network must be "testnet" (this demo settles testnet only), got ${got(dep.network)}`);
  for (const [field, kind, labelKind] of DEPLOYMENT_FIELDS) {
    const r = checkStrKey(dep[field]);
    if (r.kind !== kind || r.error)
      problems.push(`${field} must be a valid ${labelKind} StrKey, got ${got(dep[field])}`);
  }
  if (problems.length)
    throw new Error(`${label} is not a usable facilitator deployment: ${problems.join("; ")}; fix or regenerate it before running the demo (nothing was signed or settled)`);
  return dep;
}

export function validateFacilitatorEvidence(evidence, dep, label = "demo/facilitator-evidence.json") {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      !Array.isArray(evidence.attempts))
    throw new Error(`${label} must be an object with an attempts array; fix it or archive/rename it to start a fresh evidence file (nothing was signed or settled)`);
  // dep null = shape only (verify-live filters attempts by payer,
  // so a historical vault label is evidence, not an error there).
  if (dep && evidence.vault !== undefined && evidence.vault !== dep.contractId)
    throw new Error(`${label} is labelled for vault ${sanitizeErrorText(termSafe(evidence.vault))}, but the deployment vault is ${sanitizeErrorText(termSafe(dep.contractId))}; archive or rename the old evidence file instead of appending this vault's attempts under another vault's label (nothing was signed or settled)`);
  return evidence;
}

// The remaining demos trusted their files the same way (2026-12-22
// probe): vault-demo's shipped vault-deployment.json has no stranger
// field, so step 2 spend({to: undefined}) died unnamed after step
// 1's RPC; merchant set to the token contract passed client
// encoding in vault-demo and selectQuote accepted payTo = token
// contract in x402-merchant (only the on-chain allowlist would
// deny, after a submitted tx); contractId as an account/missing and
// merchant missing died as unnamed SDK errors after the secret
// read + an RPC call (x402-merchant read the file after the
// secret); network:"mainnet" was ignored. verify-live swallowed a
// malformed vault-deployment.json silently (latest vault never
// checked, all-PASS possible), pushed invalid fields into the
// fleet to die unnamed under its "could not reach RPC" banner,
// crashed unnamed on a malformed/non-array vaults.json, verified
// zero evidence txs when native steps was missing/a string yet
// could still PASS, silently swallowed malformed facilitator
// evidence, and threw an unnamed TypeError on fleet-native
// steps-as-string. Same discipline: validate shape/kinds named,
// before secret/network/spend; a present-but-broken optional file
// is an error, only a genuinely absent one may skip.
export function readOptionalDemoJson(url, label) {
  // The label interpolates into the refusal raw: an evil label's
  // toString rode out / threw raw, and whatever the url path
  // coercion threw was read bare (e?.code, e.message) in the catch
  // (2026-12-26 probe). String label named, code read once safely,
  // message through errorMessageOf before the same termSafe-then-
  // sanitize order honest bytes always had.
  if (typeof label !== "string")
    throw new Error("readOptionalDemoJson label must be a string; " +
      "value not echoed");
  let text;
  try {
    text = readTextFileBounded(url, label, { parentMustNotBeSymlink: true });
  } catch (e) {
    let code;
    try { code = e?.code; } catch { code = undefined; }
    if (code === "ENOENT") return null;
    throw new Error(`${label} could not be read (${sanitizeErrorText(termSafe(errorMessageOf(e) ?? "unknown error"))})`);
  }
  return parseDemoJson(text, label);
}

const VAULT_DEPLOYMENT_FIELDS = {
  contractId: ["contract", "contract (C...)"],
  token: ["contract", "contract (C...)"],
  merchant: ["account", "account (G...)"],
  agent: ["account", "account (G...)"],
  stranger: ["account", "account (G...)"],
  owner: ["account", "account (G...)"],
};

function fieldProblems(obj, fields, require) {
  const problems = [];
  for (const field of Object.keys(fields)) {
    if (obj[field] === undefined && !require.includes(field)) continue;
    const [kind, labelKind] = fields[field];
    const r = checkStrKey(obj[field]);
    if (r.kind !== kind || r.error)
      problems.push(`${field} must be a valid ${labelKind} StrKey, got ${got(obj[field])}`);
  }
  return problems;
}

export function validateVaultDeployment(dep, label = "demo/vault-deployment.json",
  { require = ["contractId", "merchant"] } = {}) {
  if (!dep || typeof dep !== "object" || Array.isArray(dep))
    throw new Error(`${label} must contain a deployment object with contractId/merchant; regenerate it with scripts/deploy-testnet.sh`);
  const problems = [];
  if (dep.network !== undefined && dep.network !== "testnet")
    problems.push(`network must be "testnet" (this demo settles testnet only), got ${got(dep.network)}`);
  problems.push(...fieldProblems(dep, VAULT_DEPLOYMENT_FIELDS, require));
  if (problems.length)
    throw new Error(`${label} is not a usable vault deployment: ${problems.join("; ")}; fix or regenerate it before running the demo (nothing was signed or settled)`);
  return dep;
}

export function validateFleetRegistry(fleet, label = "demo/vaults.json") {
  if (!Array.isArray(fleet))
    throw new Error(`${label} must contain an array of fleet vault entries; fix or regenerate it before running the demo`);
  const problems = [];
  const seenNames = new Set();
  fleet.forEach((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`entry ${i} must be an object with name/contractId/agent`);
      return;
    }
    // name keys the secret env var (force-denials), the fleet
    // lookup (fleet-native) and the dashboard label; a missing or
    // duplicated name silently skipped/misrouted entries before.
    if (typeof entry.name !== "string" || !entry.name)
      problems.push(`entry ${i}: name must be a non-empty string, got ${got(entry.name)}`);
    else if (seenNames.has(entry.name))
      problems.push(`entry ${i}: duplicate fleet entry name ${got(entry.name)}`);
    else seenNames.add(entry.name);
    for (const p of fieldProblems(entry, {
      contractId: VAULT_DEPLOYMENT_FIELDS.contractId,
      agent: VAULT_DEPLOYMENT_FIELDS.agent,
      merchant: VAULT_DEPLOYMENT_FIELDS.merchant,
    }, ["contractId", "agent"]))
      problems.push(`entry ${i} (${sanitizeErrorText(termSafe(entry.name ?? "unnamed"))}): ${p}`);
  });
  if (problems.length)
    throw new Error(`${label} is not a usable fleet registry: ${problems.join("; ")}; fix or regenerate it before running the demo`);
  return fleet;
}

export function validateNativeX402Evidence(ev, label = "demo/native-x402-deployment.json") {
  if (!ev || typeof ev !== "object" || Array.isArray(ev))
    throw new Error(`${label} must contain a native x402 deployment object with contractId/token/merchant/steps; regenerate it with demo/native-x402-demo.js`);
  const problems = fieldProblems(ev, {
    contractId: VAULT_DEPLOYMENT_FIELDS.contractId,
    token: VAULT_DEPLOYMENT_FIELDS.token,
    merchant: VAULT_DEPLOYMENT_FIELDS.merchant,
    agent: VAULT_DEPLOYMENT_FIELDS.agent,
  }, ["contractId", "token", "merchant"]);
  if (!Array.isArray(ev.steps))
    problems.push(`steps must be an array of evidence steps, got ${got(ev.steps)}`);
  if (problems.length)
    throw new Error(`${label} is not usable native x402 evidence: ${problems.join("; ")}; fix or regenerate it (no evidence was verified from it)`);
  return ev;
}

export function validateFleetNativeEvidence(fev, label = "demo/fleet-native-evidence.json") {
  if (!fev || typeof fev !== "object" || Array.isArray(fev))
    throw new Error(`${label} must contain a fleet native x402 evidence object with vault/steps; regenerate it with demo/fleet-native-demo.js`);
  const problems = fieldProblems(fev, {
    vault: VAULT_DEPLOYMENT_FIELDS.contractId,
    merchant: VAULT_DEPLOYMENT_FIELDS.merchant,
    agent: VAULT_DEPLOYMENT_FIELDS.agent,
  }, ["vault"]);
  if (!Array.isArray(fev.steps))
    problems.push(`steps must be an array of evidence steps, got ${got(fev.steps)}`);
  if (problems.length)
    throw new Error(`${label} is not usable fleet native x402 evidence: ${problems.join("; ")}; fix or regenerate it (no evidence was verified from it)`);
  return fev;
}

// Fleet-native settle selection (2026-12-23 probe): verify-live
// picked its settle step with two bare finds — any step with
// settle.body.success, else any step with txStatus SUCCESS — so a
// success body naming a different transaction than txHash, a
// payer that was another vault, a junk hash, and even a
// denial-labelled SUCCESS step all selected for the Horizon
// check, and a null step crashed unnamed. Selection binds the
// step kind the writer actually emits (demo/fleet-native-demo.js):
// a facilitator settle whose body success names this txHash and
// this vault as payer, else the merchant-direct fallback step
// confirmed SUCCESS for this vault. Anything else is no settle
// evidence (null) — the caller FAILs a present file with none,
// only a genuinely absent file may SKIP.
export function fleetNativeSettleStep(fev) {
  const steps = Array.isArray(fev?.steps) ? fev.steps : [];
  const usable = steps.filter(
    (s) => s && typeof s === "object" && !Array.isArray(s)
      && s.payer === fev.vault
      && typeof s.txHash === "string" && /^[0-9a-f]{64}$/i.test(s.txHash));
  return usable.find((s) => s.label === "facilitator settle"
      && s.settle?.body?.success === true
      && s.settle.body.transaction === s.txHash
      && (s.settle.body.payer === undefined
        || s.settle.body.payer === fev.vault))
    ?? usable.find((s) => s.label === "merchant-direct settle (facilitator fallback)"
      && s.txStatus === "SUCCESS")
    ?? null;
}

// Facilitator-evidence settle selection (2026-12-23 probe):
// verify-live looped demo/facilitator-evidence.json attempts with
// a bare continue and recorded no check when nothing matched, so
// a present file with no bound successful settle for this vault
// (attempts empty, only rejections/interrupted runs, a success
// body with no transaction, successes only for another payer)
// was indistinguishable from an absent file — which did not even
// print a SKIP — and the run could exit 0 all-PASS with no
// facilitator settle ever verified. Junk/non-string transaction
// values, a settle body naming another payer, and an
// error-status settle carrying a success body were all selected
// for the Horizon check; a null attempt died unnamed and aborted
// the remaining attempts. Selection binds the shape the writer
// emits (demo/facilitator-demo.js): this vault as attempt payer,
// settle body success naming a 64-hex transaction and (when
// present) this vault as body payer, settle status (when
// present) 2xx. Anything else selects nothing — the caller
// FAILs a present file with no bound settle, only a genuinely
// absent file may SKIP.
export function facilitatorSettleAttempts(fev, vaultId) {
  const attempts = Array.isArray(fev?.attempts) ? fev.attempts : [];
  // Array shadow (2026-12-27 probe); elements stay caller
  // identity, as fleetNativeSettleStep's step does.
  return shadowPollution(attempts.filter((a) =>
    a && typeof a === "object" && !Array.isArray(a)
    && a.payer === vaultId
    && a.settle?.body?.success === true
    && typeof a.settle.body.transaction === "string"
    && /^[0-9a-f]{64}$/i.test(a.settle.body.transaction)
    && (a.settle.body.payer === undefined
      || a.settle.body.payer === vaultId)
    && (a.settle.status === undefined
      || (Number.isInteger(a.settle.status)
        && a.settle.status >= 200 && a.settle.status < 300))));
}

// Native x402 steps selection (2026-12-23 probe): verify-live
// looped demo/native-x402-deployment.json steps with a bare
// continue and recorded no check when no step carried a txHash,
// so a present file with steps empty, only the simulation-only
// step, or only FAILED denials could exit 0 all-PASS with no
// native settle ever verified. Junk/non-string hashes were sent
// to Horizon, a missing/junk txStatus was read as "expected
// FAILED" (a failed tx labelled "compliant settle" PASSed as a
// denial), a string errorCode could never match the re-decoded
// code, a null step died unnamed and aborted later sections, and
// string/number steps skipped silently. Selection binds the
// shape the writer emits (demo/native-x402-demo.js): the
// "compliant settle" SUCCESS step (64-hex hash, no errorCode),
// "<x> denial" FAILED steps (64-hex hash, positive-integer
// errorCode), and the simulation-only step (label, no tx
// fields). Anything else is unbound — the caller FAILs a present
// file with no bound successful settle or with unbound recorded
// steps; only a genuinely absent file may SKIP.
export function nativeX402EvidenceSteps(ev) {
  const steps = Array.isArray(ev?.steps) ? ev.steps : [];
  const txSteps = [];
  const unbound = [];
  for (const s of steps) {
    const labelled = s && typeof s === "object" && !Array.isArray(s)
      && typeof s.label === "string" && s.label.length > 0;
    const boundTx = labelled
      && typeof s.txHash === "string" && /^[0-9a-f]{64}$/i.test(s.txHash)
      && ((s.label === "compliant settle" && s.txStatus === "SUCCESS"
          && s.errorCode === undefined)
        || (s.label.endsWith(" denial") && s.txStatus === "FAILED"
          && Number.isInteger(s.errorCode) && s.errorCode > 0));
    const simOnly = labelled && s.txHash === undefined
      && s.txStatus === undefined && s.errorCode === undefined;
    if (boundTx) txSteps.push(s);
    else if (!simOnly) unbound.push(s);
  }
  // Wrapper/array shadows (2026-12-27 probe); step elements
  // stay caller identity.
  return shadowPollution({ txSteps: shadowPollution(txSteps),
    unbound: shadowPollution(unbound) });
}

// force-denials plan (2026-12-22 probe): entries without merchant,
// with unknown names, or with no name at all were filtered out of
// the plan, so a registry where nothing matched exited 0 having
// submitted no denied spend — a fake-green audit trail. A known
// fleet entry missing its merchant, or a plan with nothing to
// force, refuses named before any secret is read. Unknown names
// stay allowed (approval-agent's denial is forced elsewhere).
export function forceDenialPlan(fleet, attemptsFor) {
  const known = Object.keys(attemptsFor(undefined));
  const problems = [];
  const planned = [];
  for (const entry of fleet) {
    if (!known.includes(entry.name)) continue;
    if (!entry.merchant) {
      problems.push(`${sanitizeErrorText(termSafe(entry.name))} has no merchant in demo/vaults.json, so its denied spends cannot be planned`);
      continue;
    }
    // Element shadow (2026-12-27 probe); entry/attempts stay
    // caller identity.
    planned.push(shadowPollution(
      { entry, attempts: attemptsFor(entry.merchant)[entry.name] }));
  }
  if (problems.length)
    throw new Error(`demo/vaults.json is not usable for force-denials: ${problems.join("; ")}; fix or regenerate it before running the demo (nothing was submitted)`);
  if (!planned.length)
    throw new Error(`no fleet entries to force denials for in demo/vaults.json (expected at least one of ${known.join(", ")} with a merchant); refusing to exit green having submitted nothing`);
  return shadowPollution(planned);
}
