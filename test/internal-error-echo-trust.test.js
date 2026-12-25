import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  parseLintArgs, main as lintMain, sanitizeErrorText, errorCauseOf,
  lintPolicy, showValue,
} from "../src/lint.js";
import { parseDiffArgs, main as diffMain, diffPolicies } from "../src/diff.js";
import {
  readOptionalDemoJson, validateFacilitatorDeployment, envInt, envBigInt,
} from "../src/demo-env.js";
import { simulate } from "../src/simulate.js";
import { checkIntent, validateIntentPolicy } from "../src/intent.js";
import { buildAuditReport, parseReportArgs } from "../src/report.js";
import { parseDashboardArgs, loadRegistry } from "../src/dashboard.js";
import { loadState, parseArgs as parseNotifyArgs } from "../src/notify.js";
import { parseArgs as parseTtlArgs, fleetVaults }
  from "../src/ttl-keeper.js";
import { summarizeFleet, indexFleet } from "../src/indexer.js";
import { main as deployMain, buildDeployPlan }
  from "../src/deploy-vault.js";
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

// Residual from the round above (2026-12-26 probe): the
// sanitize(termSafe(JSON.stringify(v))) echoes — simulate's
// paused/revoked boolean refusal, intent's amount / resourceUrl /
// declared-host echoes, lint's showValue (lint findings + diff),
// and demo-env's deployment "got" — sanitize only AFTER
// JSON.stringify, so an evil value's toJSON ran first and its
// marker rode the refusal (a throwing toJSON rethrew raw; showValue
// then fell back to String(v), running toString too), BigInt and
// circular values crashed unnamed, Symbol/function rendered
// "unknown error" (showValue echoed the Symbol description /
// function source), and plain objects/arrays echoed their JSON.
// intent's amountStroops branch String()-coerced instead (evil
// toString, Symbol description, function source all rode). And
// demo-env's env numeric echoes coerced raw through the digit
// regex before JSON.stringify: evil toString ran (a digit-returning
// one was even accepted as the value), Symbol crashed unnamed.
// One discipline: showValue itself becomes the primitive gate
// (string/number/boolean/null/undefined keep the exact old
// sanitize(termSafe(JSON.stringify)) rendering, NaN/null/undefined
// still "unknown error") and every site above routes through it;
// amountStroops keeps its quoted String() rendering for
// bigint/string/number/boolean/null/undefined only; env numerics
// accept only string/number/bigint raw (the shapes that worked)
// before any coercion. intent's merchant-key echo needs no gate:
// Object.entries keys are always strings (pinned below).
test("internal-echo: sanitize(JSON) echoes never call/echo evil value", async () => {
  const BASE = { perTxCap: "1", windowLimit: "2", windowLedgers: 10,
    allowlist: [] };
  const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const POL = { merchants: { [MERCHANT]: { category: "data",
    hosts: ["api.example.com"] } } };
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; } };
  const circ = {}; circ.self = circ;
  const bads = [evil, { toJSON: () => { calls++; throw new Error(MARK); },
      toString: () => { calls++; return MARK; } },
    Symbol(MARK), 5n, {}, [1, 2], [evil], circ, () => MARK];
  const denyMsg = (payment) => {
    const r = checkIntent(POL, payment);
    assert.equal(r.ok, false);
    assert.ok(!r.denied.message.includes(MARK), r.denied.message);
    return r.denied.message;
  };
  for (const bad of bads) {
    assert.equal(await refusal(() => simulate({ ...BASE, paused: bad }, [])),
      "policy.paused must be a boolean, got (value not echoed)");
    assert.equal(await refusal(() => simulate({ ...BASE, revoked: bad }, [])),
      "policy.revoked must be a boolean, got (value not echoed)");
    assert.equal(denyMsg({ to: MERCHANT, amount: bad }),
      "amount (value not echoed) is not a positive stroop-exact amount");
    // amountStroops 5n is a valid positive amount, not a refusal.
    if (bad !== 5n)
      assert.equal(denyMsg({ to: MERCHANT, amountStroops: bad }),
        "amount (value not echoed) is not a positive stroop-exact amount");
    assert.equal(denyMsg({ to: MERCHANT, amount: "0.1",
        intent: { category: "data", resourceUrl: bad } }),
      "resource (value not echoed) is not on a host the owner " +
      "declared for \"data\" (api.example.com)");
    assert.equal(await refusal(() => validateIntentPolicy(
        { merchants: { [MERCHANT]: { category: "data", hosts: [bad] } } })),
      `intentPolicy.merchants.${MERCHANT}.hosts entry ` +
      "(value not echoed) is not a bare hostname (no scheme, path, " +
      "or credentials; an explicit :port is allowed and binds exactly)");
    assert.equal(showValue(bad), "(value not echoed)");
    assert.ok(lintPolicy({ ...BASE, windowLedgers: bad }).findings
      .some((f) => f.message ===
        "windowLedgers (value not echoed) is not a positive u32; " +
        "the constructor rejects window_ledgers == 0"));
    assert.ok(diffPolicies({ ...BASE, paused: bad }, BASE).errors
      .includes("old.paused must be a boolean, got (value not echoed)"));
    assert.equal(await refusal(() => validateFacilitatorDeployment({
        network: bad,
        contractId: "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM",
        token: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
        merchant: MERCHANT, agent: MERCHANT })),
      "demo/native-x402-deployment.json is not a usable facilitator " +
      "deployment: network must be \"testnet\" (this demo settles " +
      "testnet only), got (value not echoed); fix or regenerate it " +
      "before running the demo (nothing was signed or settled)");
    // Env raw 5n is a valid value for both parsers, not a refusal.
    if (bad !== 5n) {
      assert.equal(await refusal(() =>
          envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: bad } })),
        "TIMEOUT_MS must be a decimal integer between 1 and " +
        "2147483647, got (value not echoed); unset it to use the default");
      assert.equal(await refusal(() =>
          envBigInt("AMOUNT_STROOPS", 5n, { env: { AMOUNT_STROOPS: bad } })),
        "AMOUNT_STROOPS must be a decimal integer between 1 and " +
        `${2n ** 127n - 1n}, got (value not echoed); unset it to use ` +
        "the default");
    }
  }
  // Env raw shapes that are not string/number/bigint refuse named
  // too (boolean/null used to echo, Symbol crashed unnamed).
  for (const bad of [true, null]) {
    assert.equal(await refusal(() =>
        envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: bad } })),
      "TIMEOUT_MS must be a decimal integer between 1 and " +
      "2147483647, got (value not echoed); unset it to use the default");
  }
  assert.equal(calls, 0, "evil toJSON/toString must not be called");
});

