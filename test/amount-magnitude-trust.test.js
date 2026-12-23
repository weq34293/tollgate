import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStroops, toStroops, fromStroops, I128_MAX, I128_MIN } from "../src/amount.js";

// Amount strings come from the agent side of the gate (policy JSON,
// MCP spend args, dashboard preview): magnitude must fail closed
// BEFORE a giant BigInt is allocated. The exponent alone was already
// shift-guarded, but digit count was not: a 1M-digit integer parsed
// into a 1M-digit BigInt (~0.6 s, superlinear), an exponent cancelling
// a 1M-digit fraction slipped the shift guard the same way, and every
// rejection echoed the whole input into the error (lint findings,
// logs, JSON) — a 1M-char amount produced a 1M-char message.
test("parseStroops bounds magnitude before BigInt allocation, errors never echo the whole input", () => {
  for (const huge of [
    "9".repeat(1_000_000),                       // giant integer part
    "1." + "0".repeat(1_000_000) + "e1000000",   // exponent cancels fraction length
    "1e999999999", "1e-999999999",               // giant exponent, both signs
    "1e" + "9".repeat(400),                      // exponent past Number range
    "9".repeat(200),                            // past the significant-digit bound
    "1e200",                                     // past the result-digit bound
  ]) {
    let err;
    try { parseStroops(huge); } catch (e) { err = e; }
    assert.ok(err, `expected rejection for ${huge.slice(0, 20)}…`);
    assert.match(err.message, /out of range/);
    assert.ok(err.message.length < 120,
      `error echoes input: ${err.message.length} chars`);
  }
  // Junk and sub-stroop rejections truncate the echo too.
  for (const bad of ["9".repeat(100_000) + "x",
                     "0." + "0".repeat(100_000) + "1"]) {
    let err;
    try { parseStroops(bad); } catch (e) { err = e; }
    assert.ok(err && err.message.length < 120,
      `error echoes input: ${err?.message.length} chars`);
  }
  // toStroops' own named bounds truncate as well: this parses to -1
  // XLM exactly, so the negative check is what fires.
  let err;
  try { toStroops("-1." + "0".repeat(100_000)); } catch (e) { err = e; }
  assert.match(err.message, /must not be negative/);
  assert.ok(err.message.length < 120, `error echoes input: ${err.message.length}`);
});

test("magnitude bound keeps the legal range and downstream i128 naming intact", () => {
  // Padding is not magnitude: leading/trailing zeros and a cancelling
  // exponent stay exact however long the padding runs.
  assert.equal(parseStroops("0".repeat(100_000) + "1"), 10_000_000n);
  assert.equal(parseStroops("1." + "0".repeat(100_000)), 10_000_000n);
  assert.equal(parseStroops("0." + "0".repeat(100_000) + "1e100001"), 10_000_000n);
  assert.equal(parseStroops("0." + "0".repeat(100_000)), 0n);
  // i128 edge and the forms downstream layers name themselves:
  // 1e40/1e100 parse (so toStroops/simulate say "i128", not a generic
  // range error), sub-stroop still says max-7-decimals.
  assert.equal(toStroops("17014118346046923173168730371588.4105727"), I128_MAX);
  assert.throws(() => toStroops("1e40"), /i128/);
  assert.equal(parseStroops("1e100"), 10n ** 107n);
  assert.throws(() => parseStroops("1e-8"), /7 decimals/);
  assert.equal(parseStroops(1e21), 10n ** 28n);
});

// fromStroops is the reverse face of the same bound: stroops strings
// reach it from untrusted RPC/Horizon/indexer decoding (dashboard
// amt(), audit report), and digit count was unbounded there too — a
// 1M-digit string allocated a 1M-digit BigInt (~0.63 s, superlinear)
// and rendered a 1M-char amount into the fleet page/report, a giant
// BigInt rendered the same, and the not-an-integer error echoed the
// whole input (1M chars, object toString included).

test("fromStroops bounds magnitude before BigInt allocation/render, errors never echo the whole input", () => {
  for (const huge of [
    "9".repeat(1_000_000),          // giant integer string
    "-" + "9".repeat(1_000_000),    // giant negative string
    "1" + "0".repeat(128),          // 129 significant digits, past the bound
    10n ** 1_000_000n,              // giant BigInt already allocated upstream
    -(10n ** 1_000_000n),
  ]) {
    let err;
    try { fromStroops(huge); } catch (e) { err = e; }
    assert.ok(err, "expected rejection for giant stroops");
    assert.match(err.message, /out of range/);
    assert.ok(err.message.length < 120,
      `error echoes input: ${err.message.length} chars`);
  }
  // Junk rejections truncate the echo too, object toString included.
  for (const bad of ["x".repeat(1_000_000),
                     "1." + "9".repeat(1_000_000),
                     { toString: () => "y".repeat(1_000_000) }]) {
    let err;
    try { fromStroops(bad); } catch (e) { err = e; }
    assert.ok(err && err.message.length < 120,
      `error echoes input: ${err?.message.length} chars`);
  }
});

test("fromStroops magnitude bound keeps i128 edges and padding exact", () => {
  // i128 boundary values format exactly, both signs, string and BigInt;
  // just past i128 still formats (toStroops names the i128 bound).
  assert.equal(fromStroops(I128_MAX.toString()),
    "17014118346046923173168730371588.4105727");
  assert.equal(fromStroops(I128_MIN.toString()),
    "-17014118346046923173168730371588.4105728");
  assert.equal(fromStroops(I128_MAX + 1n),
    "17014118346046923173168730371588.4105728");
  assert.equal(toStroops(fromStroops(I128_MAX)), I128_MAX);
  // 128 significant digits is the bound, not i128's 39: still exact.
  assert.equal(fromStroops("1" + "0".repeat(127)),
    "1" + "0".repeat(120));
  // Padding is not magnitude, same as parseStroops.
  assert.equal(fromStroops("0".repeat(100_000) + "10000000"), "1");
  assert.equal(fromStroops("-" + "0".repeat(100_000) + "1"), "-0.0000001");
  assert.equal(fromStroops("0".repeat(100_000)), "0");
  assert.equal(fromStroops(" 15000000 "), "1.5");
  assert.equal(fromStroops(15000000), "1.5");
});
