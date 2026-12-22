// Remaining live demos' response trust: approval-demo.js and
// force-denials.js force-submit denied spends with their own
// sendTransaction + poll-sent.hash loop, and fleet-native-demo.js
// did the same for its merchant-direct fallback AND gated its
// facilitator settle on raw body fields. Probe (replicating those
// lines, fake RPC/facilitator): a foreign FAILED hash was accepted
// as the denied-spend evidence (approval/force PASS on someone
// else's tx); TRY_AGAIN_LATER (nothing submitted) polled then threw
// a misleading "not confirmed"; an unknown getTransaction status
// came back as-is with a junk hash; fleet's fallback set settledTx
// + wrote evidence even when the poll exhausted on NOT_FOUND; a
// facilitator /verify HTTP 500 carrying isValid:true still went to
// /settle, and a /settle success:false carrying a transaction set
// settledTx, wrote explorer evidence, and SKIPPED the direct-settle
// fallback — no payment landed, none retried. All three demos honor
// TOLLGATE_RPC_URL / FACILITATOR_URL, so RPC and facilitator are
// untrusted input for evidence. The shared discipline already
// exists: submitAndConfirmTx (src/vault.js, native demo migrated
// last round) confirms only SUCCESS/FAILED for the locally computed
// envelope hash, and facilitatorVerifyAccepted /
// facilitatorSettleVerdict (src/facilitator.js, facilitator demo
// migrated) verdict verify/settle responses. These demos now use
// the same helpers; an unknown settle outcome also blocks fleet's
// fallback (the payment may have landed — a blind direct settle
// would double-pay).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const demo = (name) =>
  readFileSync(new URL(`../demo/${name}`, import.meta.url), "utf8");

for (const name of ["approval-demo.js", "force-denials.js", "fleet-native-demo.js"]) {
  test(`${name} submits via shared submitAndConfirmTx, never sent.hash / raw RPC send+poll`, () => {
    const src = demo(name);
    assert.match(src, /submitAndConfirmTx\(/);
    assert.doesNotMatch(src, /sent\.hash/);
    assert.doesNotMatch(src, /rpc\.sendTransaction/);
    assert.doesNotMatch(src, /rpc\.getTransaction/);
  });
}

test("fleet-native facilitator gate uses shared verdicts; unknown blocks fallback", () => {
  const src = demo("fleet-native-demo.js");
  assert.match(src, /facilitatorVerifyAccepted\(verify\)/);
  assert.match(src, /facilitatorSettleVerdict\(settle\)/);
  assert.doesNotMatch(src, /body\?\.isValid/);
  assert.doesNotMatch(src, /body\?\.transaction/);
  assert.doesNotMatch(src, /body\?\.success/);
  // Explorer/settled evidence only for a settled verdict with a
  // real 64-hex hash, and an unknown outcome must not fall through
  // to the merchant-direct settle (double-pay risk).
  assert.match(src, /verdict\.outcome === "settled" && \/\^\[0-9a-f\]\{64\}\$\/i\.test\(verdict\.transaction\)/);
  assert.match(src, /attempt\.settleOutcome = verdict\.outcome/);
  assert.match(src, /if \(!settledTx && !facilitatorUnknown\)/);
});
