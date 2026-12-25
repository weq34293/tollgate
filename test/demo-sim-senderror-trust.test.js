import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { submitAndConfirmTx, invokeContract } from "../src/vault.js";
import {
  demoSimAssemble, demoSimResultNative, demoSimDenialOrOk,
  demoSimErrorText,
} from "../src/demo-sim.js";

// The demo scripts' sim surface + the TX_UNCONFIRMED sendError
// suffix (2026-12-25 probe, throwaway seed): approval/force-
// denials/native-x402/verify-live/fleet-native still ran the bare
// SDK isSimulationError ("error" in sim throws unnamed on null/42)
// into assembleTransaction / sim.result.retval ({} / [] /
// {result:{}} threw unnamed "reading 'auth'/'retval'/'type'", a
// throwing result.auth getter rode the seed out raw), verify-live
// and fleet threw `new Error(sim.error)` (seed echoed whole,
// {error:undefined} an empty unnamed throw), the denial-code
// fallback String(sim.error) called an arbitrary toString and
// minted a typed code from it, and simulatePayment answered
// {ok:true} for sim={} — a compliant-payment pass minted from
// garbage. The shared demo-sim helpers apply the src criteria
// (isSimError / assertSimSuccess / simResultNative, sim.error
// read once and only as a string) so garbage names the failure
// and nothing is signed on it. Same round, the residual
// sent.sendError surface: the TX_UNCONFIRMED "(last RPC error: …)"
// suffix ran sanitizeErrorText's coercion on a non-string
// sendError — an arbitrary toString was called and its marker
// echoed, a Symbol description rode out redacted, even an Error
// whose message was an evil object coerced. Only a string, or an
// Error with a string message read once, is rendered now; the
// rest names "unknown error". Honest paths byte-identical.
const SEED = StellarSdk.Keypair.random().secret(); // throwaway
const clean = (s, label) => {
  assert.equal(typeof s, "string", `${label}: not a string`);
  assert.ok(!s.includes(SEED), `${label}: seed echoed`);
  assert.ok(s.length <= 300, `${label}: unbounded (${s.length})`);
};
const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const td = () => new StellarSdk.SorobanDataBuilder().setResourceFee(1000);
const simOk = () => ({
  _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(7n, { type: "i128" }) },
  transactionData: td(),
});
const probeTx = () => new StellarSdk.TransactionBuilder(
  new StellarSdk.Account(MERCHANT, "7"),
  { fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET })
  .addOperation(new StellarSdk.Contract(VAULT).call("spend"))
  .setTimeout(60).build();

test("demo-sim: honest assemble/read/denial unchanged", () => {
  const prepared = demoSimAssemble(probeTx(), simOk(), "probe sim failed: ");
  assert.equal(prepared.operations.length, 1);
  assert.equal(demoSimResultNative(simOk()), 7n);
  assert.deepEqual(demoSimDenialOrOk(simOk(), VAULT), { ok: true });
  // Honest denial: code from the error text, text byte-identical.
  assert.deepEqual(
    demoSimDenialOrOk(
      { error: "HostError: Error(Contract, #5) budget" }, VAULT),
    { ok: false, errorCode: 5,
      error: "HostError: Error(Contract, #5) budget" });
  assert.equal(demoSimErrorText({ error: "host trap: boom" }),
    "host trap: boom");
  // Honest error throws keep each call site's exact prefix/text.
  assert.throws(
    () => demoSimAssemble(probeTx(), { error: "host trap: boom" },
      "probe sim failed: "),
    (e) => e.message === "probe sim failed: host trap: boom");
  assert.throws(
    () => demoSimResultNative({ error: "host trap: boom" }),
    (e) => e.message === "host trap: boom");
});

test("demo-sim: garbage sim names the failure, never ok", () => {
  const garbage = [
    null, undefined, 42, "x", {}, [], { result: {} },
    { result: { auth: [] } },
    { _parsed: true, result: { auth: [] }, transactionData: {} },
    { _parsed: true, result: { auth: [] },
      transactionData: { build() { throw new Error(SEED); } } },
    Object.defineProperty({}, "result",
      { get() { throw new Error(SEED); } }),
    { _parsed: true, transactionData: td(),
      result: Object.defineProperty({}, "auth",
        { get() { throw new Error(SEED); } }) },
    { _parsed: true, result: { auth: "x" }, transactionData: td() },
  ];
  for (const sim of garbage) {
    assert.throws(
      () => demoSimAssemble(probeTx(), sim, "probe sim failed: "),
      (e) => {
        clean(e.message, "demo assemble garbage");
        assert.match(e.message,
          /^(probe sim failed: unknown error|(malformed simulation|assemble transaction failed): )/);
        return true;
      });
    // A garbage success is never a compliant-payment pass: a
    // non-object sim is an error answer with unknown text, a
    // success-shaped garbage throws the named malformed shape.
    if (sim === null || sim === undefined || typeof sim !== "object") {
      assert.deepEqual(demoSimDenialOrOk(sim, VAULT),
        { ok: false, errorCode: null, error: "unknown error" });
    } else {
      assert.throws(() => demoSimDenialOrOk(sim, VAULT), (e) => {
        clean(e.message, "demo denial garbage");
        assert.match(e.message,
          /^(malformed simulation|assemble transaction failed): /);
        return true;
      });
    }
  }
  for (const sim of [null, 42, {}, [], { result: {} },
      { result: { retval: null } },
      Object.defineProperty({}, "result",
        { get() { throw new Error(SEED); } })]) {
    assert.throws(() => demoSimResultNative(sim), (e) => {
      clean(e.message, "demo read garbage");
      assert.match(e.message,
        /^(unknown error|malformed simulation: result has the wrong shape)$/);
      return true;
    });
  }
});

