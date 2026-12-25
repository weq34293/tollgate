// invokeContract / submitAndConfirmTx opts trust (2026-12-25
// probe): both submission entry points destructured bare —
// unknown keys (a typo'd rpcURL/rpcUrl believed to route to the
// operator's RPC while the public default served, a
// signerKeypair believed to sign) and extra positional arguments
// were silently ignored while the call proceeded, null opts
// threw an unnamed destructure TypeError (string opts on submit
// silently took every default and polled the public RPC), a
// throwing field getter threw the seed itself, contractId rode
// the SDK's "Invalid contract ID" whole after a getAccount
// round-trip, a signer whose publicKey() returned a seed sent
// that seed to getAccount (the RPC provider), a seed-string /
// no-sign / public-only signer failed unnamed only after
// simulation, method/args junk died in unnamed envelope errors,
// pollAttempts 0/NaN submitted then polled zero times
// (TX_UNCONFIRMED for a tx that may have landed), a junk
// pollIntervalMs rode into sleepImpl, a non-function sleepImpl
// threw hash-less AFTER send (a blind retry can double-spend),
// a junk rpcImpl failed unnamed mid-flow or masqueraded as a
// send transport error, submit accepted a seed-string signer
// as "signed", and a tx.hash() returning a seed string minted
// that seed's bytes as the evidence hash. Snapshot+validate
// before any RPC/signing, same recipes as standaloneOpts;
// honest wiring (undefined optionals, two-method submit
// rpcImpl double, null signer pre-signed envelope, boundary
// poll budgets) is unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { invokeContract, submitAndConfirmTx } from "../src/vault.js";

const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const KP = StellarSdk.Keypair.random();
const SEED = "S" + "B".repeat(55);
const simOk = () => ({ _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000) });
function mockRpc() {
  const calls = { total: 0 };
  return { calls,
    async getAccount(p) { calls.total++; return new StellarSdk.Account(p, "7"); },
    async simulateTransaction() { calls.total++; return simOk(); },
    async sendTransaction() { calls.total++; return { status: "PENDING" }; },
    async getTransaction() { calls.total++;
      return { status: "SUCCESS", ledger: 5,
        returnValue: StellarSdk.nativeToScVal(0n, { type: "i128" }) }; } };
}
const ibase = (rpcImpl, extra = {}) => ({ contractId: VAULT, method: "spend",
  args: [StellarSdk.nativeToScVal(1n, { type: "i128" })], signer: KP, rpcImpl,
  sleepImpl: async () => {}, pollAttempts: 3, pollIntervalMs: 0, ...extra });
const fakeTx = (over = {}) => ({ signedWith: null,
  sign(s) { this.signedWith = s; }, hash: () => Buffer.alloc(32, 7), ...over });
function submitRpc() {
  const calls = { total: 0 };
  return { calls,
    sendTransaction: async () => { calls.total++; return { status: "PENDING" }; },
    getTransaction: async () => { calls.total++; return { status: "SUCCESS", ledger: 3 }; } };
}
const sbase = (rpcImpl, extra = {}) => ({ rpcImpl, signer: KP,
  pollAttempts: 3, pollIntervalMs: 0, sleepImpl: async () => {}, ...extra });

async function refusesClean(promise, pattern) {
  await assert.rejects(promise, (e) => {
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes(SEED), "seed must not ride");
    assert.ok(!e.message.includes(SEED.slice(0, 32)), "seed prefix must not ride");
    assert.ok(e.message.length < 400, "refusal must be bounded");
    return true;
  });
}

test("honest invoke/submit unchanged: undefined optionals, boundary poll budgets, two-method submit rpc, null signer", async () => {
  const rpc = mockRpc();
  const r = await invokeContract(ibase(rpc,
    { sleepImpl: undefined, pollAttempts: undefined, pollIntervalMs: undefined }));
  assert.equal(r.ok, true);
  assert.equal(r.ledger, 5);
  const rpc2 = mockRpc();
  const r2 = await invokeContract(ibase(rpc2,
    { pollAttempts: 10000, pollIntervalMs: 600000 }));
  assert.equal(r2.ok, true);
  const srpc = submitRpc();
  const tx = fakeTx();
  const s = await submitAndConfirmTx(tx, sbase(srpc,
    { pollAttempts: undefined, pollIntervalMs: undefined, sleepImpl: undefined }));
  assert.equal(s.status, "SUCCESS");
  assert.equal(tx.signedWith, KP);
  // Pre-signed envelope: signer null, tx needs no sign method.
  const s2 = await submitAndConfirmTx({ hash: () => Buffer.alloc(32, 7) },
    sbase(submitRpc(), { signer: null }));
  assert.equal(s2.status, "SUCCESS");
  assert.equal(s2.hash, "07".repeat(32));
});