test("internal-echo: sanitize(JSON) honest echoes byte-identical", async () => {
  const BASE = { perTxCap: "1", windowLimit: "2", windowLedgers: 10,
    allowlist: [] };
  const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const POL = { merchants: { [MERCHANT]: { category: "data",
    hosts: ["api.example.com"] } } };
  const seed = "S" + "A".repeat(55);
  const long = `"${"x".repeat(199)}`; // sanitize 200-char slice
  // simulate boolean refusal: string/number primitives, seed/URL
  // redaction, bidi escape, NaN/Infinity as "unknown error".
  for (const [value, shown] of [["junk", '"junk"'], ["false", '"false"'],
      [-5, "-5"], [0, "0"], ["", '""'], [seed, '"[strkey]"'],
      [seed.slice(0, 32), '"[strkey]"'],
      ["https://user:pass@host/x", '"[url]'],
      ["ab\u202ecd", '"ab\\x202ecd"'], ["x".repeat(300), long],
      [NaN, "unknown error"], [Infinity, "unknown error"]]) {
    assert.equal(await refusal(() => simulate({ ...BASE, paused: value }, [])),
      `policy.paused must be a boolean, got ${shown}`);
  }
  // intent amount (JSON flavor) and amountStroops (quoted String()
  // flavor, incl. absent/null spellings) keep their renderings.
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"], [0, "0"],
      [true, "true"], [seed, '"[strkey]"'], ["x".repeat(300), long],
      [NaN, "unknown error"]]) {
    assert.equal(checkIntent(POL, { to: MERCHANT, amount: value })
      .denied.message,
      `amount ${shown} is not a positive stroop-exact amount`);
  }
  for (const [value, shown] of [[-5n, '"-5"'], [0n, '"0"'],
      ["junk", '"junk"'], [-5, '"-5"'], [true, '"true"'],
      [NaN, '"NaN"'], [Infinity, '"Infinity"'], [null, '"null"'],
      [undefined, '"undefined"'], [seed, '"[strkey]"']]) {
    assert.equal(checkIntent(POL, { to: MERCHANT, amountStroops: value })
      .denied.message,
      `amount ${shown} is not a positive stroop-exact amount`);
  }
  assert.equal(checkIntent(POL, { to: MERCHANT }).denied.message,
    'amount "undefined" is not a positive stroop-exact amount');
  assert.equal(checkIntent(POL, { to: MERCHANT, amount: null,
      amountStroops: null }).denied.message,
    'amount "null" is not a positive stroop-exact amount');
  // intent resourceUrl / declared host: null/undefined/NaN stay
  // "unknown error", primitives keep JSON rendering.
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      [true, "true"], [null, "unknown error"],
      [undefined, "unknown error"], [NaN, "unknown error"],
      [seed, '"[strkey]"']]) {
    assert.equal(checkIntent(POL, { to: MERCHANT, amount: "0.1",
        intent: { category: "data", resourceUrl: value } })
      .denied.message,
      `resource ${shown} is not on a host the owner declared for ` +
      '"data" (api.example.com)');
    assert.equal(await refusal(() => validateIntentPolicy(
        { merchants: { [MERCHANT]: { category: "data", hosts: [value] } } })),
      `intentPolicy.merchants.${MERCHANT}.hosts entry ${shown} is ` +
      "not a bare hostname (no scheme, path, or credentials; an " +
      "explicit :port is allowed and binds exactly)");
  }
  // Merchant key echo (untouched): keys are always strings, seed
  // shape redacted, honest padding shown.
  assert.equal(await refusal(() => validateIntentPolicy(
      { merchants: { "  ": { category: "data" } } })),
    'intentPolicy.merchants key "  " is empty or whitespace-padded ' +
    "and can never match a payment merchant — refusing a dead guard");
  assert.equal(await refusal(() => validateIntentPolicy(
      { merchants: { [` ${seed}`]: { category: "data" } } })),
    'intentPolicy.merchants key " [strkey]" is empty or ' +
    "whitespace-padded and can never match a payment merchant — " +
    "refusing a dead guard");
  // showValue primitives + demo-env got + env numerics.
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      [true, "true"], [null, "unknown error"],
      [undefined, "unknown error"], [NaN, "unknown error"],
      [seed, '"[strkey]"'], ["https://user:pass@host/x", '"[url]'],
      ["ab\u202ecd", '"ab\\x202ecd"'], ["x".repeat(300), long]]) {
    assert.equal(showValue(value), shown);
  }
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      [NaN, "unknown error"], [seed, '"[strkey]"']]) {
    assert.equal(await refusal(() => validateFacilitatorDeployment({
        network: value,
        contractId: "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM",
        token: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
        merchant: MERCHANT, agent: MERCHANT })),
      "demo/native-x402-deployment.json is not a usable facilitator " +
      "deployment: network must be \"testnet\" (this demo settles " +
      `testnet only), got ${shown}; fix or regenerate it before ` +
      "running the demo (nothing was signed or settled)");
  }
  for (const [value, shown] of [["junk", '"junk"'], [-5, "-5"],
      ["", '""'], [seed, '"[strkey]"'],
      ["https://user:pass@host/x", '"[url]'],
      ["ab\u202ecd", '"ab\\x202ecd"'], ["x".repeat(300), long],
      [NaN, "unknown error"], [-5n, '"-5"']]) {
    assert.equal(await refusal(() =>
        envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: value } })),
      "TIMEOUT_MS must be a decimal integer between 1 and " +
      `2147483647, got ${shown}; unset it to use the default`);
  }
  // Env number/bigint raw values that worked still work; an
  // out-of-bounds bigint names itself quoted instead of crashing.
  assert.equal(envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: 123 } }), 123);
  assert.equal(envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: 123n } }), 123);
  assert.equal(envBigInt("AMOUNT_STROOPS", 5n,
    { env: { AMOUNT_STROOPS: 123 } }), 123n);
  assert.equal(envBigInt("AMOUNT_STROOPS", 5n,
    { env: { AMOUNT_STROOPS: 123n } }), 123n);
  assert.equal(await refusal(() => envInt("TIMEOUT_MS", 5,
      { env: { TIMEOUT_MS: 9999999999n } })),
    "TIMEOUT_MS must be a decimal integer between 1 and " +
    '2147483647, got "9999999999"; unset it to use the default');
});

