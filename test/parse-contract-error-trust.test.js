import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { invokeContract, VaultClient } from "../src/vault.js";

// parseContractError is internal (not exported): it decodes the
// untrusted RPC text on the spend paths — sim.error (invoke +
// checkSpend) and JSON.stringify(sent/got) after send-ERROR /
// tx-FAILED. Proven consequences (2026-12-25 probe, throwaway
// seed): String(text) called arbitrary toString/valueOf (a throw
// rode the seed itself out, a Symbol description / array /
// toString result minted a typed denial from a non-string), the
// UNKNOWN branch echoed the raw text whole into denied.message
// (seed/ANSI/bidi/credentialed URL, 100k chars, even a non-string
// object as message), a past-u32 digit string exported as the
// errorCode (1e+23, Infinity for 400 digits) and shadowed a later
// valid code, and at the JSON call sites a circular/BigInt/
// toJSON-throwing/getter-throwing sent/got threw unnamed with the
// tx hash lost — the rerun-into-double-spend shape. RPC text is
// untrusted data, so garbage degrades (null -> sanitized
// simulation-failed, or SEND_FAILED/TX_FAILED carrying the hash),
// never a minted denial, a raw echo, or a hash-less throw.
const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const SEED = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = `\x1b[2J\x1b[H${SEED}\u202e https://user:hunter2pw@rpc.example/k`;
const clean = (s, label) => {
  assert.equal(typeof s, "string", `${label}: not a string`);
  assert.ok(!s.includes(SEED), `${label}: seed echoed`);
  assert.ok(!s.includes("hunter2pw"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(s), `${label}: ANSI/bidi echoed`);
  assert.ok(s.length <= 260, `${label}: unbounded (${s.length})`);
};
const simOk = () => ({
  _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
});
const rpc = ({ sim, send, get }) => ({
  async getAccount(pub) { return new StellarSdk.Account(pub, "7"); },
  async simulateTransaction() { return sim ? sim() : simOk(); },
  async sendTransaction(tx) { return send(tx); },
  async getTransaction(hash) { return get(hash); },
});
const invoke = (rpcImpl) => invokeContract({
  contractId: VAULT, method: "spend",
  args: [StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
  signer: StellarSdk.Keypair.random(), rpcImpl,
  sleepImpl: async () => {}, pollAttempts: 2, pollIntervalMs: 0,
});
const simErr = (error) => invoke(rpc({ sim: () => ({ error }) }));
const sendErr = (sent) => invoke(rpc({
  send: async () => sent, get: async () => ({ status: "NOT_FOUND" }) }));
const failed = (got) => invoke(rpc({
  send: async () => ({ status: "PENDING" }), get: async () => got }));
const DENIED_14 = { errorCode: 14, code: "MERCHANT_CAP_EXCEEDED",
  message: "merchant sub-budget for this window exceeded",
  fix: "pay a different merchant, spend less, or wait for the window to roll" };

test("parseContractError: honest sim/send/failed/checkSpend paths unchanged", async () => {
  assert.deepEqual((await simErr("HostError: Error(Contract, #14)")).denied,
    DENIED_14);
  assert.deepEqual((await simErr("HostError: Error(Contract, #99)")).denied,
    { errorCode: 99, code: "UNKNOWN",
      message: "HostError: Error(Contract, #99)" });
  assert.deepEqual((await simErr("Error(Contract, #0)")).denied,
    { errorCode: 0, code: "UNKNOWN", message: "Error(Contract, #0)" });
  assert.deepEqual((await simErr("Error(Contract, #4294967295)")).denied,
    { errorCode: 4294967295, code: "UNKNOWN",
      message: "Error(Contract, #4294967295)" });
  assert.deepEqual((await simErr("Error(Contract, #00014)")).denied, DENIED_14);
  // First valid match wins, as before.
  assert.equal((await simErr(
    "Error(Contract, #7) then Error(Contract, #14)")).denied.errorCode, 7);
  await assert.rejects(simErr("resource limit exceeded"),
    (e) => e.message === "simulation failed: resource limit exceeded");
  // JSON.stringify call sites: the quoted JSON text is the honest
  // UNKNOWN message, byte-identical; the hash rides along.
  const sentUnknown = await sendErr(
    { status: "ERROR", errorResult: "Error(Contract, #99)" });
  assert.deepEqual(sentUnknown.denied,
    { errorCode: 99, code: "UNKNOWN", message: "\"Error(Contract, #99)\"" });
  assert.match(sentUnknown.hash, /^[0-9a-f]{64}$/);
  const sent14 = await sendErr(
    { status: "ERROR", errorResult: "Error(Contract, #14)" });
  assert.deepEqual(sent14.denied, DENIED_14);
  assert.match(sent14.hash, /^[0-9a-f]{64}$/);
  const failed14 = await failed(
    { status: "FAILED", resultXdr: "Error(Contract, #14)" });
  assert.deepEqual(failed14.denied, DENIED_14);
  assert.match(failed14.hash, /^[0-9a-f]{64}$/);
  const failedUnknown = await failed(
    { status: "FAILED", resultXdr: "Error(Contract, #99)" });
  assert.deepEqual(failedUnknown.denied,
    { errorCode: 99, code: "UNKNOWN", message: "\"Error(Contract, #99)\"" });
  // checkSpend shares the sim.error decode.
  const vc = new VaultClient({ contractId: VAULT,
    agentKeypair: StellarSdk.Keypair.random(),
    rpcImpl: rpc({ sim: () => ({ error: "Error(Contract, #99)" }) }) });
  assert.deepEqual(
    (await vc.checkSpend({ to: MERCHANT, amountXlm: "1" })).denied,
    { errorCode: 99, code: "UNKNOWN", message: "Error(Contract, #99)" });
});

test("parseContractError: garbage sim.error degrades, never mints or echoes", async () => {
  // Past-u32 is not a code the contract can emit: no invented
  // errorCode (1e+23/Infinity), and it must not shadow a later
  // valid code (same skip rule as extractContractErrorCode).
  await assert.rejects(simErr("Error(Contract, #4294967296)"),
    (e) => e.message ===
      "simulation failed: Error(Contract, #4294967296)");
  await assert.rejects(simErr(`Error(Contract, #${"9".repeat(400)})`),
    (e) => (clean(e.message, "400-digit"), true));
  assert.deepEqual((await simErr(
    "Error(Contract, #4294967296) Error(Contract, #14)")).denied, DENIED_14);
  // UNKNOWN message is sanitized/bounded, not the raw RPC text.
  const evil = await simErr(`${EVIL} Error(Contract, #99)`);
  assert.equal(evil.denied.code, "UNKNOWN");
  assert.equal(evil.denied.errorCode, 99);
  clean(evil.denied.message, "unknown evil");
  const huge = await simErr(`${"x".repeat(100000)} Error(Contract, #99)`);
  assert.equal(huge.denied.errorCode, 99);
  clean(huge.denied.message, "unknown huge");
  // sanitizeErrorText recipe: a StrKey shape in the text redacts
  // like the simulation-failed throw of the same text.
  const withCid = await simErr(`contract ${VAULT} Error(Contract, #99)`);
  assert.equal(withCid.denied.message, "contract [strkey] Error(Contract, #99)");
  // Scan is bounded (256KiB, the diagnostics decoder's cap): a
  // code past the bound degrades instead of scanning unbounded
  // RPC text; a code inside it still decodes.
  await assert.rejects(simErr(`${"x".repeat(300000)} Error(Contract, #14)`),
    (e) => (clean(e.message, "past scan bound"), true));
  assert.deepEqual(
    (await simErr(`Error(Contract, #14) ${"x".repeat(300000)}`)).denied,
    DENIED_14);
  // Non-string sim.error: no String() coercion — arbitrary
  // toString/valueOf is never called, nothing mints a denial,
  // and the fallback throw is the sanitized unknown error.
  for (const bad of [
    { toString: () => "Error(Contract, #14)" },
    { toString: () => { throw new Error(SEED); } },
    { valueOf: () => { throw new Error(SEED); }, toString: undefined },
    Symbol("Error(Contract, #14)"),
    ["Error(Contract, #14)"],
    Object.create(null),
    14, 14n, null, undefined, true,
  ]) {
    await assert.rejects(simErr(bad),
      (e) => (clean(e.message, "non-string sim.error"), true));
  }
  // A throwing/stateful error getter: read once, degrade clean.
  await assert.rejects(
    invoke(rpc({ sim: () => ({ get error() { throw new Error(SEED); } }) })),
    (e) => e.message === "simulation failed: unknown error");
  let reads = 0;
  const stateful = await invoke(rpc({ sim: () => ({
    get error() { return ++reads === 1 ? "Error(Contract, #14)" : SEED; },
  }) }));
  assert.deepEqual(stateful.denied, DENIED_14);
  // checkSpend twin.
  const vc = new VaultClient({ contractId: VAULT,
    agentKeypair: StellarSdk.Keypair.random(),
    rpcImpl: rpc({ sim: () => ({
      error: { toString: () => { throw new Error(SEED); } } }) }) });
  await assert.rejects(vc.checkSpend({ to: MERCHANT, amountXlm: "1" }),
    (e) => (clean(e.message, "checkSpend"), true));
});

test("parseContractError: garbage sent/got degrades with the tx hash kept", async () => {
  const circSent = { status: "ERROR" }; circSent.self = circSent;
  const circGot = { status: "FAILED" }; circGot.self = circGot;
  const hashKept = (code) => (e) => {
    assert.equal(e.code, code);
    assert.match(e.hash, /^[0-9a-f]{64}$/);
    clean(e.message, code);
    return true;
  };
  // JSON.stringify hazards at the parse call sites (and the
  // SEND_FAILED fallback behind them): circular / BigInt /
  // toJSON-throwing / getter-throwing shapes degrade to the
  // named hash-carrying throw, never an unnamed hash-less one.
  for (const sent of [circSent,
    { status: "ERROR", errorResult: 14n },
    { status: "ERROR",
      errorResult: { toJSON: () => { throw new Error(SEED); } } },
    { status: "ERROR", get errorResult() { throw new Error(SEED); } },
    { status: "ERROR", errorResult: "Error(Contract, #4294967296)" },
  ]) {
    await assert.rejects(sendErr(sent), hashKept("SEND_FAILED"));
  }
  for (const got of [circGot,
    { status: "FAILED", resultXdr: 14n },
    { status: "FAILED", get resultXdr() { throw new Error(SEED); } },
    { status: "FAILED", resultXdr: "Error(Contract, #4294967296)" },
  ]) {
    await assert.rejects(failed(got), hashKept("TX_FAILED"));
  }
  // A throwing diagnostics getter must not lose the parse
  // fallback behind it (granular degrade, like the diagnostics
  // decoder itself).
  const diagGetter = await sendErr({ status: "ERROR",
    get diagnosticEvents() { throw new Error(SEED); },
    errorResult: "Error(Contract, #14)" });
  assert.deepEqual(diagGetter.denied, DENIED_14);
  assert.match(diagGetter.hash, /^[0-9a-f]{64}$/);
  // UNKNOWN echo through the JSON sites is sanitized/bounded.
  const evilSent = await sendErr({ status: "ERROR",
    errorResult: `${EVIL} Error(Contract, #99)` });
  assert.equal(evilSent.denied.errorCode, 99);
  clean(evilSent.denied.message, "send unknown evil");
  const hugeGot = await failed({ status: "FAILED",
    resultXdr: `${"y".repeat(100000)} Error(Contract, #99) ${SEED}` });
  assert.equal(hugeGot.denied.errorCode, 99);
  clean(hugeGot.denied.message, "failed unknown huge");
});
