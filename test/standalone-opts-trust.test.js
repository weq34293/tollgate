// Standalone exported-function opts trust (2026-12-25 probe):
// rotateAgent/setMerchantCap/getMerchantCap/approveSpend/
// rejectSpend/getPending destructured their options bare —
// unknown keys (a typo'd rpcURL believed to route to the
// operator's RPC, a signerKeypair/agentKeypair believed to sign,
// an ownerKeypair on the read-only simulations) and extra
// positional arguments were silently ignored while the call
// proceeded, null threw an unnamed destructure TypeError and
// array/string options fell into unnamed SDK errors, a throwing
// field getter threw the seed itself, address fields
// (newAgent/merchant) rode the SDK's "Unsupported address type"
// error whole (seed/ANSI/huge/credentialed-URL/toString result),
// contractId rode "Invalid contract ID" whole after an RPC
// round-trip, a seed/ANSI sourceAccount was handed to
// getAccount (the seed transmitted to the RPC provider), capXlm
// leaked a seed-shaped value's 32-char prefix unnamed, and a
// junk ownerKeypair (seed string, missing, publicKey() returning
// or throwing a seed) failed unnamed or proceeded to RPC.
// Snapshot+validate at the boundary before any RPC, same recipes
// as the spend/OwnerClient entry points; honest zero cap-clear,
// digit-string/zero ids, C-address newAgent/merchant and the
// request-id refusal bytes pass exactly as before.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { rotateAgent, setMerchantCap, getMerchantCap, approveSpend,
         rejectSpend, getPending } from "../src/vault.js";

const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const OWNER = StellarSdk.Keypair.random();
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const SEED = "S" + "A".repeat(55);
const ANSI = "\x1b[2K" + "x".repeat(5000);
const CRED = "https://user:pass123@example.com/rpc?key=abc";

// Write path: simulation answers a typed contract denial, so an
// honest call resolves {ok:false,denied} exactly as on-chain.
// Read path: retval is the honest empty/zero answer.
function fakeRpc(retval) {
  const calls = [];
  return { calls,
    getAccount: async () => { calls.push("getAccount");
      return new StellarSdk.Account(MERCHANT, "0"); },
    simulateTransaction: async () => { calls.push("sim");
      return retval === undefined
        ? { error: "Error(Contract, #10)" }
        : { result: { retval } }; },
    sendTransaction: async () => { calls.push("send"); return {}; },
    getTransaction: async () => ({}) };
}
const vec = StellarSdk.xdr.ScVal.scvVec([]);
const i1280 = StellarSdk.nativeToScVal(0n, { type: "i128" });
const W = { contractId: VAULT, ownerKeypair: OWNER };

async function refusesClean(fn, pattern, rpc) {
  await assert.rejects(fn, (e) => {
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes(SEED), "seed must not ride the refusal");
    assert.ok(!e.message.includes(SEED.slice(0, 32)),
      "seed prefix must not ride the refusal");
    assert.ok(!e.message.includes("\x1b"), "ANSI must not ride the refusal");
    assert.ok(!e.message.includes("pass123"),
      "credential must not ride the refusal");
    assert.ok(e.message.length < 400, "refusal must be bounded");
    return true;
  });
  assert.equal(rpc.calls.length, 0, "nothing may reach RPC");
}

test("unknown/identity/typo keys refuse named on all six, nothing sent", async () => {
  const cases = [
    [(r) => rotateAgent({ ...W, newAgent: MERCHANT, bogus: 1, rpcImpl: r }),
     /unknown rotateAgent argument/],
    [(r) => rotateAgent({ ...W, newAgent: MERCHANT, rpcURL: CRED, rpcImpl: r }),
     /unknown rotateAgent argument/],
    [(r) => rotateAgent({ ...W, newAgent: MERCHANT,
       signerKeypair: StellarSdk.Keypair.random(), rpcImpl: r }),
     /rotateAgent argument signerKeypair is not accepted/],
    [(r) => setMerchantCap({ ...W, merchant: MERCHANT, cap: "1", rpcImpl: r }),
     /unknown setMerchantCap argument/],
    [(r) => approveSpend({ ...W, id: 1, agentKeypair: OWNER, rpcImpl: r }),
     /approveSpend argument agentKeypair is not accepted/],
    [(r) => rejectSpend({ ...W, id: 1, bogus: 1, rpcImpl: r }),
     /unknown rejectSpend argument/],
    [(r) => getMerchantCap({ contractId: VAULT, merchant: MERCHANT,
       sourceAccount: MERCHANT, ownerKeypair: OWNER, rpcImpl: r }),
     /getMerchantCap argument ownerKeypair is not accepted/],
    [(r) => getPending({ contractId: VAULT, sourceAccount: MERCHANT,
       bogus: 1, rpcImpl: r }), /unknown getPending argument/],
  ];
  for (const [fn, pattern] of cases) {
    const rpc = fakeRpc();
    await refusesClean(() => fn(rpc), pattern, rpc);
  }
});

