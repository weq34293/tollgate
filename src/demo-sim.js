// Simulation handling for the demo scripts (approval-demo,
// force-denials, native-x402-demo, verify-live, fleet-native-demo).
//
// The scripts used to run the bare SDK isSimulationError
// ("error" in sim) into assembleTransaction / sim.result.retval:
// a null/primitive sim threw unnamed in the check itself, {}
// / [] / {result:{}} threw unnamed inside assemble ("reading
// 'auth'") or the retval read, a throwing result.auth getter
// rode its seed out raw, verify-live/fleet threw
// `new Error(sim.error)` (seed echoed whole, {error:undefined}
// an empty unnamed throw), the denial-code fallback
// String(sim.error) called an arbitrary toString and minted a
// typed code from it, and simulatePayment answered {ok:true}
// for sim={} — a compliant-payment pass minted from garbage
// (2026-12-25 probe). The RPC may be bring-your-own
// (TOLLGATE_RPC_URL), so its sim answer is untrusted exactly
// like the src paths: reuse their criteria (isSimError /
// assertSimSuccess / assertSimRetval / simResultNative from
// vault.js) and read sim.error once, only as a string, like
// simErrorDenied. Garbage names the failure; nothing is signed
// or submitted on it; honest sim answers and honest error text
// (each call site's prefix included) are byte-identical.
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  isSimError, assertSimSuccess, assertSimRetval, simResultNative,
  extractContractErrorCode,
} from "./vault.js";
import { sanitizeErrorText, shadowPollution } from "./lint.js";

export { isSimError as demoSimIsError,
  assertSimSuccess as demoSimAssertSuccess };

/** sim.error read once, only as a string: a throwing getter or a
 *  non-string (evil toString, Symbol, array, undefined) is no
 *  readable text, never a coercion. */
function simErrorString(sim) {
  let text;
  try { text = sim.error; } catch { return undefined; }
  return typeof text === "string" ? text : undefined;
}

/** Sanitized sim error text for a throw/evidence field: honest
 *  text byte-identical, unreadable/non-string the named
 *  "unknown error". */
export function demoSimErrorText(sim) {
  const text = simErrorString(sim);
  return text === undefined ? "unknown error" : sanitizeErrorText(text);
}

/** Assemble a simulated tx for signing/submission. An error
 *  answer throws `${deniedPrefix}${error text}` (the call sites'
 *  historical wording); a success-shaped garbage names the
 *  malformed shape before anything is signed, with the assemble
 *  wrap as backstop for deeper garbage (auth of the wrong shape,
 *  a throwing auth getter) — sanitized, never the seed raw. */
export function demoSimAssemble(tx, sim, deniedPrefix) {
  if (isSimError(sim))
    throw new Error(`${deniedPrefix}${demoSimErrorText(sim)}`);
  const simSnap = assertSimSuccess(sim);
  try {
    return StellarSdk.rpc.assembleTransaction(tx, simSnap).build();
  } catch (e) {
    throw new Error(`assemble transaction failed: ${sanitizeErrorText(e)}`);
  }
}

/** Native value of a read-only simulation (the demos' readCall):
 *  an error answer throws its sanitized text, a garbage success
 *  names the malformed shape instead of throwing unnamed on
 *  sim.result.retval. */
export function demoSimResultNative(sim) {
  if (isSimError(sim)) throw new Error(demoSimErrorText(sim));
  return simResultNative(sim);
}

/** Enforce-mode payment simulation verdict (the facilitator
 *  /verify equivalent): {ok:true} only on a real success shape
 *  (result + transactionData builder + decodable retval — a
 *  garbage success throws the named malformed shape, never a
 *  minted pass), {ok:false, errorCode, error} on an error
 *  answer. The code comes from the diagnostic events, else the
 *  error text read once as a string (first u32-valid match,
 *  like parseContractError); a non-string error mints no code. */
export function demoSimDenialOrOk(sim, contractId) {
  if (!isSimError(sim)) {
    assertSimRetval(assertSimSuccess(sim));
    // Direct-return guard (2026-12-27 probe), both branches.
    return shadowPollution({ ok: true });
  }
  let events;
  try { events = sim.events ?? sim.diagnosticEvents; }
  catch { events = undefined; }
  let errorCode = null;
  try { errorCode = extractContractErrorCode(events, contractId); }
  catch { errorCode = null; }
  const text = simErrorString(sim);
  if (errorCode == null && text !== undefined) {
    for (const m of text.matchAll(/Error\(Contract, #(\d+)\)/g)) {
      const digits = m[1].replace(/^0+/, "") || "0";
      if (digits.length > 10) continue;
      const n = Number(digits);
      if (n > 4294967295) continue;
      errorCode = n;
      break;
    }
  }
  return shadowPollution({ ok: false, errorCode,
    error: text === undefined ? "unknown error" : sanitizeErrorText(text) });
}
