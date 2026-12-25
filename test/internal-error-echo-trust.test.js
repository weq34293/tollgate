import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  parseLintArgs, main as lintMain, sanitizeErrorText, errorCauseOf,
} from "../src/lint.js";
import { parseDiffArgs, main as diffMain } from "../src/diff.js";
import { readOptionalDemoJson } from "../src/demo-env.js";
import { buildAuditReport, parseReportArgs } from "../src/report.js";
import { parseDashboardArgs } from "../src/dashboard.js";
import { loadState, parseArgs as parseNotifyArgs } from "../src/notify.js";
import { parseArgs as parseTtlArgs } from "../src/ttl-keeper.js";
import { main as deployMain } from "../src/deploy-vault.js";
import { recommendPolicy } from "../src/recommend.js";

// The internal e.message direct renders left after the 2026-12-25
// thrown-value seal (2026-12-26 probe, harmless marker): most are
// honest-only chains (report fromStroops, notify assertVaultIds,
// deploy-vault readFileSync/execFile — pinned byte-identical below,
// untouched), but three were reachable with an evil JS-API input.
// lint/diff parse*Args never validated argv element types (deploy
// already did): an element object with startsWith() => false became
// the file, Node's fs path coercion called its toString, and
// whatever that threw — a throwing message getter, a plain
// {message}, an evil-message object, null, a Symbol — landed in the
// catch, where bare e.message / `${f}: ${e.message}` rode the
// marker out or crashed unnamed; a null element crashed parse
// itself unnamed. readOptionalDemoJson interpolated its label raw
// (evil label toString rode out / threw raw) and read e?.code /
// e.message bare on whatever the url coercion threw. And the
// x402-merchant post-payment catch read e.cause bare: a throwing
// cause getter would crash the PAID_UNDELIVERED naming itself.
// One discipline: argv arrays of strings (deploy convention),
// errorMessageOf extraction before termSafe (order preserved, so
// honest bytes are identical), a string label, and errorCauseOf.
const MARK = "MARKER9z";
const msgGetterThrows = () => Object.defineProperty(
  new Error("x"), "message", { get() { throw new Error(MARK); } });
const refusal = async (fn) => {
  try { await fn(); } catch (e) {
    assert.ok(e instanceof Error, "rethrew non-Error");
    assert.ok(!e.message.includes(MARK), `marker echoed: ${e.message}`);
    return e.message;
  }
  assert.fail("did not throw");
};

test("internal-echo: lint/diff argv elements must be strings", async () => {
  let calls = 0;
  const evil = { startsWith: () => { calls++; return false; },
    toString: () => { calls++; return MARK; } };
  for (const bad of [evil, null, 42, Symbol(MARK)]) {
    assert.equal(await refusal(() => parseLintArgs([bad])),
      "parseLintArgs argument argv must be an array of strings; " +
      "value not echoed");
    assert.equal(await refusal(() => parseDiffArgs([bad, "b.json"])),
      "parseDiffArgs argument argv must be an array of strings; " +
      "value not echoed");
    assert.equal(await refusal(() => lintMain([bad])),
      "parseLintArgs argument argv must be an array of strings; " +
      "value not echoed");
    assert.equal(await refusal(() => diffMain([bad, "b.json"])),
      "parseDiffArgs argument argv must be an array of strings; " +
      "value not echoed");
  }
  assert.equal(calls, 0, "evil element methods must not be called");
  // Honest parse byte-identical.
  assert.deepEqual(parseLintArgs(["p.json", "--strict"]),
    { file: "p.json", strict: true, json: false, currentLedger: null });
  assert.deepEqual(parseDiffArgs(["a.json", "b.json", "--json"]),
    { oldFile: "a.json", newFile: "b.json", json: true, strict: false });
});

test("internal-echo: lint/diff honest read errors byte-identical", async () => {
  assert.equal(await refusal(() => lintMain(["/nonexistent/x.json"])),
    "ENOENT: no such file or directory, open '/nonexistent/x.json'");
  assert.equal(
    await refusal(() => diffMain(["/nonexistent/x.json", "b.json"])),
    "/nonexistent/x.json: ENOENT: no such file or directory, " +
    "open '/nonexistent/x.json'");
  // termSafe still runs before sanitize: controls/bidi in the path
  // render as visible escapes, never raw (order preserved).
  const dirty = "/tmp/\x1b[31m\u202ex.json";
  for (const msg of [await refusal(() => lintMain([dirty])),
      await refusal(() => diffMain([dirty, "b.json"]))]) {
    assert.ok(!msg.includes("\x1b") && !msg.includes("\u202e"), msg);
    assert.ok(msg.includes("\\x1b") && msg.includes("\\x202e"), msg);
  }
});

