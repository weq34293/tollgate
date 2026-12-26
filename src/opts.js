// Shared exported-entry opts snapshot: one recipe for every
// public entry point (vault standalone/constructor/invoke-submit
// entries and the deploy-vault entries), so no surface grows a
// second, drifting copy of the unknown-key / extra-argument /
// throwing-getter discipline. Internal module: not part of the
// curated package API.
import { checkStrKey, echoArg, fieldValue, shadowPollution } from "./lint.js";

/** Standalone exported-function opts discipline (2026-12-25
 *  probe): rotateAgent/setMerchantCap/getMerchantCap/
 *  approveSpend/rejectSpend/getPending destructured bare —
 *  unknown keys (a typo'd rpcURL believed to route to the
 *  operator's RPC while the public default served, a
 *  signerKeypair/agentKeypair believed to sign, an ownerKeypair
 *  on the read-only simulations) and extra positional arguments
 *  were silently ignored while the call proceeded, null threw
 *  an unnamed destructure TypeError, a throwing field getter
 *  threw the seed itself, newAgent/merchant rode the SDK's
 *  address error whole (seed/ANSI/huge/credentialed-URL/
 *  toString result), contractId rode "Invalid contract ID"
 *  whole after an RPC round-trip, a seed/ANSI sourceAccount
 *  was handed to getAccount (the seed transmitted to the RPC
 *  provider), capXlm leaked a seed-shaped prefix unnamed, and
 *  a junk ownerKeypair (seed string, missing, publicKey()
 *  returning/throwing a seed) failed unnamed or proceeded.
 *  Same snapshot philosophy as spendArgs/snapshotTtlOpts and
 *  the same checkStrKey/echoArg/ownerAddr/ownerAmount recipes;
 *  everything validates before any RPC. Honest zero cap-clear,
 *  digit-string/zero ids, C-address newAgent/merchant and the
 *  request-id refusal bytes are unchanged. */
export function standaloneOpts(name, opts, fields, rest, identity = null,
    takes = null) {
  if (rest.length)
    throw new Error(
      `${name} takes ${takes ??
        `one argument (the options object {${fields.join(", ")}})`}` +
      `; extra arguments are not accepted`);
  if (!opts || typeof opts !== "object" || Array.isArray(opts))
    throw new Error(
      `${name} arguments must be an object {${fields.join(", ")}}`);
  let keys;
  try { keys = Object.keys(opts); } catch {
    throw new Error(
      `${name} arguments must be a readable object; value not echoed`);
  }
  // Field budget (2026-12-26 spread probe): a huge-ownKeys
  // Proxy walked the unknown-key loop unbounded; honest opts
  // carry a handful of known fields (snapshotObject bound).
  if (keys.length > 10_000)
    throw new Error(
      `${name} arguments must be a readable object; value not echoed`);
  for (const k of keys) {
    if (identity?.[k] && !fields.includes(k))
      throw new Error(
        `${name} argument ${k} is not accepted: ${identity[k]}`);
    if ((k === "agentKeypair" || k === "signerKeypair"
        || k === "ownerKeypair") && !fields.includes(k))
      throw new Error(
        `${name} argument ${k} is not accepted: ` +
        (fields.includes("ownerKeypair")
          ? `the owner key is ownerKeypair`
          : `this is a read-only simulation and signs nothing — ` +
            `pass sourceAccount, any funded public key`));
    if (!fields.includes(k))
      throw new Error(
        `unknown ${name} argument ${echoArg(k)} (must be one of ` +
        `${fields.join("|")}); a typo'd argument must not ` +
        `silently drop what it meant to declare`);
  }
  const snap = {};
  for (const k of fields) {
    // fieldValue: Object.prototype pollution must not fill a
    // field the caller never supplied (polluted ownerKeypair/
    // rpcUrl rode in, 2026-12-26 probe); class-prototype
    // fields still read.
    try { snap[k] = fieldValue(opts, k); } catch {
      throw new Error(
        `${name} argument ${k} must be readable; value not echoed`);
    }
  }
  // Snapshot shadow (2026-12-27 probe): the wrapper is ours,
  // the field values stay caller identity.
  return shadowPollution(snap);
}

/** Kind-checked StrKey field (contractId/vaultId/tokenId are
 *  C..., sourceAccount is a funded G...): a wrong-kind or
 *  seed-shaped value refuses named before any RPC/signing, the
 *  seed never echoed, other junk through echoArg. Shared by the
 *  vault and facilitator entries — one copy, no drift. */
export function kindArg(name, field, value, kind, label) {
  if (typeof value !== "string" || value === "")
    throw new Error(
      `${name} argument ${field} must be a ${label} string`);
  const checked = checkStrKey(value);
  if (checked.kind === "secret")
    throw new Error(
      `${name} argument ${field} must be a ${label}, ` +
      `not a secret seed (S...): value not echoed`);
  if (checked.error || checked.kind !== kind)
    throw new Error(
      `${name} argument ${field} ${echoArg(value)} is not a valid ` +
      `${label}`);
  return value;
}

/** Keypair shape: publicKey()/sign() present and publicKey() a
 *  G... account, read/called once here so a seed-string, missing,
 *  or seed-returning/throwing keypair refuses named before RPC
 *  or signing instead of unnamed mid-flow (or the seed reaching
 *  an RPC provider / facilitator). Value never echoed. Shared by
 *  the vault (ownerKeypair/signer) and facilitator
 *  (agentKeypair) entries. */
export function keypairArg(name, value, field = "ownerKeypair") {
  let pub;
  try {
    if (!value || typeof value !== "object"
        || typeof value.publicKey !== "function"
        || typeof value.sign !== "function")
      throw new Error("shape");
    pub = value.publicKey();
  } catch {
    throw new Error(
      `${name} argument ${field} must be a Stellar keypair ` +
      `(publicKey()/sign()); value not echoed`);
  }
  const checked = typeof pub === "string" ? checkStrKey(pub) : {};
  if (checked.error || checked.kind !== "account")
    throw new Error(
      `${name} argument ${field} must be a Stellar keypair ` +
      `(publicKey() a G... account); value not echoed`);
  return value;
}

/** Exact seed shape (checksum-valid or shape-only): a secret
 *  pasted into a non-secret field (deploy source/network/wasm,
 *  facilitator apiKey/resource/URL) must refuse named, never be
 *  transmitted or rendered. */
export const seedShaped = (v) =>
  typeof v === "string"
  && (checkStrKey(v).kind === "secret" || /^S[A-Z2-7]{55}$/.test(v));