// Residuals from the round above (2026-12-26 probe): dashboard
// loadRegistry's got-value echoes (contractId/agent, merchant/
// owner, network) ran echoArg(JSON.stringify(entry[field])) on
// whatever the registry JSON held. Evil toJSON/BigInt/Symbol are
// unreachable — entries come only from JSON.parse of the file, no
// JS-API entry injection exists — but a plain object/array value
// echoed its JSON whole, and a deeply nested one (~5000 levels,
// which JSON.parse accepts) crashed JSON.stringify with an unnamed
// RangeError instead of the named startup refusal. Same primitive
// gate as showValue, but keeping echoArg's seed-only redaction so a
// checksum-typo C…/G… got value stays readable for debugging
// (showValue's sanitize would redact the C… shape too): only
// string/number/boolean echo, object/array name "(value not
// echoed)", honest primitives byte-identical. The duplicate-name
// echo needs no gate and is untouched: name is validated a
// non-empty string before entry.name?.trim() runs (an evil trim is
// unreachable — JSON strings are primitives and non-strings refuse
// named first), so the echoed name is always a plain string
// (pinned below). deploy-vault's source/network/fund echoes need
// no gate either: source/network are typeof-string gated (seed
// shape refused) before the echo, fund reaches its echo only past
// parseStroops, which accepts number/string only — evil values
// refuse named with zero user code called (pinned below).
test("internal-echo: dashboard registry got-value never echoes object/array", async () => {
  const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
  const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  let n = 0;
  const reg = (entries) => {
    const p = join(dir, `reg${n++}.json`);
    writeFileSync(p, typeof entries === "string"
      ? entries : JSON.stringify(entries));
    return [p, () => loadRegistry(p)];
  };
  const base = { contractId: VAULT, agent: AGENT };
  const seed = "S" + "A".repeat(55);
  const sites = [
    ["contractId", "contractId must be a valid C… StrKey"],
    ["agent", "agent must be a valid G… StrKey"],
    ["merchant", "merchant must be a valid G… StrKey"],
    ["owner", "owner must be a valid G… StrKey"],
    ["network", 'network must be "testnet" (this console reads ' +
      "testnet only),"],
  ];
  for (const [field, what] of sites) {
    for (const bad of [{ x: MARK }, [MARK], { x: seed },
        ["https://user:pass@host/x"], { x: "y".repeat(300) }]) {
      const [p, load] = reg([{ ...base, [field]: bad }]);
      const sep = field === "network" ? " got " : " (got ";
      const tail = field === "network" ? "" : ")";
      assert.equal(await refusal(load),
        `registry entry 1 in ${p}: ${what}${sep}(value not echoed)${tail}`);
    }
    // Deeply nested JSON parses but crashed JSON.stringify unnamed.
    const deep = "[".repeat(5000) + "1" + "]".repeat(5000);
    const [p, load] = reg(`[{"contractId":"${VAULT}",` +
      `"agent":"${AGENT}","${field}":${deep}}]`);
    const sep = field === "network" ? " got " : " (got ";
    const tail = field === "network" ? "" : ")";
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: ${what}${sep}(value not echoed)${tail}`);
  }
  // Non-string name (incl. an object that would carry an evil trim
  // in JS) refuses named before any trim, value never echoed.
  for (const bad of [{ trim: MARK }, [MARK], -5, true, 0, false, ""]) {
    const [p, load] = reg([{ ...base, name: bad }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: name must be a non-empty string`);
  }
});