test("internal-echo: readOptionalDemoJson label/url evil refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  const dirUrl = pathToFileURL(dir);
  let calls = 0;
  const evilLabel = { toString: () => { calls++; return MARK; } };
  assert.equal(
    await refusal(() => readOptionalDemoJson(dirUrl, evilLabel)),
    "readOptionalDemoJson label must be a string; value not echoed");
  assert.equal(calls, 0, "evil label toString must not be called");
  // Whatever the url path coercion throws lands in the catch: only
  // a string-message Error renders, code/message getters included.
  const thrower = (v) => ({ toString: () => { throw v; } });
  for (const v of [msgGetterThrows(), { message: MARK },
      Object.assign(new Error("x"), { message: { toString: () => MARK } }),
      Object.defineProperty({}, "code",
        { get() { throw new Error(MARK); } }),
      null, Symbol(MARK)]) {
    assert.equal(
      await refusal(() => readOptionalDemoJson(thrower(v), "demo/x.json")),
      "demo/x.json could not be read (unknown error)");
  }
  // Honest paths byte-identical: EISDIR named, ENOENT is null.
  assert.equal(
    await refusal(() => readOptionalDemoJson(dirUrl, "demo/x.json")),
    "demo/x.json could not be read " +
    "(EISDIR: illegal operation on a directory, read)");
  assert.equal(readOptionalDemoJson(
    pathToFileURL(join(dir, "absent.json")), "demo/x.json"), null);
});

test("internal-echo: errorCauseOf reads cause once, safely", () => {
  const cause = new Error("ECONNREFUSED 127.0.0.1");
  const undici = Object.assign(new Error("fetch failed"), { cause });
  assert.equal(errorCauseOf(undici), cause);
  assert.equal(sanitizeErrorText(errorCauseOf(undici) ?? undici),
    "ECONNREFUSED 127.0.0.1");
  const bare = new Error("fetch failed");
  assert.equal(errorCauseOf(bare), undefined);
  assert.equal(sanitizeErrorText(errorCauseOf(bare) ?? bare),
    "fetch failed");
  const nullCause = Object.assign(new Error("fetch failed"),
    { cause: null });
  assert.equal(errorCauseOf(nullCause), null);
  assert.equal(sanitizeErrorText(errorCauseOf(nullCause) ?? nullCause),
    "fetch failed");
  // A throwing cause getter names the outer error, never crashes
  // the post-payment PAID_UNDELIVERED naming.
  const evil = Object.defineProperty(new Error("fetch failed"), "cause",
    { get() { throw new Error(MARK); } });
  assert.equal(errorCauseOf(evil), undefined);
  assert.equal(sanitizeErrorText(errorCauseOf(evil) ?? evil),
    "fetch failed");
  // Evil cause value still renders unknown through sanitize.
  const evilCause = Object.assign(new Error("fetch failed"),
    { cause: { toString: () => MARK } });
  assert.equal(sanitizeErrorText(errorCauseOf(evilCause) ?? evilCause),
    "unknown error");
  assert.equal(errorCauseOf(null), undefined);
  assert.equal(errorCauseOf({ cause }), undefined);
  assert.equal(errorCauseOf("fetch failed"), undefined);
});

