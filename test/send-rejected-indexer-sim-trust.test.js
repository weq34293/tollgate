import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { submitAndConfirmTx } from "../src/vault.js";
import { fetchVaultState, fetchDenials } from "../src/indexer.js";

// The residual same-family input surfaces after the
// parseContractError round (2026-12-25 probe, throwaway seed):
// submitAndConfirmTx's send-rejected JSON.stringify(sent.errorResult
// ?? sent) threw unnamed with the tx hash lost (circular/BigInt) or
// rode the seed itself out (toJSON-throwing / errorResult getter),
// and in the indexer readCall's `throw new Error(sim.error)` echoed
// a seed/ANSI/bidi/credentialed URL whole (100k chars unbounded),
// threw unnamed on Symbol/null-prototype, and let an object's
// toString mint the legacy-vault "non-existent contract function"
// signal, while replayDenial's String(sim.error).match minted a
// typed denial from a Symbol description / array / toString result,
// let a past-u32 digit string shadow a later valid code, and
// scanned unbounded RPC text. Same recipes as the spend paths:
// jsonTextOrUndefined for the JSON pick, only a string sim.error is
// read (once), sanitizeErrorText bounds/redacts the throw, and the
// replay scan is 256KiB-bounded with past-u32 matches skipped.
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
const sendRejected = (sent) => submitAndConfirmTx(fakeTx, {
  rpcImpl: { sendTransaction: async () => sent,
    getTransaction: async () => ({ status: "NOT_FOUND" }) },
  pollAttempts: 1, sleepImpl: async () => {} });

const agent = StellarSdk.Keypair.random().publicKey();
const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const stateErr = (sim) => fetchVaultState({ contractId, agent, rpcImpl: {
  getAccount: async (a) => new StellarSdk.Account(a, "0"),
  simulateTransaction: async () => sim } });