test("internal-echo: dashboard registry honest echoes byte-identical", async () => {
  const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
  const VAULT2 = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
  const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  let n = 0;
  const reg = (entries) => {
    const p = join(dir, `reg${n++}.json`);
    writeFileSync(p, JSON.stringify(entries));
    return [p, () => loadRegistry(p)];
  };
  const base = { contractId: VAULT, agent: AGENT };
  const seed = "S" + "A".repeat(55);
  const long = `"${"x".repeat(199)}…(302 chars)`;
  // contractId full primitive table: seed/URL redaction, bidi
  // escape, echoArg 200-char cap, falsy reads "(missing)".
  for (const [value, shown] of [["junk", '"junk"'], [seed, '"[strkey]"'],
      [seed.slice(0, 32), '"[strkey]"'],
      ["https://user:pass@host/x", '"[url]'],
      ["ab\u202ecd", '"ab\\x202ecd"'], ["x".repeat(300), long],
      [-5, "-5"], [true, "true"]]) {
    const [p, load] = reg([{ ...base, contractId: value }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: contractId must be a valid C… ` +
      `StrKey (got ${shown})`);
  }
  for (const value of [null, 0, false, ""]) {
    const [p, load] = reg([{ ...base, contractId: value }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: contractId must be a valid C… ` +
      "StrKey (missing)");
  }
  // A checksum-typo C… stays readable (echoArg seed-only redaction).
  const typo = VAULT.slice(0, -1) + (VAULT.endsWith("A") ? "B" : "A");
  {
    const [p, load] = reg([{ ...base, contractId: typo }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: contractId must be a valid C… ` +
      `StrKey (got "${typo}")`);
  }
  for (const [field, what] of [["agent", "agent must be a valid G… StrKey"],
      ["merchant", "merchant must be a valid G… StrKey"],
      ["owner", "owner must be a valid G… StrKey"]]) {
    for (const [value, shown] of [["junk", '"junk"'], [seed, '"[strkey]"'],
        [-5, "-5"], [true, "true"]]) {
      const [p, load] = reg([{ ...base, [field]: value }]);
      assert.equal(await refusal(load),
        `registry entry 1 in ${p}: ${what} (got ${shown})`);
    }
  }
  // merchant/owner falsy-but-present echoes (only null is absent).
  for (const [value, shown] of [[0, "0"], [false, "false"], ["", '""']]) {
    const [p, load] = reg([{ ...base, merchant: value }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: merchant must be a valid G… ` +
      `StrKey (got ${shown})`);
  }
  for (const [value, shown] of [["junk", '"junk"'], [seed, '"[strkey]"'],
      ["https://user:pass@host/x", '"[url]'], [-5, "-5"],
      [true, "true"], [0, "0"], [false, "false"], ["", '""'],
      ["x".repeat(300), long]]) {
    const [p, load] = reg([{ ...base, network: value }]);
    assert.equal(await refusal(load),
      `registry entry 1 in ${p}: network must be "testnet" (this ` +
      `console reads testnet only), got ${shown}`);
  }
  // Duplicate name (untouched echo): trimmed string, seed/URL
  // redacted, bidi escaped, long capped.
  for (const [value, shown] of [["dup", '"dup"'], ["  dup  ", '"dup"'],
      [seed, '"[strkey]"'], ["https://user:pass@host/x", '"[url]'],
      ["a\u202eb", '"a\\x202eb"'], ["x".repeat(300), long]]) {
    const [p, load] = reg([{ ...base, name: value },
      { contractId: VAULT2, agent: AGENT, name: value }]);
    assert.equal(await refusal(load),
      `registry ${p} has a duplicate entry name ${shown}`);
  }
});

test("internal-echo: deploy source/network/fund evil refused, honest pinned", async () => {
  const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
  const AG = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
  const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const policy = { perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
    maxTxsPerWindow: 20, approvalThreshold: "1", allowlist: [MERCHANT],
    merchantCaps: { [MERCHANT]: "1.5" }, owner: OWNER, agent: AG };
  const plan = (opts) => () => buildDeployPlan(policy,
    { token: TOKEN, source: "my-owner", ...opts });
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; },
    trim: () => { calls++; return MARK; } };
  const circ = {}; circ.self = circ;
  const bads = [evil, { toJSON: () => { calls++; throw new Error(MARK); },
      toString: () => { calls++; return MARK; } },
    Symbol(MARK), 5n, -5n, {}, [MARK], [evil], circ, () => MARK,
    true, NaN, Infinity];
  for (const bad of [...bads, -5, 0]) {
    assert.equal(await refusal(plan({ source: bad })),
      "buildDeployPlan argument source must be the owner's stellar " +
      "identity name (a string); value not echoed");
    assert.equal(await refusal(plan({ network: bad })),
      "buildDeployPlan argument network must be a stellar network " +
      "name (a string); value not echoed");
  }
  // fund -5/0 are honest numbers past parseStroops (echoed below).
  for (const bad of bads) {
    assert.equal(await refusal(plan({ fund: bad })),
      "buildDeployPlan argument fund must be a positive XLM amount " +
      "(omit --fund to deploy unfunded); value not echoed");
  }
  assert.equal(calls, 0, "evil toJSON/toString/trim must not be called");
  // Honest string echoes (source/network): seed substring and
  // credentialed URL redact, bidi escapes, whole seed refuses
  // named before the echo.
  const seed = "S" + "A".repeat(55);
  for (const [field, what] of [["source", "stellar identity"],
      ["network", "stellar network"]]) {
    for (const [value, shown] of [["bad name!", '"bad name!"'],
        ["-x", '"-x"'], [`x ${seed}`, '"x [strkey]"'],
        ["https://user:pass@host/x", '"[url]'],
        ["ab\u202ecd", '"ab\\x202ecd"']]) {
      assert.equal(await refusal(plan({ [field]: value })),
        `${field} ${shown} is not a ${what} name`);
    }
  }
  assert.equal(await refusal(plan({ source: seed })),
    "source looks like a secret seed (S...): pass the owner's " +
    "stellar identity name instead, never a secret on the command line");
  assert.equal(await refusal(plan({ network: seed })),
    "buildDeployPlan argument network must be a stellar network " +
    "name, not a secret seed (S...): value not echoed");
  // Honest fund echoes: only number/string past parseStroops,
  // non-positive named with the JSON rendering, long zero-string
  // capped by echoArg+sanitize.
  for (const [value, shown] of [[0, "0"], [-0, "0"], [-5, "-5"],
      ["0", '"0"'], ["-5", '"-5"'], [" 0.00 ", '" 0.00 "'],
      ["0." + "0".repeat(300), `"0.${"0".repeat(197)}`]]) {
    assert.equal(await refusal(plan({ fund: value })),
      `fund ${shown} must be positive (omit --fund to deploy unfunded)`);
  }
  // fund null/absent and positive values still plan.
  assert.ok(plan({ fund: null })().commands.length);
  assert.ok(plan({ fund: "20" })().commands.length);
});