test("internal-echo: honest-only chains pinned byte-identical", async () => {
  // report.js amount ${e.message}: fromStroops on a pre-validated
  // primitive throws only its own named Error.
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const to = StellarSdk.Keypair.random().publicKey();
  assert.equal(await refusal(() => buildAuditReport({ vaults: [{
    contractId, name: "v", denials: [],
    events: [{ kind: "spend", to, amount: "9".repeat(200), ledger: 1,
      txHash: "a".repeat(64), at: null }],
  }] })),
  "audit report input malformed: vault v spend at ledger 1 amount " +
  `stroops ${"9".repeat(32)}…(200 chars) is out of range; refusing ` +
  "to export false totals — re-index or fix the record");
  // notify.js ${e.message}: assertVaultIds over JSON string keys
  // throws only its own named Error; the junk key is never echoed.
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  const statePath = join(dir, "state.json");
  writeFileSync(statePath,
    JSON.stringify({ version: 1, vaults: { [MARK]: {} } }));
  assert.equal(await refusal(() => loadState(statePath)),
    `notify state file ${statePath} vault key must be a valid C… ` +
    "contract id (checksum StrKey); value not echoed in case a " +
    "secret seed was pasted; fix or delete the state file explicitly");
  // deploy-vault readFileSync: argv already string-validated, the
  // fs Error is Node's own.
  assert.equal(await refusal(() => deployMain(["/nonexistent/x.json"])),
    "ENOENT: no such file or directory, open '/nonexistent/x.json'");
});

// Residuals from the round above (2026-12-26 probe): report's
// amount type gate echoed String(value) — an evil amount object's
// toString was called and its marker rode the refusal, a Symbol
// description rode it, and a seed-shaped / credentialed-URL string
// amount echoed through show() truncation with no redaction (a
// 32-char seed prefix whole). And the dashboard/report/notify/
// ttl-keeper argv parsers never validated element types (lint/diff
// joined last round): null/number/Symbol elements crashed unnamed
// on startsWith, an evil element's startsWith/toString/trim were
// called and its marker echoed via echoArg(String(v)), a throwing
// toString rethrew raw, and a startsWith()=>false object in value
// position was accepted as the registry/out/state path itself.
// Same discipline: argv arrays of strings named-refused, and the
// amount gate echoes only primitives (String() runs no user code)
// through echoArg redaction before show() truncation.
test("internal-echo: report amount gate never calls/echoes evil value", async () => {
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const to = StellarSdk.Keypair.random().publicKey();
  const rep = (amount) => () => buildAuditReport({ vaults: [{
    contractId, name: "v", denials: [],
    events: [{ kind: "spend", to, amount, ledger: 1,
      txHash: "a".repeat(64), at: null }],
  }] });
  const tail = " is not an integer stroops value; refusing to export " +
    "false totals — re-index or fix the record";
  const head = "audit report input malformed: vault v spend at ledger 1 amount ";
  let calls = 0;
  const evil = { toString: () => { calls++; return MARK; } };
  for (const bad of [evil, Symbol(MARK), {}, [1, 2], () => MARK]) {
    assert.equal(await refusal(rep(bad)), `${head}(value not echoed)${tail}`);
  }
  assert.equal(calls, 0, "evil amount toString must not be called");
  // Seed-shaped / credentialed string amounts redact before the
  // show() truncation (truncating first would leave a 32-char
  // prefix the bounded redaction shape no longer matches).
  const seed = "S" + "A".repeat(55);
  for (const bad of [seed, seed.slice(0, 32)]) {
    assert.equal(await refusal(rep(bad)), `${head}"[strkey]"${tail}`);
  }
  // echoArg's URL shape eats the closing JSON quote too; the
  // credential itself never rides.
  assert.equal(await refusal(rep("https://user:pass@host/x")),
    `${head}"[url]${tail}`);
  // Honest primitive echoes byte-identical.
  for (const [value, shown] of [["12x", '"12x"'], [1.5, '"1.5"'],
      [true, '"true"'], [NaN, '"NaN"'],
      ["12\x1b[31m", '"12\\u001b[31m"'],
      ["x".repeat(100), `"${"x".repeat(31)}…(102 chars)`]]) {
    assert.equal(await refusal(rep(value)), `${head}${shown}${tail}`);
  }
});

