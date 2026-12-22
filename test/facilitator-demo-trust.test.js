// Facilitator response trust: the live evidence demo must apply the
// same verdict discipline payViaFacilitator already enforces. Probe
// (2026-12-22) replicating demo/facilitator-demo.js's old lines: a
// /verify HTTP 500 (or 404) whose body said isValid:true still went
// to /settle, and a /settle success:false (or HTTP 500, or no success
// flag, or a non-string/junk transaction) still wrote an explorer
// link into the evidence file as if settled. The facilitator is
// untrusted input; an error response must never authorize a spend,
// and a refusal must never mint settled-looking evidence.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  facilitatorVerifyAccepted,
  facilitatorSettleVerdict,
} from "../src/facilitator.js";

test("verify accepted only on 2xx + isValid===true", () => {
  assert.equal(facilitatorVerifyAccepted({ status: 200, body: { isValid: true } }), true);
  assert.equal(facilitatorVerifyAccepted({ status: 201, body: { isValid: true } }), true);
  // Error statuses carrying isValid:true must not authorize settle.
  for (const status of [301, 400, 404, 500, 503])
    assert.equal(facilitatorVerifyAccepted({ status, body: { isValid: true } }), false, `HTTP ${status}`);
  for (const body of [{ isValid: false }, { isValid: "true" }, { isValid: 1 }, {}, null, "ok", { raw: "{}" }])
    assert.equal(facilitatorVerifyAccepted({ status: 200, body }), false, JSON.stringify(body));
  for (const resp of [null, undefined, {}, { status: "200", body: { isValid: true } }])
    assert.equal(facilitatorVerifyAccepted(resp), false, JSON.stringify(resp));
});

test("settle verdict: settled only on 2xx + success===true + hash string", () => {
  const hash = "a".repeat(64);
  assert.deepEqual(
    facilitatorSettleVerdict({ status: 200, body: { success: true, transaction: hash } }),
    { outcome: "settled", transaction: hash });
  // Definitive refusal: 2xx + success===false, even with a tx field.
  assert.deepEqual(
    facilitatorSettleVerdict({ status: 200, body: { success: false, transaction: hash } }),
    { outcome: "refused" });
  // Everything else is unknown (may have landed; reconcile, and
  // never record settled-looking evidence).
  const unknowns = [
    { status: 500, body: { success: true, transaction: hash } },
    { status: 500, body: { success: false, transaction: hash } },
    { status: 200, body: { transaction: hash } },
    { status: 200, body: { success: "true", transaction: hash } },
    { status: 200, body: { success: true, transaction: "" } },
    { status: 200, body: { success: true, transaction: 12345 } },
    { status: 200, body: { success: true, transaction: { hash } } },
    { status: 200, body: { success: true } },
    { status: 200, body: null },
    { status: 200, body: { raw: "<html>" } },
    null, undefined, {},
  ];
  for (const resp of unknowns)
    assert.deepEqual(facilitatorSettleVerdict(resp), { outcome: "unknown" }, JSON.stringify(resp));
});

test("facilitator demo uses the shared verdicts, not raw body fields", () => {
  const demo = readFileSync(new URL("../demo/facilitator-demo.js", import.meta.url), "utf8");
  assert.match(demo, /facilitatorVerifyAccepted\(verify\)/);
  assert.match(demo, /facilitatorSettleVerdict\(settle\)/);
  assert.doesNotMatch(demo, /body\?\.isValid/);
  assert.doesNotMatch(demo, /body\?\.transaction/);
  // Explorer evidence only for a settled verdict with a real
  // 64-hex tx hash; the outcome itself is recorded either way.
  assert.match(demo, /settleOutcome/);
  assert.match(demo, /\[0-9a-f\]\{64\}/i);
  // Log line names the configured amount, not a hardcoded 0.5.
  assert.doesNotMatch(demo, /verify 0\.5 XLM/);
  assert.match(demo, /fromStroops\(amountStroops\)/);
});