// Residual echoArg(JSON.stringify(...)) sites (2026-12-26 probe):
// ttl-keeper fleetVaults ran it on entry.contractId from the
// registry JSON — evil toJSON/BigInt/Symbol unreachable (JSON.parse
// only, no JS-API entry injection), but a plain object/array
// echoed its JSON whole (marker included; seed/URL shapes inside
// were redacted by echoArg) and a deeply nested one (~5000 levels,
// which JSON.parse accepts) crashed JSON.stringify with an unnamed
// RangeError instead of the named startup refusal — the dashboard
// registry got-value shape exactly. Same primitive gate, keeping
// echoArg's seed-only redaction so a checksum-typo C… stays
// readable: only string/number/boolean echo, object/array name
// "(value not echoed)", honest primitives byte-identical.
// The other four sites need no gate (pinned below, untouched):
// ttl-keeper/notify --vault raw is an argv string (element types
// validated) and reaches the echo only when parseVaultList finds
// no ids, i.e. raw is commas/whitespace only — a seed/URL/ANSI
// value is a non-empty segment and refuses not-echoed in
// assertVaultIds instead. indexer summarizeFleet's key and
// indexFleet's entry.name are echoArg output over a name already
// validated a non-empty string before trim runs, so an evil
// trim/toJSON/Symbol/BigInt/circular name refuses named first with
// zero user code called; the echoed duplicate name is always a
// plain redacted/capped string.
test("internal-echo: ttl fleet contractId never echoes object/array", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  let n = 0;
  const fleet = (entries) => {
    const p = join(dir, `fleet${n++}.json`);
    writeFileSync(p, typeof entries === "string"
      ? entries : JSON.stringify(entries));
    return [p, () => fleetVaults(p)];
  };
  const seed = "S" + "A".repeat(55);
  for (const bad of [{ x: MARK }, [MARK], { x: seed },
      ["https://user:pass@host/x"], { x: "y".repeat(300) }]) {
    const [p, load] = fleet([{ contractId: bad }]);
    assert.equal(await refusal(load),
      `fleet registry entry 1 in ${p}: contractId must be a valid ` +
      "C… StrKey (got (value not echoed))");
  }
  // Deeply nested JSON parses but crashed JSON.stringify unnamed.
  const deep = "[".repeat(5000) + "1" + "]".repeat(5000);
  const [p, load] = fleet(`[{"contractId":${deep}}]`);
  assert.equal(await refusal(load),
    `fleet registry entry 1 in ${p}: contractId must be a valid ` +
    "C… StrKey (got (value not echoed))");
});

