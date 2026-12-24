// VaultClient spend/checkSpend/requestSpend argument trust
// (2026-12-25 probe): the three entry points destructured
// {to, amountXlm, intent} with no shape check — unknown keys
// (including a contractId the caller believed retargeted the
// spend) were silently ignored while money moved, null/undefined
// threw an unnamed destructure TypeError, a throwing getter threw
// the seed itself, to=<seed> rode the SDK's "Unsupported address
// type" error whole (ANSI/huge values likewise, unbounded), a
// seed-shaped amountXlm leaked its first 32 chars, and checkSpend
// called getAccount RPC before validating to/amountXlm at all.
// Snapshot+validate at the boundary, before the intent gate and
// any RPC; honest G/M/C payees and string/number amounts pass
// byte-identical, intent denials stay typed.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient } from "../src/vault.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const OTHER = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const SEED = "S" + "A".repeat(55);
const METHODS = ["spend", "checkSpend", "requestSpend"];

function mockRpc() {
  const rpc = {
    calls: [],
    async getAccount(pub) {
      rpc.calls.push("getAccount");
      return new StellarSdk.Account(pub, "7");
    },
    async simulateTransaction() {
      rpc.calls.push("sim");
      return { _parsed: true, minResourceFee: "1000",
        result: { auth: [],
          retval: StellarSdk.nativeToScVal(7n, { type: "u64" }) },
        transactionData:
          new StellarSdk.SorobanDataBuilder().setResourceFee(1000) };
    },
    async sendTransaction(tx) {
      rpc.calls.push("send");
      return { status: "PENDING",
        hash: Buffer.from(tx.hash()).toString("hex") };
    },
    async getTransaction() {
      rpc.calls.push("getTx");
      return { status: "SUCCESS", ledger: 42,
        returnValue: StellarSdk.nativeToScVal(7n, { type: "u64" }) };
    },
  };
  return rpc;
}

function client(rpc, over = {}) {
  return new VaultClient({ contractId: VAULT,
    agentKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc, ...over });
}

async function rejectsClean(promise, pattern) {
  await assert.rejects(promise, (e) => {
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes(SEED), "seed must not ride the refusal");
    assert.ok(!e.message.includes(SEED.slice(0, 32)),
      "seed prefix must not ride the refusal");
    assert.ok(!e.message.includes("\x1b"), "ANSI must not ride the refusal");
    assert.ok(e.message.length < 400, "refusal must be bounded");
    return true;
  });
}

test("non-object arguments refuse named before any RPC, all three entry points", async () => {
  for (const m of METHODS) {
    for (const bad of [null, undefined, [MERCHANT, "1"], "x", 42]) {
      const rpc = mockRpc();
      await rejectsClean(client(rpc)[m](bad),
        new RegExp(`${m} arguments must be an object`));
      assert.deepEqual(rpc.calls, [], `${m} must not reach RPC`);
    }
  }
});

test("unknown and identity keys refuse named instead of silently spending", async () => {
  for (const m of METHODS) {
    const rpc = mockRpc();
    const c = client(rpc);
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: "1", memo: "hi" }),
      new RegExp(`unknown ${m} argument memo`));
    // A contractId/agentKeypair here does not retarget the client;
    // believing it does while money moves is the failure.
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: "1", contractId: OTHER }),
      new RegExp(`${m} argument contractId.*constructor`));
    await rejectsClean(
      c[m]({ to: MERCHANT, amountXlm: "1",
        agentKeypair: StellarSdk.Keypair.random() }),
      new RegExp(`${m} argument agentKeypair.*constructor`));
    // Typo'd amount key names the real field instead of a bare
    // "amount must be a number" for the missing amountXlm.
    await rejectsClean(c[m]({ to: MERCHANT, amount: "1" }),
      /unknown .* argument amount \(must be one of to\|amountXlm\|intent\)/);
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: "1", [SEED]: 1 }),
      /unknown .* argument/);
    assert.deepEqual(rpc.calls, [], `${m} must not reach RPC`);
  }
});

