import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { extractContractErrorCode } from "../src/vault.js";

// Real diagnostic events from testnet (same fixtures as
// test/indexer.test.js): capped vault denied #14, host mirror.
const DIAG_ERROR_14 = "AAAAAAAAAAAAAAABoMMYzgB9/T58NvllQjcXV/e5NYj8xQnM0mqmHANN7g4AAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAAAOAAAADgAAADZlc2NhbGF0aW5nIE9rKFNjRXJyb3JUeXBlOjpDb250cmFjdCkgZnJhbWUtZXhpdCB0byBFcnIAAA==";
const DIAG_HOST_14 = "AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAACAAAADwAAAA5ob3N0X2ZuX2ZhaWxlZAAAAAAAAgAAAAAAAAAOAAAAAQ==";
const CAPPED = "CCQMGGGOAB672PT4G34WKQRXC5L7POJVRD6MKCOM2JVKMHADJXXA5QVD";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const SEED = StellarSdk.Keypair.random().secret();
const ANSI = "\x1b[2J\x1b[H";
const ev = (head, code, cid = CAPPED) => ({ event: { contractId: cid,
  body: { v0: { topics: [{ sym: head }, { error: { contractCode: code } }] } } } });
const throwsClean = (fn, re) => assert.throws(fn, (e) => {
  assert.match(e.message, re);
  assert.ok(!e.message.includes(SEED), "seed echoed");
  assert.ok(!e.message.includes(ANSI), "ANSI echoed");
  assert.ok(e.message.length < 400, "refusal unbounded");
  return true;
});

// extractContractErrorCode is public API and also decodes
// untrusted RPC diagnostics on the spend path. Caller arguments
// (container, contractId, arity) refuse named like every other
// entry point; junk inside the diagnostics is skipped like the
// garbage XDR string already was — never an unnamed throw, a
// seed echo, or a non-u32 "code" exported as audit fact.
test("extractContractErrorCode: honest paths unchanged", () => {
  assert.equal(extractContractErrorCode([DIAG_ERROR_14, DIAG_HOST_14], CAPPED), 14);
  assert.equal(extractContractErrorCode([DIAG_HOST_14], CAPPED), 14);
  assert.equal(extractContractErrorCode([DIAG_ERROR_14], VAULT), null);
  assert.equal(extractContractErrorCode([DIAG_ERROR_14, DIAG_HOST_14], VAULT), 14);
  assert.equal(extractContractErrorCode([], CAPPED), null);
  assert.equal(extractContractErrorCode(null, CAPPED), null);
  assert.equal(extractContractErrorCode(undefined, CAPPED), null);
  assert.equal(extractContractErrorCode(), null);
  assert.equal(extractContractErrorCode(["garbage"], CAPPED), null);
  assert.equal(extractContractErrorCode([DIAG_ERROR_14]), 14); // no filter
  const parsed = StellarSdk.xdr.DiagnosticEvent.fromXDR(DIAG_ERROR_14, "base64");
  assert.equal(extractContractErrorCode([parsed], CAPPED), 14);
  assert.equal(extractContractErrorCode([ev("error", 0)], CAPPED), 0);
  assert.equal(extractContractErrorCode([ev("error", 4294967295)], CAPPED),
    4294967295);
  assert.equal(extractContractErrorCode([ev("host_fn_failed", 7, null),
    ev("error", 14)], CAPPED), 14); // vault error beats host mirror
  assert.equal(extractContractErrorCode([ev("error", 7),
    ev("error", 9)], CAPPED), 7); // first vault error wins
  const sparse = new Array(3);
  sparse[2] = ev("error", 14);
  assert.equal(extractContractErrorCode(sparse, CAPPED), 14);
  const bytes = StellarSdk.StrKey.decodeContract(CAPPED);
  assert.equal(extractContractErrorCode(
    [ev("error", 14, { value: bytes })], CAPPED), 14);
  assert.equal(extractContractErrorCode(
    [ev("error", 14, { value: [...bytes] })], CAPPED), 14);
});