test("internal-echo: ttl fleet honest echoes byte-identical", async () => {
  const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
  const dir = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  let n = 0;
  const fleet = (entries) => {
    const p = join(dir, `fleet${n++}.json`);
    writeFileSync(p, JSON.stringify(entries));
    return [p, () => fleetVaults(p)];
  };
  const seed = "S" + "A".repeat(55);
  const long = `"${"x".repeat(199)}…(302 chars)`;
  for (const [value, shown] of [["junk", '"junk"'], [seed, '"[strkey]"'],
      [seed.slice(0, 32), '"[strkey]"'],
      ["https://user:pass@host/x", '"[url]'],
      ["ab\u202ecd", '"ab\\x202ecd"'], ["x".repeat(300), long],
      [-5, "-5"], [true, "true"]]) {
    const [p, load] = fleet([{ contractId: value }]);
    assert.equal(await refusal(load),
      `fleet registry entry 1 in ${p}: contractId must be a valid ` +
      `C… StrKey (got ${shown})`);
  }
  for (const value of [null, 0, false, ""]) {
    const [p, load] = fleet([{ contractId: value }]);
    assert.equal(await refusal(load),
      `fleet registry entry 1 in ${p}: contractId must be a valid ` +
      "C… StrKey (missing)");
  }
  // A checksum-typo C… stays readable (echoArg seed-only redaction);
  // a non-object entry reads "(missing)"; honest fleet unchanged.
  const typo = VAULT.slice(0, -1) + (VAULT.endsWith("A") ? "B" : "A");
  {
    const [p, load] = fleet([{ contractId: typo }]);
    assert.equal(await refusal(load),
      `fleet registry entry 1 in ${p}: contractId must be a valid ` +
      `C… StrKey (got "${typo}")`);
  }
  {
    const [p, load] = fleet([42]);
    assert.equal(await refusal(load),
      `fleet registry entry 1 in ${p}: contractId must be a valid ` +
      "C… StrKey (missing)");
  }
  assert.deepEqual(fleet([{ contractId: VAULT }])[1](), [VAULT]);
});

