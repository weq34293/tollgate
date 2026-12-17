import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { toStroops, fromStroops, DENY_REASONS, OwnerClient } from "../src/vault.js";
test("stroops conversion is exact", () => {
  assert.equal(toStroops("1.5"), 15000000n);
  assert.equal(toStroops(2), 20000000n);
  assert.equal(toStroops("0.0000001"), 1n);
  assert.equal(fromStroops(15000000n), "1.5");
  assert.equal(fromStroops(20000000n), "2");
});
test("rejects more than 7 decimals and junk", () => {
  assert.throws(() => toStroops("0.00000001"));
  assert.throws(() => toStroops("abc"));
  assert.throws(() => toStroops("-1"));
});
test("every contract error code has a machine-readable reason", () => {
  for (let i = 1; i <= 20; i++) {
    assert.ok(DENY_REASONS[i].code && DENY_REASONS[i].message && DENY_REASONS[i].fix, `code ${i}`);
  }
  assert.equal(DENY_REASONS[12].code, "ALLOWLIST_TOO_LARGE");
  assert.equal(DENY_REASONS[13].code, "SELF_DEALING");
  assert.equal(DENY_REASONS[14].code, "MERCHANT_CAP_EXCEEDED");
  assert.equal(DENY_REASONS[15].code, "APPROVAL_REQUIRED");
  assert.match(DENY_REASONS[15].fix, /requestSpend/);
  assert.equal(DENY_REASONS[16].code, "PENDING_NOT_FOUND");
  assert.equal(DENY_REASONS[17].code, "PENDING_EXPIRED");
  assert.equal(DENY_REASONS[18].code, "APPROVAL_QUEUE_FULL");
  assert.equal(DENY_REASONS[19].code, "UNSUPPORTED_AUTH_CONTEXT");
  assert.equal(DENY_REASONS[20].code, "UNSUPPORTED_AGENT_KEY");
});

test("OwnerClient maps every owner method to its contract call", async () => {
  const calls = [];
  const owner = StellarSdk.Keypair.random();
  const client = new OwnerClient({
    contractId: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
    ownerKeypair: owner,
    invokeImpl: async (c) => { calls.push(c); return { ok: true, hash: "h" }; },
  });
  const merchant = StellarSdk.Keypair.random().publicKey();
  await client.deposit("10"); await client.withdraw("1");
  await client.setAllowlist([merchant]);
  await client.addMerchant(merchant); await client.removeMerchant(merchant);
  await client.updateLimits({ perTxCapXlm: "2", windowLimitXlm: "5",
    maxTxsPerWindow: 20, expiresLedger: 999999, approvalThresholdXlm: "1" });
  await client.pause(); await client.unpause(); await client.revoke();
  await client.rotateAgent(StellarSdk.Keypair.random().publicKey());
  await client.setMerchantCap(merchant, "1.5");
  await client.approveSpend(3); await client.rejectSpend(4);
  assert.deepEqual(calls.map((c) => c.method), [
    "deposit", "withdraw", "set_allowlist", "add_merchant",
    "remove_merchant", "update_limits", "pause", "unpause", "revoke",
    "rotate_agent", "set_merchant_cap", "approve_spend", "reject_spend"]);
  assert.ok(calls.every((c) => c.signer === owner));
  // amounts are exact stroops i128, ids u64, limits u32 in place
  assert.equal(StellarSdk.scValToNative(calls[0].args[0]), 100000000n);
  assert.equal(StellarSdk.scValToNative(calls[5].args[2]), 20);
  assert.equal(StellarSdk.scValToNative(calls[11].args[0]), 3n);
  assert.throws(() => client.setAllowlist("nope"), /array/);
  await assert.rejects(async () => client.deposit("1.00000001"), /7 decimals/);
});
