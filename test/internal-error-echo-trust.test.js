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
import { buildAuditReport } from "../src/report.js";
import { loadState } from "../src/notify.js";
import { main as deployMain } from "../src/deploy-vault.js";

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
