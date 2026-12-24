// OwnerClient write-method argument trust (2026-12-25 probe):
// every write method silently ignored extra arguments — an
// identity object passed as a trailing argument was believed to
// retarget the write while it landed on this client's vault —
// address fields rode the SDK's "Unsupported address type" error
// whole (a seed, ANSI/huge values, a credentialed URL, a
// toString() result), amount fields leaked a seed-shaped value's
// first 32 chars with no field named, setAllowlist silently
// dropped sparse holes and threw an element getter's seed itself,
// updateLimits destructured bare (unknown/identity keys ignored
// while limits were written, null threw unnamed, a throwing
// getter threw the seed), and u32/request-id errors echoed their
// value whole via show() (seed/ANSI/huge/object toString).
// Snapshot+validate at the boundary before any invoke; honest
// zero amounts (contract #4 / cap-clear), empty/duplicate
// allowlists, C-address rotate and digit-string ids pass as before.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { OwnerClient } from "../src/vault.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const OTHER = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const SEED = "S" + "A".repeat(55);
const ANSI = "\x1b[2K" + "x".repeat(5000);
const LIMITS = { perTxCapXlm: "2", windowLimitXlm: "5",
  maxTxsPerWindow: 3, expiresLedger: 999999, approvalThresholdXlm: "0" };

function client() {
  const calls = [];
  const c = new OwnerClient({ contractId: VAULT,
    ownerKeypair: StellarSdk.Keypair.random(),
    invokeImpl: async (o) => { calls.push(o); return { ok: true, hash: "h" }; } });
  return { c, calls };
}

function throwsClean(fn, pattern) {
  assert.throws(fn, (e) => {
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes(SEED), "seed must not ride the refusal");
    assert.ok(!e.message.includes(SEED.slice(0, 32)),
      "seed prefix must not ride the refusal");
    assert.ok(!e.message.includes("\x1b"), "ANSI must not ride the refusal");
    assert.ok(e.message.length < 400, "refusal must be bounded");
    return true;
  });
}

test("extra arguments refuse named on every write method, nothing sent", () => {
  const { c, calls } = client();
  const identity = { contractId: OTHER };
  throwsClean(() => c.deposit("1", identity), /deposit.*extra|deposit.*argument/);
  throwsClean(() => c.withdraw("1", identity), /withdraw.*extra|withdraw.*argument/);
  throwsClean(() => c.setAllowlist([MERCHANT], identity), /setAllowlist.*extra|setAllowlist.*argument/);
  throwsClean(() => c.addMerchant(MERCHANT, identity), /addMerchant.*extra|addMerchant.*argument/);
  throwsClean(() => c.removeMerchant(MERCHANT, identity), /removeMerchant.*extra|removeMerchant.*argument/);
  throwsClean(() => c.updateLimits({ ...LIMITS }, identity), /updateLimits.*extra|updateLimits.*argument/);
  throwsClean(() => c.pause(identity), /pause.*argument/);
  throwsClean(() => c.unpause(identity), /unpause.*argument/);
  throwsClean(() => c.revoke(identity), /revoke.*argument/);
  throwsClean(() => c.rotateAgent(MERCHANT, identity), /rotateAgent.*extra|rotateAgent.*argument/);
  throwsClean(() => c.setMerchantCap(MERCHANT, "1", identity), /setMerchantCap.*extra|setMerchantCap.*argument/);
  throwsClean(() => c.approveSpend(1, identity), /approveSpend.*extra|approveSpend.*argument/);
  throwsClean(() => c.rejectSpend(1, identity), /rejectSpend.*extra|rejectSpend.*argument/);
  assert.equal(calls.length, 0);
});

test("amount fields refuse named and redacted", () => {
  const { c, calls } = client();
  for (const bad of [SEED, ANSI, true, ["1"], { valueOf: () => 1 }, "0x10", ""]) {
    throwsClean(() => c.deposit(bad), /deposit argument amountXlm/);
    throwsClean(() => c.withdraw(bad), /withdraw argument amountXlm/);
    throwsClean(() => c.setMerchantCap(MERCHANT, bad), /setMerchantCap argument capXlm/);
  }
  throwsClean(() => c.updateLimits({ ...LIMITS, perTxCapXlm: SEED }),
    /updateLimits argument perTxCapXlm/);
  throwsClean(() => c.updateLimits({ ...LIMITS, windowLimitXlm: ANSI }),
    /updateLimits argument windowLimitXlm/);
  throwsClean(() => c.updateLimits({ ...LIMITS, approvalThresholdXlm: true }),
    /updateLimits argument approvalThresholdXlm/);
  assert.equal(calls.length, 0);
});