test("internal-echo: dashboard/report/notify/ttl argv must be strings", async () => {
  let calls = 0;
  const evil = { startsWith: () => { calls++; return false; },
    toString: () => { calls++; return MARK; },
    trim: () => { calls++; return MARK; } };
  const parsers = [
    ["parseDashboardArgs", (a) => parseDashboardArgs(a, {}), "--registry"],
    ["parseReportArgs", (a) => parseReportArgs(a), "--out"],
    ["parseArgs", (a) => parseNotifyArgs(a, {}), "--state"],
    ["parseArgs", (a) => parseTtlArgs(a, {}), "--vault"],
  ];
  for (const [name, parse, flag] of parsers) {
    const named = `${name} argument argv must be an array of strings; ` +
      "value not echoed";
    for (const bad of [evil, null, 42, true, Symbol(MARK)]) {
      assert.equal(await refusal(() => parse([bad])), named);
      assert.equal(await refusal(() => parse([flag, bad])), named);
    }
    for (const bad of [null, "--help", 42]) {
      assert.equal(await refusal(() => parse(bad)), named);
    }
  }
  assert.equal(calls, 0, "evil element methods must not be called");
  // Honest parse byte-identical.
  assert.deepEqual(parseDashboardArgs([], {}),
    { registryPath: null, help: false });
  assert.deepEqual(parseDashboardArgs(["--registry", "x.json"], {}),
    { registryPath: "x.json", help: false });
  assert.deepEqual(parseDashboardArgs(["--help"], {}),
    { registryPath: null, help: true });
  assert.deepEqual(parseReportArgs(["--format", "csv", "--out", "r.csv"]),
    { format: "csv", out: "r.csv", registry: null });
  const notify = parseNotifyArgs(["--once"], {});
  assert.equal(notify.once, true);
  assert.equal(notify.intervalSec, 15);
  assert.deepEqual(notify.vaults, []);
  assert.deepEqual(parseTtlArgs(["--check"], {}),
    { vaults: [], check: true, help: false,
      thresholdLedgers: 120960, extendToLedgers: 518400 });
});

// Residuals from the round above (2026-12-26 probe): report's
// remaining show(JSON.stringify(...)) refusal echoes — ledgerOf,
// u32Of, idOf, txHashOf, atOf, addressOf, approval action, event
// kind, denial via/reasonSource — called an evil value's toJSON
// and echoed its marker, echoed a seed-shaped string's 32-char
// prefix (a 32-char seed whole) and a credentialed URL whole
// through show() truncation with no redaction, and degraded
// Symbol/function/BigInt/circular values to the outer unreadable
// guard (JSON.stringify undefined/throw). Spend via / owner
// action already redacted seed/URL strings via echoArg(String())
// but still called an evil toString and echoed its marker, a
// Symbol description, and a function source. Same discipline as
// the amount gate: echo only string/number/boolean primitives
// (null renders null), redaction before show() truncation, and
// "(value not echoed)" for everything else — no user code runs.
test("internal-echo: report field gates never call/echo evil value", async () => {
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const to = StellarSdk.Keypair.random().publicKey();
  const ev = (over = {}) => ({ kind: "spend", to, amount: "1", ledger: 1,
    txHash: "a".repeat(64), at: null, ...over });
  const den = (over = {}) => ({ ledger: 1, txHash: "a".repeat(64),
    at: null, amount: null, ...over });
  const repEv = (e) => () => buildAuditReport({ vaults: [{
    contractId, name: "v", events: [e], denials: [] }] });
  const repDen = (d) => () => buildAuditReport({ vaults: [{
    contractId, name: "v", events: [], denials: [d] }] });
  const sites = [
    ["ledger", (v) => repEv(ev({ ledger: v }))],
    ["approval expiresLedger", (v) => repEv(ev({ kind: "approval",
      action: "requested", id: 1, expiresLedger: v }))],
    ["approval id", (v) => repEv(ev({ kind: "approval",
      action: "requested", id: v }))],
    ["txHash", (v) => repEv(ev({ txHash: v }))],
    ["at", (v) => repEv(ev({ at: v }))],
    ["contractId", (v) => () => buildAuditReport({ vaults: [{
      contractId: v, name: "v", events: [], denials: [] }] })],
    ["spend via", (v) => repEv(ev({ via: v }))],
    ["unknown approval action", (v) => repEv(ev({ kind: "approval",
      action: v, id: 1 }))],
    ["unknown owner action", (v) => repEv(ev({ kind: "owner",
      action: v, amount: null }))],
    ["unknown event kind", (v) => repEv(ev({ kind: v }))],
    ["denial via", (v) => repDen(den({ via: v }))],
    ["denial reasonSource", (v) => repDen(den({ reasonSource: v }))],
  ];
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; } };
  const circ = {}; circ.self = circ;
  for (const [name, make] of sites) {
    for (const bad of [evil, Symbol(MARK), 5n, {}, [1, 2], circ,
        () => MARK]) {
      const msg = await refusal(make(bad));
      assert.ok(msg.includes(name), `${name}: ${msg}`);
      assert.ok(msg.includes("(value not echoed)"), `${name}: ${msg}`);
      assert.ok(!msg.includes("unreadable record"), `${name}: ${msg}`);
    }
  }
  assert.equal(calls, 0, "evil toJSON/toString must not be called");
  // Seed-shaped / credentialed strings redact before truncation.
  const seed = "S" + "A".repeat(55);
  for (const [name, make] of sites) {
    for (const bad of [seed, seed.slice(0, 32)]) {
      const msg = await refusal(make(bad));
      assert.ok(msg.includes('"[strkey]"'), `${name}: ${msg}`);
      assert.ok(!msg.includes(seed.slice(0, 32)), `${name}: ${msg}`);
    }
    const msg = await refusal(make("https://user:pass@host/x"));
    assert.ok(msg.includes("[url]"), `${name}: ${msg}`);
    assert.ok(!msg.includes("pass"), `${name}: ${msg}`);
  }
});