test("demo-sim: sim.error read once, string only", () => {
  let coerced = false;
  const evil = { toString() { coerced = true; return SEED; } };
  for (const sim of [{ error: undefined }, { error: 42 },
      { error: Symbol(SEED) }, { error: [SEED] }, { error: evil },
      Object.defineProperty({}, "error",
        { get() { throw new Error(SEED); } })]) {
    assert.equal(demoSimErrorText(sim), "unknown error");
    assert.throws(() => demoSimResultNative(sim),
      (e) => e.message === "unknown error");
    const d = demoSimDenialOrOk(sim, VAULT);
    assert.deepEqual(d, { ok: false, errorCode: null,
      error: "unknown error" });
  }
  // A toString minting a denial code is not read either.
  const minting = { error: { toString() {
    coerced = true; return "Error(Contract, #5)"; } } };
  assert.equal(demoSimDenialOrOk(minting, VAULT).errorCode, null);
  // Past-u32 codes are not minted (parseContractError philosophy).
  assert.equal(demoSimDenialOrOk(
    { error: "Error(Contract, #4294967296)" }, VAULT).errorCode, null);
  assert.equal(coerced, false, "sim.error toString must not be called");
});

const fakeTx = { hash: () => Buffer.alloc(32, 7) };
const HASH = "07".repeat(32);
const UNCONFIRMED = `tx not confirmed in time: ${HASH} — check this `
  + "hash on-chain before retrying; a blind retry can double-spend "
  + "if it landed";
const submit = (sent, got = { status: "NOT_FOUND" }) =>
  submitAndConfirmTx(fakeTx, {
    rpcImpl: { sendTransaction: async () => sent,
      getTransaction: typeof got === "function" ? got : async () => got },
    pollAttempts: 1, sleepImpl: async () => {} });

test("sendError suffix: honest string/Error unchanged, evil unknown", async () => {
  // Honest shapes byte-identical: Error (transport throw / RPC
  // sendError) and a plain string.
  await assert.rejects(submit(
    { status: "PENDING", sendError: new Error("RPC 503") }),
    (e) => e.code === "TX_UNCONFIRMED" && e.hash === HASH
      && e.message === `${UNCONFIRMED} (last RPC error: RPC 503)`);
  await assert.rejects(submit(
    { status: "PENDING", sendError: "RPC 503" }),
    (e) => e.message === `${UNCONFIRMED} (last RPC error: RPC 503)`);
  await assert.rejects(submit({ status: "PENDING" },
    async () => { throw new Error("RPC 503"); }),
    (e) => e.message === `${UNCONFIRMED} (last RPC error: RPC 503)`);

  let coerced = false;
  const evilMsg = new Error("x");
  evilMsg.message = { toString() { coerced = true; return SEED; } };
  const throwingMsg = new Error("x");
  Object.defineProperty(throwingMsg, "message",
    { get() { throw new Error(SEED); } });
  for (const sendError of [
    { toString() { coerced = true; return `MARKER ${SEED}`; } },
    Symbol(SEED), [SEED], 42, true, evilMsg, throwingMsg,
  ]) {
    await assert.rejects(submit({ status: "PENDING", sendError }),
      (e) => {
        clean(e.message, "evil sendError");
        assert.equal(e.code, "TX_UNCONFIRMED");
        assert.equal(e.hash, HASH);
        assert.equal(e.message,
          `${UNCONFIRMED} (last RPC error: unknown error)`);
        return true;
      });
  }
  // A non-Error getTransaction throw is the same suffix surface.
  await assert.rejects(submit({ status: "PENDING" },
    async () => { throw { toString() { coerced = true; return SEED; } }; }),
    (e) => e.message === `${UNCONFIRMED} (last RPC error: unknown error)`);
  assert.equal(coerced, false, "sendError toString must not be called");

  // invokeContract twin: evil sendError, hash kept, named unknown.
  await assert.rejects(invokeContract({
    contractId: VAULT, method: "spend",
    args: [StellarSdk.Address.fromString(MERCHANT).toScVal(),
      StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
    signer: StellarSdk.Keypair.random(), sleepImpl: async () => {},
    pollAttempts: 1, pollIntervalMs: 0,
    rpcImpl: {
      getAccount: async (p) => new StellarSdk.Account(p, "7"),
      simulateTransaction: async () => simOk(),
      sendTransaction: async () => ({ status: "PENDING",
        sendError: { toString() { coerced = true; return SEED; } } }),
      getTransaction: async () => ({ status: "NOT_FOUND" }),
    } }),
    (e) => {
      clean(e.message, "invoke evil sendError");
      assert.equal(e.code, "TX_UNCONFIRMED");
      assert.match(e.message,
        / \(last RPC error: unknown error\)$/);
      return true;
    });
  assert.equal(coerced, false, "sendError toString must not be called");
});
