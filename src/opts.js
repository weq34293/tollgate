// Shared exported-entry opts snapshot: one recipe for every
// public entry point (vault standalone/constructor/invoke-submit
// entries and the deploy-vault entries), so no surface grows a
// second, drifting copy of the unknown-key / extra-argument /
// throwing-getter discipline. Internal module: not part of the
// curated package API.
import { echoArg } from "./lint.js";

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
    try { snap[k] = opts[k]; } catch {
      throw new Error(
        `${name} argument ${k} must be readable; value not echoed`);
    }
  }
  return snap;
}