const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o).map(
  ([k, v]) => new StellarSdk.xdr.ScMapEntry(
    { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
const pendingState = (pendingSim) => fetchVaultState(
  { contractId, agent, rpcImpl: {
    getAccount: async (a) => new StellarSdk.Account(a, "0"),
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

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const CAPPED = "CCQMGGGOAB672PT4G34WKQRXC5L7POJVRD6MKCOM2JVKMHADJXXA5QVD";
const agentKp = StellarSdk.Keypair.random();
const envelope = new StellarSdk.TransactionBuilder(
  new StellarSdk.Account(agentKp.publicKey(), "1"),
  { fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET })
  .addOperation(new StellarSdk.Contract(CAPPED).call("spend",
    StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" })))
  .setTimeout(60).build().toXDR();
const replay = (sim) => fetchDenials(
  { agent: agentKp.publicKey(), contractId: CAPPED }, null, {
    fetchImpl: async () => ({ ok: true, json: async () => ({
      _embedded: { records: [{ successful: false,
        hash: "aa".repeat(32), ledger: 10,
        created_at: "2026-12-17T00:00:00Z",
        envelope_xdr: envelope, result_xdr: null }] },
      _links: {} }) }),
    getTransaction: async () => ({}),
    replayRpc: { getAccount: async (a) => new StellarSdk.Account(a, "0"),
      simulateTransaction: async () => sim },
  }).then(({ denials }) => denials[0]);
const DENIED_14 = { errorCode: 14, code: "MERCHANT_CAP_EXCEEDED",
  message: "merchant sub-budget for this window exceeded",
  fix: "pay a different merchant, spend less, or wait for the window to roll" };

test("send-rejected/indexer sim: honest paths unchanged", async () => {
  // submitAndConfirmTx send ERROR: quoted-JSON message byte-identical.
  await assert.rejects(sendRejected(
    { status: "ERROR", errorResult: "txBadSeq" }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && e.message === "send rejected: \"txBadSeq\"");
  await assert.rejects(sendRejected(
    { status: "ERROR", errorResult: { result: { type: "txBadSeq" } } }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && e.message === "send rejected: {\"result\":{\"type\":\"txBadSeq\"}}");
  await assert.rejects(sendRejected({ status: "ERROR" }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && e.message === "send rejected: {\"status\":\"ERROR\"}");
  // readCall honest sim error: message byte-identical.
  await assert.rejects(stateErr(
    { error: "HostError: Error(Storage, MissingValue) entry expired" }),
    (e) => e.message ===
      "HostError: Error(Storage, MissingValue) entry expired");
  // Legacy-vault signal still reads as an empty queue, no error.
  const legacy = await pendingState({ error:
    "HostError: trying to invoke non-existent contract function get_pending" });
  assert.deepEqual(legacy.pending, []);
  assert.equal(legacy.pendingError, null);
  // Replay honest codes label exactly as before (leading zeros too);
  // an unknown code stays unlabelled.
  const d14 = await replay({ error: "HostError: Error(Contract, #14)" });
  assert.deepEqual(d14.reason, DENIED_14);
  assert.equal(d14.errorCode, 14);
  assert.equal(d14.reasonSource, "replay");
  assert.deepEqual(
    (await replay({ error: "Error(Contract, #00014)" })).reason, DENIED_14);
  const d99 = await replay({ error: "Error(Contract, #99)" });
  assert.equal(d99.reason, null);
  assert.equal(d99.errorCode, null);
  assert.equal(d99.reasonSource, null);
});

test("send-rejected: garbage sent degrades named with the hash kept", async () => {
  const circSent = { status: "ERROR" }; circSent.self = circSent;
  const circEr = {}; circEr.self = circEr;
  for (const sent of [circSent,
    { status: "ERROR", errorResult: circEr },
    { status: "ERROR", errorResult: 14n },
    { status: "ERROR",
      errorResult: { toJSON: () => { throw new Error(SEED); } } },
    { status: "ERROR", get errorResult() { throw new Error(SEED); } },
  ]) {
    await assert.rejects(sendRejected(sent),
      (e) => e.code === "SEND_FAILED" && e.hash === HASH
        && e.message === "send rejected: unknown error");
  }
  // Evil/huge errorResult text stays sanitized and bounded.
  await assert.rejects(sendRejected({ status: "ERROR", errorResult: EVIL }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && (clean(e.message, "evil errorResult"), true));
  await assert.rejects(sendRejected(
    { status: "ERROR", errorResult: "x".repeat(100000) }),
    (e) => e.code === "SEND_FAILED" && e.hash === HASH
      && (clean(e.message, "huge errorResult"), true));
});

test("indexer sim.error: garbage degrades, never mints or echoes", async () => {
  // readCall: evil/huge strings sanitize+bound like every other
  // sim-error surface; non-strings are never coerced (no arbitrary
  // toString/valueOf, no Symbol/null-prototype unnamed throw).
  await assert.rejects(stateErr({ error: EVIL }),
    (e) => (clean(e.message, "evil sim.error"), true));
  await assert.rejects(stateErr({ error: "x".repeat(100000) }),
    (e) => (clean(e.message, "huge sim.error"), true));
  for (const bad of [
    { toString: () => SEED },
    { toString: () => { throw new Error(SEED); } },
    Symbol(SEED), Object.create(null), [EVIL], 14n, 14, null, undefined,
  ]) {
    await assert.rejects(stateErr({ error: bad }),
      (e) => e.message === "unknown error");
  }
  await assert.rejects(
    stateErr({ get error() { throw new Error(SEED); } }),
    (e) => e.message === "unknown error");
  // Pending path: garbage is named partial state, never the legacy
  // signal an object's toString used to mint.
  for (const sim of [
    { error: Symbol(SEED) },
    { get error() { throw new Error(SEED); } },
    { error: { toString: () => "non-existent contract function" } },
  ]) {
    const s = await pendingState(sim);
    assert.deepEqual(s.pending, []);
    assert.equal(s.pendingError, "unknown error");
  }
  const evilPending = await pendingState({ error: EVIL });
  clean(evilPending.pendingError, "evil pendingError");
  // Replay: non-strings mint nothing; past-u32 matches are skipped
  // (first u32-valid code decides, as in parseContractError); the
  // scan is bounded at 256KiB.
  for (const sim of [
    { error: { toString: () => "Error(Contract, #14)" } },
    { error: Symbol("Error(Contract, #14)") },
    { error: ["Error(Contract, #14)"] },
    { get error() { throw new Error(SEED); } },
    { error: Object.create(null) },
    { error: EVIL },
    { error: `${"x".repeat(300000)} Error(Contract, #14)` },
  ]) {
    const d = await replay(sim);
    assert.equal(d.reason, null);
    assert.equal(d.errorCode, null);
  }
  assert.deepEqual((await replay({ error:
    "Error(Contract, #4294967296) Error(Contract, #14)" })).reason, DENIED_14);
  assert.deepEqual((await replay({ error:
    `Error(Contract, #${"9".repeat(400)}) Error(Contract, #14)` })).reason,
    DENIED_14);
  assert.deepEqual((await replay({ error:
    `Error(Contract, #14) ${"x".repeat(300000)}` })).reason, DENIED_14);
});
