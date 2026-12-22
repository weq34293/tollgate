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
import * as StellarSdk from "@stellar/stellar-sdk";
import { checkStrKey } from "./lint.js";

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

function strictDecimal(name, raw, expectation) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `${name} must be a decimal integer ${expectation}, ` +
      `got ${JSON.stringify(raw)}; unset it to use the default`);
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
      `got ${JSON.stringify(raw)}; unset it to use the default`);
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
      `got ${JSON.stringify(raw)}; unset it to use the default`);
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
export function parseDemoJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} is not valid JSON (${e.message}); fix or regenerate it before running the demo`);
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
    problems.push(`network must be "testnet" (this demo settles testnet only), got ${JSON.stringify(dep.network)}`);
  for (const [field, kind, labelKind] of DEPLOYMENT_FIELDS) {
    const r = checkStrKey(dep[field]);
    if (r.kind !== kind || r.error)
      problems.push(`${field} must be a valid ${labelKind} StrKey, got ${JSON.stringify(dep[field] ?? null)}`);
  }
  if (problems.length)
    throw new Error(`${label} is not a usable facilitator deployment: ${problems.join("; ")}; fix or regenerate it before running the demo (nothing was signed or settled)`);
  return dep;
}

export function validateFacilitatorEvidence(evidence, dep, label = "demo/facilitator-evidence.json") {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      !Array.isArray(evidence.attempts))
    throw new Error(`${label} must be an object with an attempts array; fix it or archive/rename it to start a fresh evidence file (nothing was signed or settled)`);
  if (evidence.vault !== undefined && evidence.vault !== dep.contractId)
    throw new Error(`${label} is labelled for vault ${evidence.vault}, but the deployment vault is ${dep.contractId}; archive or rename the old evidence file instead of appending this vault's attempts under another vault's label (nothing was signed or settled)`);
  return evidence;
}
