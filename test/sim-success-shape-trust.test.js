import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { invokeContract, VaultClient } from "../src/vault.js";
import { extendDueEntries, instanceLedgerKey } from "../src/ttl.js";

// The sim SUCCESS shape, the residual after the send-status /
// sim-shape round (2026-12-25 probe, throwaway seed): isSimError
// only proved "not an error answer", never "a success answer".
// invokeContract fed sim={} (or [], {result:{}}) straight into
// assembleTransaction, which threw unnamed ("reading 'auth'"), and
// a transactionData.build / result.auth getter throwing the seed
// rode it out raw. checkSpend answered {ok:true} for sim={} / []
// / {result:null} / {result:{}} — a dry-run "safe to spend" minted
// from garbage. ttl.js submitFootprintTx was worse: sim={} and
// even {error:undefined} assembled, signed and SENT (the footprint
// op never reads result.auth, and the error branch keyed on
// simError !== undefined), and a non-string sim.error still went
// through sanitizeErrorText's coercion (arbitrary toString called,
// Symbol/array echoed redacted) unlike every other sim path.
// Criterion: an assemble path needs a readable result object plus
// a transactionData with a build function before anything is
// signed; checkSpend needs a decodable ScVal result.retval; ttl reads
// sim.error only as a string and an error answer always throws.
// Honest paths are byte-identical.
const SEED = StellarSdk.Keypair.random().secret(); // throwaway
const clean = (s, label) => {
  assert.equal(typeof s, "string", `${label}: not a string`);
  assert.ok(!s.includes(SEED), `${label}: seed echoed`);
  assert.ok(s.length <= 260, `${label}: unbounded (${s.length})`);
};
const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const td = () => new StellarSdk.SorobanDataBuilder().setResourceFee(1000);
const simOk = () => ({
  _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  transactionData: td(),
});
let sent = 0;
const rpcWith = (sim) => ({
  getAccount: async (p) => new StellarSdk.Account(p, "7"),
  simulateTransaction: async () => sim,
  sendTransaction: async () => { sent++; return { status: "PENDING" }; },
  getTransaction: async () => ({ status: "SUCCESS", ledger: 42 }),
});
const invoke = (sim) => invokeContract({
  contractId: VAULT, method: "spend",
  args: [StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
  signer: StellarSdk.Keypair.random(), sleepImpl: async () => {},
  pollAttempts: 1, pollIntervalMs: 0, rpcImpl: rpcWith(sim) });
const check = (sim) => new VaultClient({ contractId: VAULT,
  agentKeypair: StellarSdk.Keypair.random(), rpcImpl: rpcWith(sim) })
  .checkSpend({ to: MERCHANT, amountXlm: "1" });
const report = { entries: [{ kind: "instance", label: "instance",
  status: "due", ledgerKey: instanceLedgerKey(VAULT) }],
  extendToLedgers: 1000 };
const ttl = (sim) => extendDueEntries(report, {
  signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpcWith(sim),
  sleepImpl: async () => {} });

test("sim-success-shape: honest paths unchanged", async () => {
  sent = 0;
  const r = await invoke(simOk());
  assert.equal(r.ok, true);
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.equal(r.ledger, 42);
  assert.equal(sent, 1);
  assert.deepEqual(await check(simOk()), { ok: true });
  // Minimal honest checkSpend evidence: a decodable retval alone.
  assert.deepEqual(await check(
    { result: { retval: StellarSdk.xdr.ScVal.scvVoid() } }),
    { ok: true });
  sent = 0;
  const t = await ttl({ _parsed: true, minResourceFee: "1000",
    result: { auth: [] }, transactionData: td() });
  assert.equal(t.length, 1);
  assert.match(t[0].hash, /^[0-9a-f]{64}$/);
  assert.equal(t[0].ledger, 42);
  assert.deepEqual(t[0].entries, ["instance"]);
  assert.equal(sent, 1);
  // Honest ttl sim error text byte-identical; null already named
  // the unknown error before this round.
  await assert.rejects(ttl({ error: "host trap: boom" }),
    (e) => e.message === "simulation failed: host trap: boom");
  await assert.rejects(ttl({ error: null }),
    (e) => e.message === "simulation failed: unknown error");
});

test("sim-success-shape: invoke/checkSpend garbage never signs, never ok", async () => {
  const invokeGarbage = [
    {}, [], { note: SEED }, { result: {} }, { result: null },
    { _parsed: true, result: { auth: [] } },
    { _parsed: true, result: { auth: [] }, transactionData: {} },
    { _parsed: true, result: { auth: [] },
      transactionData: { build() { throw new Error(SEED); } } },
    Object.defineProperty({}, "result",
      { get() { throw new Error(SEED); } }),
    { _parsed: true, transactionData: td(),
      result: Object.defineProperty({}, "auth",
        { get() { throw new Error(SEED); } }) },
    { _parsed: true, result: { auth: "x" }, transactionData: td() },
    { _parsed: true, result: { auth: [{}] }, transactionData: td() },
  ];
  for (const sim of invokeGarbage) {
    sent = 0;
    await assert.rejects(invoke(sim), (e) => {
      clean(e.message, "invoke garbage sim");
      assert.match(e.message,
        /^(malformed simulation|assemble transaction failed): /);
      return true;
    });
    assert.equal(sent, 0, "garbage sim must not be signed/sent");
  }
  const checkGarbage = [
    {}, [], { result: null }, { result: 42 }, { result: {} },
    { result: { retval: 42 } }, { result: { retval: null } },
    Object.defineProperty({}, "result",
      { get() { throw new Error(SEED); } }),
  ];
  for (const sim of checkGarbage) {
    await assert.rejects(check(sim), (e) => {
      clean(e.message, "checkSpend garbage sim");
      assert.equal(e.message,
        "malformed simulation: result has the wrong shape");
      return true;
    });
  }
});

test("sim-success-shape: ttl garbage never sends, simError string-only", async () => {
  // Success-shaped garbage: assembled+sent before this round.
  for (const sim of [{}, [], { result: {} }, { result: { auth: [] } },
      { _parsed: true, result: { auth: [] }, transactionData: {} }]) {
    sent = 0;
    await assert.rejects(ttl(sim), (e) => {
      clean(e.message, "ttl garbage sim");
      assert.match(e.message, /malformed/);
      return true;
    });
    assert.equal(sent, 0, "garbage sim must not be signed/sent");
  }
  // An error answer always throws, whatever the error value is:
  // {error:undefined} assembled+sent before this round, and
  // non-strings were coerced through sanitize (toString called,
  // Symbol/array echoed redacted).
  let coerced = false;
  const errorGarbage = [
    { error: undefined }, { error: 42 }, { error: Symbol(SEED) },
    { error: [SEED] },
    { error: { toString() { coerced = true; return SEED; } } },
  ];
  for (const sim of errorGarbage) {
    sent = 0;
    await assert.rejects(ttl(sim), (e) => {
      clean(e.message, "ttl garbage simError");
      assert.equal(e.message, "simulation failed: unknown error");
      return true;
    });
    assert.equal(sent, 0, "error sim must not be signed/sent");
  }
  assert.equal(coerced, false, "sim.error toString must not be called");
});