test("extra arguments and non-object options refuse named, nothing sent", async () => {
  const rpc = fakeRpc();
  await refusesClean(
    () => rotateAgent({ ...W, newAgent: MERCHANT, rpcImpl: rpc },
      { contractId: VAULT }), /rotateAgent.*extra arguments/, rpc);
  await refusesClean(
    () => setMerchantCap({ ...W, merchant: MERCHANT, capXlm: "1",
      rpcImpl: rpc }, 1), /setMerchantCap.*extra arguments/, rpc);
  await refusesClean(
    () => getMerchantCap({ contractId: VAULT, merchant: MERCHANT,
      sourceAccount: MERCHANT, rpcImpl: rpc }, 1),
    /getMerchantCap.*extra arguments/, rpc);
  await refusesClean(() => approveSpend(null),
    /approveSpend arguments must be an object/, rpc);
  await refusesClean(() => rejectSpend([]),
    /rejectSpend arguments must be an object/, rpc);
  await refusesClean(() => getPending("x"),
    /getPending arguments must be an object/, rpc);
  await refusesClean(() => rotateAgent(),
    /rotateAgent arguments must be an object/, rpc);
});

test("throwing getters refuse named, seed never thrown", async () => {
  const rpc = fakeRpc();
  const field = { ...W, rpcImpl: rpc };
  Object.defineProperty(field, "newAgent",
    { enumerable: true, get() { throw new Error(SEED); } });
  await refusesClean(() => rotateAgent(field),
    /rotateAgent argument newAgent must be readable/, rpc);
  const src = { contractId: VAULT, rpcImpl: rpc };
  Object.defineProperty(src, "sourceAccount",
    { enumerable: true, get() { throw new Error(SEED); } });
  await refusesClean(() => getPending(src),
    /getPending argument sourceAccount must be readable/, rpc);
  // rpcImpl whose method getter throws: resolveRpc reads methods.
  const evilRpc = { simulateTransaction: async () => ({}),
    sendTransaction: async () => ({}), getTransaction: async () => ({}) };
  Object.defineProperty(evilRpc, "getAccount",
    { enumerable: true, get() { throw new Error(SEED); } });
  await refusesClean(
    () => approveSpend({ ...W, id: 1, rpcImpl: evilRpc }),
    /approveSpend argument rpcImpl/, rpc);
  // ownerKeypair whose publicKey getter / call throws the seed.
  const kpGetter = { sign() {} };
  Object.defineProperty(kpGetter, "publicKey",
    { enumerable: true, get() { throw new Error(SEED); } });
  await refusesClean(
    () => rotateAgent({ contractId: VAULT, ownerKeypair: kpGetter,
      newAgent: MERCHANT, rpcImpl: rpc }),
    /rotateAgent argument ownerKeypair/, rpc);
  await refusesClean(
    () => rotateAgent({ contractId: VAULT,
      ownerKeypair: { publicKey() { throw new Error(SEED); }, sign() {} },
      newAgent: MERCHANT, rpcImpl: rpc }),
    /rotateAgent argument ownerKeypair/, rpc);
});