test("invoke unknown/identity keys, extra args, non-object opts refuse named before RPC; unknown getter unread", async () => {
  for (const extra of [{ rpcURL: "https://x" }, { rpcUrl: "https://x" },
      { signerKeypair: KP }, { ownerKeypair: KP }, { contractID: VAULT },
      { zzz: 1 }]) {
    const rpc = mockRpc();
    await refusesClean(invokeContract(ibase(rpc, extra)),
      /invokeContract argument|unknown invokeContract argument/);
    assert.equal(rpc.calls.total, 0);
  }
  const rpc = mockRpc();
  await refusesClean(invokeContract(ibase(rpc), { contractId: VAULT }),
    /invokeContract takes one argument/);
  assert.equal(rpc.calls.total, 0);
  for (const bad of [null, undefined, [], SEED, 42]) {
    const p = invokeContract(bad);
    assert.ok(p instanceof Promise, "refusal is a rejection, not a sync throw");
    await refusesClean(p, /invokeContract arguments must be an object/);
  }
  const rpc2 = mockRpc();
  await refusesClean(invokeContract({ ...ibase(rpc2),
    get contractId() { throw new Error(SEED); } }),
    /invokeContract argument contractId must be readable/);
  assert.equal(rpc2.calls.total, 0);
  let read = false;
  const rpc3 = mockRpc();
  const opts = ibase(rpc3);
  Object.defineProperty(opts, "zzz", { enumerable: true,
    get() { read = true; throw new Error(SEED); } });
  await refusesClean(invokeContract(opts), /unknown invokeContract argument/);
  assert.equal(read, false);
});

test("invoke contractId/method/args/signer junk refuses named before RPC", async () => {
  const cases = [
    [{ contractId: SEED }, /contractId/],
    [{ contractId: KP.publicKey() }, /contractId/],
    [{ contractId: { toString: () => SEED } }, /contractId/],
    [{ contractId: undefined }, /contractId/],
    [{ method: SEED }, /method/],
    [{ method: undefined }, /method/],
    [{ method: 42 }, /method/],
    [{ method: "" }, /method/],
    [{ method: "spend now" }, /method/],
    [{ args: undefined }, /args/],
    [{ args: "ab" }, /args/],
    [{ args: [,] }, /args/],
    [{ args: ["x"] }, /args/],
    [{ signer: SEED }, /signer/],
    [{ signer: undefined }, /signer/],
    [{ signer: { publicKey: () => SEED, sign() {} } }, /signer/],
    [{ signer: { publicKey: () => VAULT, sign() {} } }, /signer/],
    [{ signer: { publicKey: () => KP.publicKey() } }, /signer/],
    [{ signer: { publicKey() { throw new Error(SEED); }, sign() {} } }, /signer/],
    [{ signer: StellarSdk.Keypair.fromPublicKey(KP.publicKey()) }, /signer/],
  ];
  for (const [extra, pattern] of cases) {
    const rpc = mockRpc();
    await refusesClean(invokeContract(ibase(rpc, extra)), pattern);
    assert.equal(rpc.calls.total, 0, JSON.stringify(Object.keys(extra)));
  }
  const rpc = mockRpc();
  const evilArgs = [StellarSdk.nativeToScVal(1n, { type: "i128" })];
  Object.defineProperty(evilArgs, "0", { enumerable: true,
    get() { throw new Error(SEED); } });
  await refusesClean(invokeContract(ibase(rpc, { args: evilArgs })), /args/);
  assert.equal(rpc.calls.total, 0);
});

test("invoke poll/sleep/rpcImpl junk refuses named before RPC", async () => {
  const cases = [
    [{ pollAttempts: 0 }, /pollAttempts/],
    [{ pollAttempts: -1 }, /pollAttempts/],
    [{ pollAttempts: NaN }, /pollAttempts/],
    [{ pollAttempts: Infinity }, /pollAttempts/],
    [{ pollAttempts: "5" }, /pollAttempts/],
    [{ pollAttempts: 1.5 }, /pollAttempts/],
    [{ pollAttempts: 10001 }, /pollAttempts/],
    [{ pollIntervalMs: -1 }, /pollIntervalMs/],
    [{ pollIntervalMs: NaN }, /pollIntervalMs/],
    [{ pollIntervalMs: Infinity }, /pollIntervalMs/],
    [{ pollIntervalMs: SEED }, /pollIntervalMs/],
    [{ pollIntervalMs: 600001 }, /pollIntervalMs/],
    [{ sleepImpl: "x" }, /sleepImpl/],
    [{ sleepImpl: null }, /sleepImpl/],
  ];
  for (const [extra, pattern] of cases) {
    const rpc = mockRpc();
    await refusesClean(invokeContract(ibase(rpc, extra)), pattern);
    assert.equal(rpc.calls.total, 0);
  }
  await refusesClean(invokeContract(ibase({ getAccount: async () => {} })),
    /rpcImpl must be a Soroban RPC server/);
  await refusesClean(invokeContract(ibase(SEED)), /rpcImpl/);
  await refusesClean(invokeContract(ibase(
    { get getAccount() { throw new Error(SEED); } })),
    /rpcImpl must be readable/);
});

