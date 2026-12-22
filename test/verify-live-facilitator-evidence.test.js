// verify-live facilitator-evidence settle selection trust: the
// facilitator section looped attempts with a bare continue —
// `if (!tx || a.payer !== ev.contractId || success !== true)
// continue` — and recorded no check at all when nothing matched.
// Probe (2026-12-23, replicating that loop): a present evidence
// file with attempts=[], only rejections/interrupted attempts, a
// success body with no transaction, or successes only for another
// payer all selected zero txs with zero failures, indistinguishable
// from an absent file (which did not even print a SKIP) — the run
// could exit 0 all-PASS with no facilitator settle ever verified
// for this vault. A junk/non-string transaction ("zz", 123, {}),
// a settle body whose payer was another vault, and a settle
// status 500 carrying a success body were all selected for the
// Horizon check; a null attempt died as an unnamed TypeError and
// aborted checking the remaining attempts. Only a genuinely
// absent file may SKIP; a present file with no bound successful
// settle for this vault is a named FAIL, and selection binds
// payer + success + 64-hex hash + body payer + settle status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { facilitatorSettleAttempts } from "../src/demo-env.js";

const VAULT = "CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const ok = (over = {}) => ({
  facilitator: "coinbase", payer: VAULT,
  settle: { status: 200, body: { success: true, transaction: H1, payer: VAULT } },
  ...over,
});

test("facilitator settle selection binds payer, success, hash, body payer, status", () => {
  assert.equal(facilitatorSettleAttempts({ attempts: [ok()] }, VAULT).length, 1);
  // Success with no transaction proves nothing settled.
  assert.equal(facilitatorSettleAttempts({ attempts: [
    ok({ settle: { status: 200, body: { success: true, payer: VAULT } } }),
  ] }, VAULT).length, 0);
  // Another vault's settle never proves this vault paid, whichever
  // of the two payer claims (attempt / settle body) is the foreign one.
  assert.equal(facilitatorSettleAttempts({ attempts: [ok({ payer: "COTHER" })] }, VAULT).length, 0);
  assert.equal(facilitatorSettleAttempts({ attempts: [
    ok({ settle: { status: 200, body: { success: true, transaction: H1, payer: "COTHER" } } }),
  ] }, VAULT).length, 0);
  // Junk / non-string hashes select nothing (never sent to Horizon).
  for (const transaction of ["zz", 123, {}, null, "a".repeat(63)]) {
    assert.equal(facilitatorSettleAttempts({ attempts: [
      ok({ settle: { status: 200, body: { success: true, transaction, payer: VAULT } } }),
    ] }, VAULT).length, 0, JSON.stringify(transaction));
  }
  // An error-status settle carrying a success body is not a settle.
  assert.equal(facilitatorSettleAttempts({ attempts: [
    ok({ settle: { status: 500, body: { success: true, transaction: H1, payer: VAULT } } }),
  ] }, VAULT).length, 0);
  // Refusals / interrupted / junk rows select nothing, never throw,
  // and never abort selection of a later honest success.
  assert.equal(facilitatorSettleAttempts({ attempts: [
    null, "junk", 42, { payer: VAULT, verifyError: "timeout" },
    { payer: VAULT, settle: { status: 200, body: { success: false } } },
  ] }, VAULT).length, 0);
  const picked = facilitatorSettleAttempts({ attempts: [null, ok()] }, VAULT);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].settle.body.transaction, H1);
  // Every bound success is kept (each must verify on Horizon).
  assert.equal(facilitatorSettleAttempts({ attempts: [
    ok(), ok({ settle: { status: 200, body: { success: true, transaction: H2, payer: VAULT } } }),
  ] }, VAULT).length, 2);
  assert.deepEqual(facilitatorSettleAttempts(null, VAULT), []);
  assert.deepEqual(facilitatorSettleAttempts({ attempts: [] }, VAULT), []);
});

test("verify-live: only an absent facilitator evidence file SKIPs; present without bound settle FAILs", () => {
  const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");
  const section = src.slice(src.indexOf("Third-party facilitator settles"),
    src.indexOf("Bogus-signer"));
  // Selection goes through the shared bound selector, not bare continue.
  assert.match(section, /facilitatorSettleAttempts\(fev, ev\.contractId\)/);
  assert.doesNotMatch(section, /a\.settle\?\.body\?\.transaction/);
  // Absence SKIPs visibly; present-but-no-bound-settle FAILs named.
  assert.match(section, /SKIP {2}no facilitator evidence file/);
  assert.match(section, /expect\("facilitator evidence records a successful settle for this vault", false/);
});

test("facilitator settle selection: shipped evidence selects its two recorded settles", () => {
  const fev = JSON.parse(readFileSync(
    new URL("../demo/facilitator-evidence.json", import.meta.url), "utf8"));
  const dep = JSON.parse(readFileSync(
    new URL("../demo/native-x402-deployment.json", import.meta.url), "utf8"));
  const picked = facilitatorSettleAttempts(fev, dep.contractId);
  assert.equal(picked.length, 2);
  for (const a of picked) {
    assert.match(a.settle.body.transaction, /^[0-9a-f]{64}$/i);
    assert.equal(a.payer, dep.contractId);
  }
});