test("internal-echo: report field honest echoes byte-identical", async () => {
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const to = StellarSdk.Keypair.random().publicKey();
  const ev = (over = {}) => ({ kind: "spend", to, amount: "1", ledger: 1,
    txHash: "a".repeat(64), at: null, ...over });
  const repEv = (e) => () => buildAuditReport({ vaults: [{
    contractId, name: "v", events: [e], denials: [] }] });
  const tail = "; refusing to export false totals — re-index or " +
    "fix the record";
  const head = "audit report input malformed: vault v ";
  // JSON-flavor sites: strings quoted, numbers/booleans bare,
  // null/undefined/NaN render null, control chars JSON-escaped,
  // long strings truncated by show() with the JSON length count.
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      [true, "true"], [null, "null"], [undefined, "null"],
      [NaN, "null"], ["12\x1b[31m", '"12\\u001b[31m"'],
      ["x".repeat(100), `"${"x".repeat(31)}…(102 chars)`]]) {
    assert.equal(await refusal(repEv(ev({ ledger: value }))),
      `${head}events[0] ledger ${shown} is not a non-negative ` +
      `integer${tail}`);
  }
  assert.equal(await refusal(repEv(ev({ kind: "approval",
      action: "junk", id: 1 }))),
    `${head}unknown approval action "junk" at ledger 1${tail}`);
  assert.equal(await refusal(repEv(ev({ kind: null }))),
    `${head}unknown event kind null at ledger 1${tail}`);
  assert.equal(await refusal(repEv(ev({ at: "junk" }))),
    `${head}events[0] at "junk" is not an RFC3339 timestamp${tail}`);
  assert.equal(await refusal(() => buildAuditReport({ vaults: [{
      contractId: "junk", name: "v", events: [], denials: [] }] })),
    `${head}contractId "junk" is not a checksum-valid contract ` +
    `StrKey${tail}`);
  // String-flavor sites (spend via / owner action): every
  // primitive quoted via String(), control chars termSafe-escaped
  // before quoting, missing owner action renders "".
  for (const [value, shown] of [["junk", '"junk"'], [-5, '"-5"'],
      [true, '"true"'], [NaN, '"NaN"'],
      ["12\x1b[31m", '"12\\\\x1b[31m"'],
      ["x".repeat(100), `"${"x".repeat(31)}…(102 chars)`]]) {
    assert.equal(await refusal(repEv(ev({ via: value }))),
      `${head}spend via ${shown} is not spend/transfer at ` +
      `ledger 1${tail}`);
  }
  assert.equal(await refusal(repEv(ev({ kind: "owner",
      action: null, amount: null }))),
    `${head}unknown owner action "" at ledger 1${tail}`);
  assert.equal(await refusal(repEv(ev({ kind: "owner",
      action: "junk", amount: null }))),
    `${head}unknown owner action "junk" at ledger 1${tail}`);
});