test("throwing getters refuse named, never throw the seed itself", async () => {
  for (const m of METHODS) {
    const rpc = mockRpc();
    const c = client(rpc);
    await rejectsClean(
      c[m]({ get to() { throw new Error(SEED); }, amountXlm: "1" }),
      new RegExp(`${m} argument to must be readable`));
    await rejectsClean(
      c[m]({ to: MERCHANT,
        get amountXlm() { throw new Error(SEED); } }),
      new RegExp(`${m} argument amountXlm must be readable`));
    assert.deepEqual(rpc.calls, []);
  }
  // intent.resourceUrl was read twice by checkIntent; the second
  // read (denial message) threw the seed past its own guard.
  const policy = { merchants: { [MERCHANT]:
    { category: "data-api", hosts: ["api.example.com"] } } };
  const rpc = mockRpc();
  await rejectsClean(
    client(rpc, { intentPolicy: policy }).spend({
      to: MERCHANT, amountXlm: "0.1",
      intent: { category: "data-api",
        get resourceUrl() { throw new Error(SEED); } },
    }),
    /spend argument intent\.resourceUrl must be readable/);
  assert.deepEqual(rpc.calls, []);
});

test("malformed to refuses named and sanitized before any RPC (checkSpend included)", async () => {
  for (const m of METHODS) {
    const rpc = mockRpc();
    const c = client(rpc);
    await rejectsClean(c[m]({ to: SEED, amountXlm: "1" }),
      new RegExp(`${m} argument to .*secret seed`));
    await rejectsClean(c[m]({ to: "not-an-address", amountXlm: "1" }),
      new RegExp(`${m} argument to .*not a valid Stellar address`));
    await rejectsClean(
      c[m]({ to: "\x1b[31m" + "X".repeat(5000), amountXlm: "1" }),
      /not a valid Stellar address/);
    await rejectsClean(c[m]({ to: 123, amountXlm: "1" }),
      new RegExp(`${m} argument to must be a merchant address string`));
    await rejectsClean(
      c[m]({ to: { toString: () => MERCHANT }, amountXlm: "1" }),
      /to must be a merchant address string/);
    await rejectsClean(c[m]({ amountXlm: "1" }),
      /to must be a merchant address string/);
    assert.deepEqual(rpc.calls, [], `${m} validates before RPC`);
  }
  // A checksum-typo G... stays readable for debugging (public id).
  const typo = MERCHANT.slice(0, 55) + (MERCHANT[55] === "A" ? "B" : "A");
  await assert.rejects(
    client(mockRpc()).spend({ to: typo, amountXlm: "1" }),
    (e) => e.message.includes(typo)
      && /not a valid Stellar address/.test(e.message));
});

test("malformed amountXlm refuses named amountXlm, seed prefix redacted, before RPC", async () => {
  for (const m of METHODS) {
    const rpc = mockRpc();
    const c = client(rpc);
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: SEED }),
      new RegExp(`${m} argument amountXlm:`));
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: -1 }),
      /amountXlm:.*must not be negative/);
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: Infinity }),
      /amountXlm:.*not a finite amount/);
    await rejectsClean(c[m]({ to: MERCHANT, amountXlm: true }),
      /amountXlm:.*number or decimal string/);
    await rejectsClean(c[m]({ to: MERCHANT }),
      /amountXlm:.*number or decimal string/);
    assert.deepEqual(rpc.calls, [], `${m} validates before RPC`);
  }
});

test("honest paths unchanged: G/M/C payees, string/number amounts, intent denial typed", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  assert.equal((await c.spend({ to: MERCHANT, amountXlm: "1" })).ok, true);
  assert.equal((await c.checkSpend({ to: MERCHANT, amountXlm: 1 })).ok, true);
  const req = await c.requestSpend({ to: MERCHANT, amountXlm: "2" });
  assert.equal(req.ok, true);
  assert.equal(req.requestId, 7);
  const muxed = new StellarSdk.MuxedAccount(
    new StellarSdk.Account(MERCHANT, "1"), "42").accountId();
  assert.equal((await c.spend({ to: muxed, amountXlm: "1" })).ok, true);
  assert.equal((await c.spend({ to: VAULT, amountXlm: "1" })).ok, true);
  // Zero stays a contract verdict (#4 typed denial on-chain), not
  // a client throw — shape-valid amounts reach the contract.
  assert.equal((await c.spend({ to: MERCHANT, amountXlm: 0 })).ok, true);

  const policy = { merchants: { [MERCHANT]:
    { category: "data-api", maxAmount: "0.5",
      hosts: ["api.example.com"] } } };
  const rpc2 = mockRpc();
  const gated = client(rpc2, { intentPolicy: policy });
  assert.equal((await gated.spend({ to: MERCHANT, amountXlm: "0.1",
    intent: { category: "data-api",
      resourceUrl: "https://api.example.com/v1" } })).ok, true);
  const denied = await gated.spend({ to: MERCHANT, amountXlm: "0.1",
    intent: { category: "shopping",
      resourceUrl: "https://api.example.com/v1" } });
  assert.equal(denied.ok, false);
  assert.equal(denied.denied.code, "INTENT_CATEGORY_MISMATCH");
});