test("internal-echo: --vault raw echo is commas/whitespace only", async () => {
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; },
    startsWith: () => { calls++; return false; } };
  const seed = "S" + "A".repeat(55);
  const huge = `",${",".repeat(198)}…(5002 chars)`;
  for (const parse of [parseTtlArgs, parseNotifyArgs]) {
    for (const bad of [evil, Symbol(MARK), 5n, null, 42]) {
      assert.equal(await refusal(() => parse(["--vault", bad], {})),
        "parseArgs argument argv must be an array of strings; " +
        "value not echoed");
    }
    // A seed/URL/ANSI value is a non-empty segment: it never
    // reaches the raw echo, assertVaultIds refuses not-echoed.
    for (const bad of [seed, "https://user:pass@host/x",
        "\x1b[31m" + MARK]) {
      assert.equal(await refusal(() => parse(["--vault", bad], {})),
        "--vault / TOLLGATE_VAULT entry must be a valid C… " +
        "contract id (checksum StrKey); value not echoed in case " +
        "a secret seed was pasted");
    }
    for (const [raw, shown] of [[", ,", '", ,"'], ["", '""'],
        ["\t\v\f\r\n,", '"\\t\\u000b\\f\\r\\n,"'],
        ["\u00a0\u1680\u2000,\u2028\u2029\ufeff",
          '"\u00a0\u1680\u2000,\\x2028\\x2029\\xfeff"'],
        [",".repeat(5000), huge]]) {
      assert.equal(await refusal(() => parse(["--vault", raw], {})),
        "--vault needs at least one vault contract id, got " +
        shown);
    }
  }
  // ttl-keeper's --vault= form reaches the same echo, same bytes.
  assert.equal(await refusal(() => parseTtlArgs(["--vault="], {})),
    '--vault needs at least one vault contract id, got ""');
  assert.equal(calls, 0, "evil element methods must not be called");
});