test("extractContractErrorCode: caller arguments refuse named", () => {
  for (const bad of [42, {}, true, 14n, Symbol("x"), DIAG_ERROR_14, SEED,
    { 0: DIAG_ERROR_14, length: 1 }, new Set([DIAG_ERROR_14])]) {
    throwsClean(() => extractContractErrorCode(bad, CAPPED),
      /extractContractErrorCode argument diagnosticEvents must be an array/);
  }
  function* gen() { yield DIAG_ERROR_14; }
  throwsClean(() => extractContractErrorCode(gen(), CAPPED),
    /diagnosticEvents must be an array/);
  throwsClean(() => extractContractErrorCode(
    new Array(10001).fill("garbage"), CAPPED), /at most 10000/);
  throwsClean(() => extractContractErrorCode(new Proxy([], {
    get(t, p) { if (p === "length") throw new Error(SEED); return t[p]; },
  }), CAPPED), /diagnosticEvents must be a readable array/);
  for (const badId of [SEED, ANSI, "C".repeat(100000), 42, null, "",
    StellarSdk.Keypair.random().publicKey(), Symbol("c"),
    { toString: () => SEED },
    CAPPED.slice(0, -1) + (CAPPED.endsWith("A") ? "B" : "A")]) {
    throwsClean(() => extractContractErrorCode([DIAG_ERROR_14], badId),
      /extractContractErrorCode argument contractId/);
  }
  throwsClean(() => extractContractErrorCode([DIAG_ERROR_14], CAPPED, SEED),
    /extra arguments are not accepted/);
});

test("extractContractErrorCode: junk diagnostics skipped, never echoed", () => {
  // A type-confused code is not a contract error code (u32 in XDR):
  // it must not shadow a later valid error or overwrite the host
  // mirror, and Number() coercion ("0x10" -> 16, true -> 1) must
  // not mint one.
  for (const code of [-1, 1.5, NaN, Infinity, 4294967296, 1e23, "14",
    "0x10", true, "", [], [14], 14n, Symbol("c"),
    { valueOf() { throw new Error(SEED); } }, { valueOf: () => 14 }]) {
    assert.equal(extractContractErrorCode(
      [ev("error", code), ev("error", 14)], CAPPED), 14);
    assert.equal(extractContractErrorCode(
      [ev("host_fn_failed", 14, null), ev("host_fn_failed", code, null)],
      CAPPED), 14);
  }
  // Throwing getters anywhere in an element skip that element.
  const throwers = [
    { get event() { throw new Error(SEED); } },
    { event: { contractId: CAPPED, body: { v0: {
      get topics() { throw new Error(SEED); } } } } },
    { event: { contractId: CAPPED, body: { v0: { topics: [
      { sym: { toString() { throw new Error(SEED); } } },
      { error: { contractCode: 14 } }] } } } },
    { event: { contractId: CAPPED, body: { v0: { topics: [
      { sym: "error" }, { get error() { throw new Error(SEED); } }] } } } },
    ev("error", 14, { get value() { throw new Error(SEED); } }),
  ];
  const holey = [ev("error", 14)];
  Object.defineProperty(holey, "0", { get() { throw new Error(SEED); } });
  throwers.push(holey);
  for (const bad of throwers) {
    if (Array.isArray(bad)) bad.push(ev("error", 14));
    const list = Array.isArray(bad) ? bad : [bad, ev("error", 14)];
    assert.equal(extractContractErrorCode(list, CAPPED), 14);
  }
  // Malformed contractId shapes inside an event never throw raw
  // Buffer/SDK wording and never match the filter.
  for (const cid of [{ value: 42 }, { value: new Uint8Array(3) },
    { value: SEED.slice(0, 32) }, { value: new Array(1000).fill(1) },
    SEED, ANSI, 42, null]) {
    assert.equal(extractContractErrorCode([ev("error", 14, cid)], CAPPED),
      null);
  }
  assert.equal(extractContractErrorCode(
    [null, undefined, 42, true, 14n, Symbol("s"), () => {}, [], "!!!",
     "A".repeat(300000), ev("error", 14)], CAPPED), 14);
});