test("submit unknown/identity keys, extra args, non-object opts refuse named before send; unknown getter unread", async () => {
  for (const extra of [{ rpcURL: "https://x" }, { rpcUrl: "https://x" },
      { signerKeypair: KP }, { contractId: VAULT }, { method: "spend" },
      { zzz: 1 }]) {
    const rpc = submitRpc();
    await refusesClean(submitAndConfirmTx(fakeTx(), sbase(rpc, extra)),
      /submitAndConfirmTx argument|unknown submitAndConfirmTx argument/);
    assert.equal(rpc.calls.total, 0);
  }
  const rpc = submitRpc();
  await refusesClean(submitAndConfirmTx(fakeTx(), sbase(rpc), { signer: KP }),
    /submitAndConfirmTx takes two arguments/);
  assert.equal(rpc.calls.total, 0);
  for (const bad of [null, [], SEED, 42])
    await refusesClean(submitAndConfirmTx(fakeTx(), bad),
      /submitAndConfirmTx arguments must be an object/);
  const rpc2 = submitRpc();
  await refusesClean(submitAndConfirmTx(fakeTx(), { ...sbase(rpc2),
    get rpcImpl() { throw new Error(SEED); } }),
    /submitAndConfirmTx argument rpcImpl must be readable/);
  assert.equal(rpc2.calls.total, 0);
  let read = false;
  const opts = sbase(submitRpc());
  Object.defineProperty(opts, "zzz", { enumerable: true,
    get() { read = true; throw new Error(SEED); } });
  await refusesClean(submitAndConfirmTx(fakeTx(), opts),
    /unknown submitAndConfirmTx argument/);
  assert.equal(read, false);
});

test("submit tx/signer junk refuses named before send, seed never signed or minted as hash", async () => {
  const cases = [
    [null, {}, /tx/],
    [SEED, {}, /tx/],
    [{}, {}, /tx/],
    [fakeTx({ hash: () => SEED }), {}, /tx\.hash/],
    [fakeTx({ hash: () => Buffer.alloc(16) }), {}, /tx\.hash/],
    [fakeTx({ hash() { throw new Error(SEED); } }), {}, /tx\.hash/],
    [fakeTx({ sign() { throw new Error(SEED); } }), {}, /tx\.sign/],
    [{ hash: () => Buffer.alloc(32, 7) }, {}, /tx\.sign/],
    [fakeTx(), { signer: SEED }, /signer/],
    [fakeTx(), { signer: { publicKey: () => "GSETTLER" } }, /signer/],
    [fakeTx(), { signer: { publicKey: () => SEED, sign() {} } }, /signer/],
    [fakeTx(), { signer: StellarSdk.Keypair.fromPublicKey(KP.publicKey()) }, /signer/],
  ];
  for (const [tx, extra, pattern] of cases) {
    const rpc = submitRpc();
    await refusesClean(submitAndConfirmTx(tx, sbase(rpc, extra)), pattern);
    assert.equal(rpc.calls.total, 0);
  }
});

test("submit poll/sleep/rpcImpl junk refuses named before send", async () => {
  const cases = [
    [{ pollAttempts: 0 }, /pollAttempts/],
    [{ pollAttempts: NaN }, /pollAttempts/],
    [{ pollAttempts: Infinity }, /pollAttempts/],
    [{ pollAttempts: "3" }, /pollAttempts/],
    [{ pollIntervalMs: -5 }, /pollIntervalMs/],
    [{ pollIntervalMs: SEED }, /pollIntervalMs/],
    [{ sleepImpl: 42 }, /sleepImpl/],
  ];
  for (const [extra, pattern] of cases) {
    const rpc = submitRpc();
    await refusesClean(submitAndConfirmTx(fakeTx(), sbase(rpc, extra)), pattern);
    assert.equal(rpc.calls.total, 0);
  }
  await refusesClean(submitAndConfirmTx(fakeTx(),
    sbase({ sendTransaction: async () => ({ status: "PENDING" }) })),
    /rpcImpl must be a Soroban RPC server/);
  await refusesClean(submitAndConfirmTx(fakeTx(), sbase(
    { get sendTransaction() { throw new Error(SEED); },
      getTransaction: async () => ({}) })),
    /rpcImpl must be readable/);
});