test("address fields refuse named and redacted before RPC, toString never called", async () => {
  const rpc = fakeRpc();
  let coerced = false;
  const sneaky = { toString() { coerced = true; return SEED; } };
  for (const bad of [SEED, ANSI, CRED, 123, null, sneaky]) {
    await refusesClean(
      () => rotateAgent({ ...W, newAgent: bad, rpcImpl: rpc }),
      /rotateAgent argument newAgent/, rpc);
    await refusesClean(
      () => setMerchantCap({ ...W, merchant: bad, capXlm: "1", rpcImpl: rpc }),
      /setMerchantCap argument merchant/, rpc);
    await refusesClean(
      () => getMerchantCap({ contractId: VAULT, merchant: bad,
        sourceAccount: MERCHANT, rpcImpl: rpc }),
      /getMerchantCap argument merchant/, rpc);
    await refusesClean(
      () => rotateAgent({ contractId: bad, ownerKeypair: OWNER,
        newAgent: MERCHANT, rpcImpl: rpc }),
      /rotateAgent argument contractId/, rpc);
    await refusesClean(
      () => getPending({ contractId: VAULT, sourceAccount: bad, rpcImpl: rpc }),
      /getPending argument sourceAccount/, rpc);
  }
  // Wrong StrKey kind: a G account is not a vault, a C contract
  // cannot be the simulation source account.
  await refusesClean(
    () => getPending({ contractId: MERCHANT, sourceAccount: MERCHANT,
      rpcImpl: rpc }), /getPending argument contractId.*C\.\.\./, rpc);
  await refusesClean(
    () => getMerchantCap({ contractId: VAULT, merchant: MERCHANT,
      sourceAccount: VAULT, rpcImpl: rpc }),
    /getMerchantCap argument sourceAccount.*G\.\.\./, rpc);
  assert.equal(coerced, false);
});

test("capXlm and ownerKeypair refuse named and redacted, nothing sent", async () => {
  const rpc = fakeRpc();
  for (const bad of [SEED, ANSI, true, ["1"], "0x10", ""]) {
    await refusesClean(
      () => setMerchantCap({ ...W, merchant: MERCHANT, capXlm: bad,
        rpcImpl: rpc }), /setMerchantCap argument capXlm/, rpc);
  }
  for (const bad of [SEED, undefined, null, 123,
                     { publicKey: () => SEED, sign() {} },
                     { publicKey: () => MERCHANT },
                     { sign() {} }]) {
    await refusesClean(
      () => approveSpend({ contractId: VAULT, ownerKeypair: bad, id: 1,
        rpcImpl: rpc }), /approveSpend argument ownerKeypair/, rpc);
  }
});

test("request-id refusal bytes unchanged", async () => {
  const rpc = fakeRpc();
  await assert.rejects(
    () => approveSpend({ ...W, id: SEED, rpcImpl: rpc }),
    (e) => e.message ===
      'id must be a non-negative integer request id (u64 on-chain), ' +
      'got "[strkey]"');
  assert.equal(rpc.calls.length, 0);
});

test("honest paths unchanged: zero cap, digit-string/zero id, C addresses, reads", async () => {
  const rpc = fakeRpc();
  const denied = { ok: false, denied: { errorCode: 10,
    code: "INVALID_POLICY", message: "invalid policy parameters",
    fix: "check policy limits" } };
  assert.deepEqual(
    await rotateAgent({ ...W, newAgent: VAULT, rpcImpl: rpc }), denied);
  assert.deepEqual(await setMerchantCap(
    { ...W, merchant: MERCHANT, capXlm: "0", rpcImpl: rpc }), denied);
  assert.deepEqual(
    await approveSpend({ ...W, id: "007", rpcImpl: rpc }), denied);
  assert.deepEqual(
    await rejectSpend({ ...W, id: 0, rpcImpl: rpc }), denied);
  assert.ok(rpc.calls.length > 0, "honest writes reach RPC");
  const capRpc = fakeRpc(i1280);
  assert.deepEqual(await getMerchantCap({ contractId: VAULT,
    merchant: VAULT, sourceAccount: MERCHANT, rpcImpl: capRpc }),
    { ok: true, capStroops: 0n, capXlm: "0" });
  const pendRpc = fakeRpc(vec);
  assert.deepEqual(await getPending({ contractId: VAULT,
    sourceAccount: MERCHANT, rpcImpl: pendRpc }), []);
});