// Residual from the round above (2026-12-26 probe): recommend's
// two invalid-amount refusals (parseAmount, shared by traffic
// amounts and baselinePolicy caps, and options.maxAttackLoss)
// echoed bare JSON.stringify(value) — an evil amount's toJSON was
// called and its marker rode the refusal (a throwing toJSON
// rethrew raw), a seed-shaped string and a credentialed URL rode
// whole with no redaction or length cap, BigInt/circular values
// crashed unnamed, and Symbol/function rendered "undefined".
// Same discipline as report's field gates: echo only string/
// number/boolean primitives (null/undefined keep their JSON-era
// rendering) through echoArg redaction, "(value not echoed)" for
// everything else — no user code runs. parseAmount's must-be-
// positive refusal needs no gate and is untouched: toStroops has
// already accepted only a number/string and rejected negatives,
// so only a zero-valued primitive reaches it (pinned below).
test("internal-echo: recommend amount gates never call/echo evil value", async () => {
  const traffic = (amount) => [{ to: "GMERCHANT", amount, ledger: 1 }];
  const sites = [
    ["traffic[0].amount", (v) => () => recommendPolicy(traffic(v))],
    ["baselinePolicy.perTxCap", (v) => () => recommendPolicy(traffic(1),
      { baselinePolicy: { perTxCap: v, windowLimit: 10 } })],
    ["options.maxAttackLoss", (v) => () => recommendPolicy(traffic(1),
      { maxAttackLoss: v })],
  ];
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; } };
  const circ = {}; circ.self = circ;
  for (const [name, make] of sites) {
    for (const bad of [evil, { toJSON: () => { calls++; throw new Error(MARK); } },
        Symbol(MARK), 5n, {}, [1, 2], [evil], circ, () => MARK]) {
      assert.equal(await refusal(make(bad)),
        `${name} is not a valid amount: (value not echoed)`);
    }
    const seed = "S" + "A".repeat(55);
    for (const bad of [seed, seed.slice(0, 32)]) {
      assert.equal(await refusal(make(bad)),
        `${name} is not a valid amount: "[strkey]"`);
    }
    // echoArg's URL shape eats the closing JSON quote too; the
    // credential itself never rides.
    assert.equal(await refusal(make("https://user:pass@host/x")),
      `${name} is not a valid amount: "[url]`);
    // A giant junk string is capped by echoArg, not echoed whole.
    assert.equal(await refusal(make("x".repeat(300))),
      `${name} is not a valid amount: "${"x".repeat(199)}…(302 chars)`);
    // Bidi format chars render as visible escapes, never raw.
    const msg = await refusal(make("12\u202e34"));
    assert.equal(msg, `${name} is not a valid amount: "12\\x202e34"`);
  }
  assert.equal(calls, 0, "evil toJSON/toString must not be called");
});

test("internal-echo: recommend amount honest echoes byte-identical", async () => {
  const traffic = (amount) => [{ to: "GMERCHANT", amount, ledger: 1 }];
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      ["-5", '"-5"'], [true, "true"], [null, "null"],
      [undefined, "undefined"], [NaN, "null"], [Infinity, "null"],
      ["12\x1b[31m", '"12\\u001b[31m"'], ["0.00000001", '"0.00000001"']]) {
    assert.equal(await refusal(() => recommendPolicy(traffic(value))),
      `traffic[0].amount is not a valid amount: ${shown}`);
  }
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      [true, "true"], [NaN, "null"]]) {
    assert.equal(await refusal(() => recommendPolicy(traffic(1),
        { maxAttackLoss: value })),
      `options.maxAttackLoss is not a valid amount: ${shown}`);
  }
  // maxAttackLoss null/undefined means absent, zero is a real cap.
  for (const absent of [null, undefined, 0]) {
    assert.ok(recommendPolicy(traffic(1),
      { maxAttackLoss: absent }).policy);
  }
  // Must-be-positive gate (untouched): only zero-valued number/
  // string primitives reach it past toStroops.
  for (const [value, shown] of [[0, "0"], [-0, "0"], ["0", '"0"'],
      ["-0", '"-0"'], [" 0.00 ", '" 0.00 "'], ["+0e5", '"+0e5"']]) {
    assert.equal(await refusal(() => recommendPolicy(traffic(value))),
      `traffic[0].amount must be positive: ${shown}`);
  }
});