test("internal-echo: indexer duplicate-name echo is a plain string", async () => {
  const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
  const VAULT2 = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
  const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  let calls = 0;
  const evil = { toJSON: () => { calls++; return MARK; },
    toString: () => { calls++; return MARK; },
    trim: () => { calls++; return MARK; } };
  const circ = {}; circ.self = circ;
  const vault = (name) => ({ name, events: [], denials: [] });
  const entry = (name, contractId = VAULT) =>
    ({ name, contractId, agent: AGENT });
  // Evil name (incl. evil trim / String object) refuses named
  // before any trim/echo, zero user code called, both entries.
  for (const bad of [evil, Symbol(MARK), 5n, circ, () => MARK,
      new String(MARK), [MARK], 42, true, "  "]) {
    assert.equal(await refusal(() => summarizeFleet([vault(bad)])),
      "summarizeFleet: vault 1: name must be a non-empty string");
    assert.equal(await refusal(() => indexFleet([entry(bad)])),
      "indexFleet: registry entry 1: name must be a non-empty string");
  }
  assert.equal(calls, 0, "evil name methods must not be called");
  // A throwing name getter refuses sanitized: a seed-shaped
  // message redacts, never rides whole.
  const seed = "S" + "A".repeat(55);
  const getterVault = Object.defineProperty(
    { events: [], denials: [] }, "name",
    { get() { throw new Error(seed); } });
  assert.equal(await refusal(() => summarizeFleet([getterVault])),
    "summarizeFleet: vault 1 could not be read ([strkey])");
  const getterEntry = Object.defineProperty(
    { contractId: VAULT, agent: AGENT }, "name",
    { get() { throw new Error(seed); } });
  assert.equal(await refusal(() => indexFleet([getterEntry])),
    "indexFleet: registry entry 1 could not be read ([strkey])");
  // Honest duplicate bytes: trimmed, seed/URL redacted before the
  // JSON quoting, bidi/ANSI escaped, long name capped by the
  // first echoArg then re-capped after quoting.
  const long = `"${"x".repeat(199)}…(214 chars)`;
  for (const [value, shown] of [["dup", '"dup"'], ["  dup  ", '"dup"'],
      [seed, '"[strkey]"'], ["https://user:pass@host/x", '"[url]"'],
      ["a\u202eb", '"a\\\\x202eb"'], ["\x1b[31mdup", '"\\\\x1b[31mdup"'],
      ["x".repeat(300), long]]) {
    assert.equal(await refusal(() =>
        summarizeFleet([vault(value), vault(value)])),
      `summarizeFleet: duplicate vault name ${shown}`);
    assert.equal(await refusal(() =>
        indexFleet([entry(value), entry(value, VAULT2)])),
      `indexFleet: registry has a duplicate entry name ${shown}`);
  }
});
