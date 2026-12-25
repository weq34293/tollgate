import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  submitAndConfirmTx, invokeContract, getMerchantCap, getPending,
  VaultClient,
} from "../src/vault.js";
import { fetchVaultState } from "../src/indexer.js";

// The residual same-family surfaces after the send-rejected /
// indexer sim.error round (2026-12-25 probe, throwaway seed):
// submitAndConfirmTx/invokeContract read sent.status (twice),
// sent.sendError and got.status bare — a throwing getter rode the
// seed itself out with the tx hash lost (the rerun-into-double-
// spend shape), invokeContract's sent=null threw unnamed, and a
// stateful status getter showed each read a different answer.
// The sim shape itself was unguarded: SDK isSimulationError
// ("error" in sim) threw unnamed on a null/primitive sim in the
// indexer readCall, getMerchantCap/getPending and the
// invoke/checkSpend twins, a missing result/retval (or a throwing
// result/retval getter, or a proxy whose `has` trap throws) threw
// unnamed or rode the seed out, and getMerchantCap/getPending's
// sanitizeErrorText(sim.error) still coerced non-strings (an
// arbitrary toString was called, a Symbol description/array was
// echoed redacted) and rode a throwing error getter's seed out.
// Same recipes as ttl.js's sentStatus read and the spend paths'
// simErrorDenied: status/sendError/got fields are read once and a
// throwing read is simply unknown (poll on to TX_UNCONFIRMED with
// the hash, never a hash-less throw), only a string sim.error is
// read, and a garbage sim/result shape names the failure instead
// of throwing unnamed. Honest paths are byte-identical.
const SEED = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = `\x1b[2J${SEED}\u202e https://user:hunter2pw@rpc.example/k`;
const clean = (s, label) => {
  assert.equal(typeof s, "string", `${label}: not a string`);
  assert.ok(!s.includes(SEED), `${label}: seed echoed`);
  assert.ok(!s.includes("hunter2pw"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(s), `${label}: ANSI/bidi echoed`);
  assert.ok(s.length <= 260, `${label}: unbounded (${s.length})`);
};
const fakeTx = { hash: () => Buffer.alloc(32, 7) };
const HASH = "07".repeat(32);
const UNCONFIRMED = `tx not confirmed in time: ${HASH} — check this `
  + "hash on-chain before retrying; a blind retry can double-spend "
  + "if it landed";
const submit = (sent, got = { status: "NOT_FOUND" }, pollAttempts = 1) =>
  submitAndConfirmTx(fakeTx, {
    rpcImpl: { sendTransaction: async () => sent,
      getTransaction: typeof got === "function" ? got : async () => got },
    pollAttempts, sleepImpl: async () => {} });

const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const simOk = () => ({
  _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
});
const invoke = ({ sent, got = { status: "NOT_FOUND" }, sim,
    pollAttempts = 1 }) => invokeContract({
  contractId: VAULT, method: "spend",
  args: [StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
  signer: StellarSdk.Keypair.random(), sleepImpl: async () => {},
  pollAttempts, pollIntervalMs: 0,
  rpcImpl: {
    getAccount: async (p) => new StellarSdk.Account(p, "7"),
    simulateTransaction: async () => (sim === undefined ? simOk() : sim),
    sendTransaction: async () => sent,
    getTransaction: typeof got === "function" ? got : async () => got,
  } });

const agent = StellarSdk.Keypair.random().publicKey();
const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const rpcWithSim = (sim) => ({
  getAccount: async (a) => new StellarSdk.Account(a, "0"),
  simulateTransaction: async () => sim,
  sendTransaction: async () => ({ status: "PENDING" }),
  getTransaction: async () => ({ status: "NOT_FOUND" }) });
const stateErr = (sim) =>
  fetchVaultState({ contractId, agent, rpcImpl: rpcWithSim(sim) });
const cap = (sim) => getMerchantCap({ contractId, merchant: MERCHANT,
  sourceAccount: agent, rpcImpl: rpcWithSim(sim) });
const pend = (sim) => getPending({ contractId, sourceAccount: agent,
  rpcImpl: rpcWithSim(sim) });
const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o).map(
  ([k, v]) => new StellarSdk.xdr.ScMapEntry(
    { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
const pendingState = (pendingSim) => fetchVaultState(
  { contractId, agent, rpcImpl: {
    ...rpcWithSim(null),
    simulateTransaction: async (tx) => {
      const fn = Buffer.from(
        tx.operations[0].func.invokeContract.functionName.bytes).toString();
      if (fn === "get_pending") return pendingSim;
      if (fn === "get_policy") return { result: { retval: scMap({
        per_tx_cap: StellarSdk.nativeToScVal(10n, { type: "i128" }),
        window_limit: StellarSdk.nativeToScVal(100n, { type: "i128" }),
        window_ledgers: StellarSdk.nativeToScVal(100, { type: "u32" }),
        approval_threshold: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        revoked: StellarSdk.nativeToScVal(false, { type: "bool" }) }) } };
      if (fn === "window_state") return { result: { retval: scMap({
        spent: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        effective_spent: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        tx_count: StellarSdk.nativeToScVal(0, { type: "u32" }) }) } };
      if (fn === "vault_balance") return { result: { retval:
        StellarSdk.nativeToScVal(0n, { type: "i128" }) } };
      if (fn === "get_allowlist")
        return { result: { retval: StellarSdk.nativeToScVal([]) } };
      return { result: { retval: StellarSdk.nativeToScVal(0) } };
    } } });

test("send-status/sim-shape: honest paths unchanged", async () => {
  // submitAndConfirmTx: SUCCESS return, TRY_AGAIN_LATER and the
  // sendError-carrying TX_UNCONFIRMED byte-identical.
  assert.deepEqual(await submit({ status: "PENDING" },
    { status: "SUCCESS", ledger: 42, diagnosticEvents: ["d"],
      diagnosticEventsXdr: ["x"] }),
    { hash: HASH, status: "SUCCESS", ledger: 42,
      diagnosticEvents: ["d"], diagnosticEventsXdr: ["x"] });
  await assert.rejects(submit({ status: "TRY_AGAIN_LATER" }),
    (e) => e.code === "TRY_AGAIN_LATER" && e.retryable === true
      && e.hash === HASH && e.message ===
        `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was `
        + `submitted; safe to resubmit: ${HASH}`);
  await assert.rejects(submit(
    { status: "PENDING", sendError: new Error("RPC 503") }),
    (e) => e.code === "TX_UNCONFIRMED" && e.hash === HASH
      && e.message === `${UNCONFIRMED} (last RPC error: RPC 503)`);
  // invokeContract: SUCCESS shape and TRY_AGAIN_LATER unchanged.
  const ok = await invoke({ sent: { status: "PENDING" },
    got: { status: "SUCCESS", ledger: 43,
      returnValue: StellarSdk.nativeToScVal(1n, { type: "i128" }) } });
  assert.equal(ok.ok, true);
  assert.match(ok.hash, /^[0-9a-f]{64}$/);
  assert.equal(ok.ledger, 43);
  assert.equal(StellarSdk.scValToNative(ok.returnValue), 1n);
  await assert.rejects(invoke({ sent: { status: "TRY_AGAIN_LATER" } }),
    (e) => e.code === "TRY_AGAIN_LATER" && e.retryable === true
      && e.message ===
        `RPC did not accept the tx (TRY_AGAIN_LATER), nothing was `
        + `submitted; safe to resubmit: ${e.hash}`);
  // getMerchantCap/getPending honest value + honest sim error.
  assert.deepEqual(await cap(
    { result: { retval: StellarSdk.nativeToScVal(5n, { type: "i128" }) } }),
    { ok: true, capStroops: 5n, capXlm: "0.0000005" });
  assert.deepEqual(await pend(
    { result: { retval: StellarSdk.nativeToScVal([]) } }), []);
  for (const read of [cap, pend]) {
    await assert.rejects(read(
      { error: "HostError: Error(Contract, #14)" }),
      (e) => e.message ===
        "simulation failed: HostError: Error(Contract, #14)");
  }
  // Indexer readCall honest sim error; checkSpend honest ok.
  await assert.rejects(stateErr(
    { error: "HostError: Error(Storage, MissingValue) entry expired" }),
    (e) => e.message ===
      "HostError: Error(Storage, MissingValue) entry expired");
  const vc = new VaultClient({ contractId,
    agentKeypair: StellarSdk.Keypair.random(),
    rpcImpl: rpcWithSim(simOk()) });
  assert.deepEqual(await vc.checkSpend({ to: MERCHANT, amountXlm: "1" }),
    { ok: true });
});

test("sent/got status+sendError: garbage reads poll on, hash kept", async () => {
  // submitAndConfirmTx: a throwing status/sendError read is
  // unknown, never the seed and never hash-less — the poll runs
  // and ends in TX_UNCONFIRMED carrying the hash.
  for (const sent of [
    { get status() { throw new Error(SEED); } },
    { status: "PENDING", get sendError() { throw new Error(SEED); } },
    null, 42, "PENDING",
  ]) {
    await assert.rejects(submit(sent),
      (e) => e.code === "TX_UNCONFIRMED" && e.hash === HASH
        && e.message === UNCONFIRMED);
  }
  // Status is read once: a stateful getter cannot show the
  // TRY_AGAIN/ERROR checks different answers.
  let n = 0;
  await assert.rejects(submit(
    { get status() { return n++ ? "PENDING" : "ERROR"; },
      errorResult: "x" }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && e.message === "send rejected: \"x\"");
  n = 0;
  await assert.rejects(submit(
    { get status() { return n++ ? "ERROR" : "PENDING"; },
      errorResult: "x" }),
    (e) => e.code === "TX_UNCONFIRMED" && e.hash === HASH
      && e.message === UNCONFIRMED);
  // A throwing got.status read is one unknown poll, not the end:
  // the next poll can still confirm. SUCCESS with throwing
  // ledger/diagnostic getters still returns the confirmation.
  let polls = 0;
  assert.deepEqual(await submit({ status: "PENDING" }, async () =>
    ++polls === 1 ? { get status() { throw new Error(SEED); } }
      : { status: "SUCCESS", ledger: 44 }, 2),
    { hash: HASH, status: "SUCCESS", ledger: 44,
      diagnosticEvents: undefined, diagnosticEventsXdr: undefined });
  assert.deepEqual(await submit({ status: "PENDING" },
    { status: "SUCCESS",
      get ledger() { throw new Error(SEED); },
      get diagnosticEvents() { throw new Error(SEED); },
      get diagnosticEventsXdr() { throw new Error(SEED); } }),
    { hash: HASH, status: "SUCCESS", ledger: undefined,
      diagnosticEvents: undefined, diagnosticEventsXdr: undefined });
  // invokeContract twin: sent=null / throwing reads poll on.
  for (const sent of [null, 42,
    { get status() { throw new Error(SEED); } },
    { status: "PENDING", get sendError() { throw new Error(SEED); } },
  ]) {
    await assert.rejects(invoke({ sent }),
      (e) => e.code === "TX_UNCONFIRMED"
        && /^[0-9a-f]{64}$/.test(e.hash)
        && e.message === `tx not confirmed in time: ${e.hash} — check `
          + "this hash on-chain before retrying; a blind retry can "
          + "double-spend if it landed");
  }
  polls = 0;
  const ok = await invoke({ sent: { status: "PENDING" },
    got: async () => ++polls === 1
      ? { get status() { throw new Error(SEED); } }
      : { status: "SUCCESS",
          get ledger() { throw new Error(SEED); },
          get returnValue() { throw new Error(SEED); } },
    pollAttempts: 2 });
  assert.equal(ok.ok, true);
  assert.match(ok.hash, /^[0-9a-f]{64}$/);
  assert.equal(ok.ledger, undefined);
  assert.equal(ok.returnValue, undefined);
});

test("sim shape: garbage sim/result/retval degrades named", async () => {
  // Indexer readCall: a null/primitive/proxy sim is the named
  // unknown error; a missing result/retval (or throwing reads)
  // is the named malformed shape. Never unnamed, never the seed.
  for (const sim of [null, undefined, 42, "x", true, Symbol(SEED),
    new Proxy({}, { has() { throw new Error(SEED); } })]) {
    await assert.rejects(stateErr(sim),
      (e) => e.message === "unknown error");
  }
  for (const sim of [{}, [], { result: {} }, { result: null },
    { result: { retval: undefined } }, { result: { retval: null } },
    { get result() { throw new Error(SEED); } },
    { result: { get retval() { throw new Error(SEED); } } },
    { result: { retval: { get type() { throw new Error(SEED); } } } },
  ]) {
    await assert.rejects(stateErr(sim),
      (e) => e.message ===
        "malformed simulation: result has the wrong shape");
  }
  // Pending path: garbage sim is named partial state, not legacy.
  const s = await pendingState(null);
  assert.deepEqual(s.pending, []);
  assert.equal(s.pendingError, "unknown error");
  const s2 = await pendingState({});
  assert.deepEqual(s2.pending, []);
  assert.equal(s2.pendingError,
    "malformed simulation: result has the wrong shape");
  // getMerchantCap/getPending: only a string sim.error is read
  // (once); non-strings are never coerced, a throwing getter
  // names the unknown error, evil strings stay sanitized.
  for (const read of [cap, pend]) {
    for (const sim of [
      { get error() { throw new Error(SEED); } },
      { error: { toString: () => SEED } },
      { error: { toString: () => { throw new Error(SEED); } } },
      { error: Symbol(SEED) }, { error: Object.create(null) },
      { error: [EVIL] }, { error: null }, { error: undefined },
      null, 42, "x",
      new Proxy({}, { has() { throw new Error(SEED); } }),
    ]) {
      await assert.rejects(read(sim),
        (e) => e.message === "simulation failed: unknown error");
    }
    await assert.rejects(read({ error: EVIL }),
      (e) => e.message.startsWith("simulation failed: ")
        && (clean(e.message, "evil sim.error"), true));
    for (const sim of [{}, { result: {} }, { result: null },
      { result: { retval: null } },
      { get result() { throw new Error(SEED); } },
      { result: { get retval() { throw new Error(SEED); } } },
    ]) {
      await assert.rejects(read(sim),
        (e) => e.message ===
          "malformed simulation: result has the wrong shape");
    }
  }
  // invoke/checkSpend twins: a null/primitive/proxy sim is the
  // named simulation failure, nothing submitted.
  for (const sim of [null, 42, "x",
    new Proxy({}, { has() { throw new Error(SEED); } })]) {
    await assert.rejects(invoke({ sent: { status: "PENDING" }, sim }),
      (e) => e.message === "simulation failed: unknown error");
    const vc = new VaultClient({ contractId,
      agentKeypair: StellarSdk.Keypair.random(),
      rpcImpl: rpcWithSim(sim) });
    await assert.rejects(vc.checkSpend({ to: MERCHANT, amountXlm: "1" }),
      (e) => e.message === "simulation failed: unknown error");
  }
});