test("address fields refuse named and redacted, toString never called", () => {
  const { c, calls } = client();
  let coerced = false;
  const sneaky = { toString() { coerced = true; return SEED; } };
  for (const bad of [SEED, ANSI, 123, null, sneaky,
                     "https://user:pass123@example.com/rpc?key=abc"]) {
    throwsClean(() => c.addMerchant(bad), /addMerchant argument merchant/);
    throwsClean(() => c.removeMerchant(bad), /removeMerchant argument merchant/);
    throwsClean(() => c.rotateAgent(bad), /rotateAgent argument newAgent/);
    throwsClean(() => c.setMerchantCap(bad, "1"), /setMerchantCap argument merchant/);
  }
  assert.equal(coerced, false);
  assert.equal(calls.length, 0);
});

test("setAllowlist snapshots elements: seed/getter/hole/extra prop refuse named", () => {
  const { c, calls } = client();
  throwsClean(() => c.setAllowlist([MERCHANT, SEED]),
    /setAllowlist argument merchants\[1\]/);
  throwsClean(() => c.setAllowlist(MERCHANT), /setAllowlist argument merchants.*array/);
  const getter = [MERCHANT];
  Object.defineProperty(getter, "1",
    { enumerable: true, get() { throw new Error(SEED); } });
  getter.length = 2;
  throwsClean(() => c.setAllowlist(getter),
    /setAllowlist argument merchants\[1\] must be readable/);
  // A sparse hole was silently dropped while the rest was written.
  throwsClean(() => c.setAllowlist([MERCHANT, , MERCHANT]),
    /setAllowlist argument merchants\[1\]/);
  const tagged = [MERCHANT];
  tagged.contractId = OTHER;
  throwsClean(() => c.setAllowlist(tagged), /setAllowlist argument merchants.*contractId/);
  assert.equal(calls.length, 0);
});

test("updateLimits snapshots its object: unknown/identity/null/getter refuse named", () => {
  const { c, calls } = client();
  throwsClean(() => c.updateLimits(null), /updateLimits arguments must be an object/);
  throwsClean(() => c.updateLimits([]), /updateLimits arguments must be an object/);
  throwsClean(() => c.updateLimits({ ...LIMITS, contractId: OTHER }),
    /updateLimits argument contractId.*constructor/);
  throwsClean(() => c.updateLimits({ ...LIMITS, ownerKeypair: {} }),
    /updateLimits argument ownerKeypair.*constructor/);
  throwsClean(() => c.updateLimits({ ...LIMITS, memo: "x" }),
    /unknown updateLimits argument memo/);
  const typo = { ...LIMITS };
  delete typo.approvalThresholdXlm;
  typo.approvalThreshold = "1";
  throwsClean(() => c.updateLimits(typo),
    /unknown updateLimits argument approvalThreshold \(must be one of/);
  throwsClean(() => c.updateLimits({ ...LIMITS,
    get perTxCapXlm() { throw new Error(SEED); } }),
    /updateLimits argument perTxCapXlm must be readable/);
  assert.equal(calls.length, 0);
});

test("u32 and request-id errors echo safely, never call toString/valueOf", () => {
  const { c, calls } = client();
  let coerced = false;
  const sneaky = { valueOf() { coerced = true; throw new Error(SEED); },
                   toString() { coerced = true; return SEED; } };
  for (const bad of [SEED, ANSI, true, "5", sneaky, 10n ** 5000n]) {
    throwsClean(() => c.updateLimits({ ...LIMITS, maxTxsPerWindow: bad }),
      /maxTxsPerWindow must be an integer/);
    throwsClean(() => c.updateLimits({ ...LIMITS, expiresLedger: bad }),
      /expiresLedger must be an integer/);
  }
  for (const bad of [SEED, ANSI, true, "0x10", 1.5, sneaky, 10n ** 5000n]) {
    throwsClean(() => c.approveSpend(bad), /approveSpend argument id/);
    throwsClean(() => c.rejectSpend(bad), /rejectSpend argument id/);
  }
  assert.equal(coerced, false);
  assert.equal(calls.length, 0);
});

test("honest write paths pass unchanged", async () => {
  const { c, calls } = client();
  await c.deposit("0");            // contract #4 verdict, not a client throw
  await c.withdraw(1);
  await c.setAllowlist([]);
  await c.setAllowlist([MERCHANT, MERCHANT, VAULT]); // dup + C merchant
  await c.addMerchant(MERCHANT);
  await c.removeMerchant(MERCHANT);
  await c.updateLimits({ ...LIMITS });
  await c.pause(); await c.unpause(); await c.revoke();
  await c.rotateAgent(VAULT);      // C agent: contract decides (#10 rules)
  await c.setMerchantCap(MERCHANT, "0"); // clears the cap
  await c.approveSpend("007");
  await c.rejectSpend(0);
  assert.deepEqual(calls.map((x) => x.method), [
    "deposit", "withdraw", "set_allowlist", "set_allowlist",
    "add_merchant", "remove_merchant", "update_limits", "pause",
    "unpause", "revoke", "rotate_agent", "set_merchant_cap",
    "approve_spend", "reject_spend"]);
  assert.ok(calls.every((x) => x.contractId === VAULT));
  assert.equal(StellarSdk.scValToNative(calls[12].args[0]), 7n);
});
