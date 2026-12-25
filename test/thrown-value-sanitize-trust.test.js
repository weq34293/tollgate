import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  sanitizeErrorText, sanitizeRpcErrorText, isNamedError, errorMessageOf,
} from "../src/lint.js";
import { annotateFleet } from "../src/dashboard.js";
import { buildAuditReport, reportToCsv } from "../src/report.js";
import { summarizeFleet, indexFleet } from "../src/indexer.js";
import { VaultClient } from "../src/vault.js";

// The remaining thrown-value surfaces (2026-12-25 probe, throwaway
// seed): sanitizeErrorText itself still coerced whatever was
// thrown — String(e?.message ?? e) called an arbitrary toString
// and echoed its marker, rode a Symbol description out, rendered
// a plain object's message, a number, an array — at every one of
// its ~147 call sites, while the TX_UNCONFIRMED suffix had
// already gone strict (sanitizeRpcErrorText: only a string, or an
// Error whose message is a string read once). Same probe, the
// named-error rethrow guards read e.message bare: an Error whose
// message getter throws rode the seed out of annotateFleet /
// buildAuditReport / reportToCsv / summarizeFleet / indexFleet /
// the VaultClient intentPolicy wiring, a non-string message
// crashed them unnamed (startsWith is not a function), a null
// throw crashed the indexer guards themselves, and a plain object
// (or evil-message object) with a forged named prefix was
// rethrown whole. One strict recipe now: sanitizeErrorText
// renders only a string or a string-message Error, and
// isNamedError/errorMessageOf read the message once under the
// same discipline. Honest string/Error rendering byte-identical.
const SEED = StellarSdk.Keypair.random().secret(); // throwaway
const MARK = "MARKER9z";
const msgGetterThrows = () => Object.defineProperty(
  new Error("x"), "message", { get() { throw new Error(SEED); } });
const evils = () => [
  { toString: () => MARK },
  { toString: () => { throw new Error(SEED); } },
  Symbol(MARK),
  { message: MARK },
  { message: { toString: () => MARK } },
  Object.defineProperty({}, "message",
    { get() { throw new Error(SEED); } }),
  Object.assign(new Error("x"), { message: { toString: () => MARK } }),
  Object.assign(new Error("x"), { message: 42 }),
  msgGetterThrows(),
  Object.create(null),
  42, 42n, true, [MARK], null, undefined,
];

test("thrown-value: sanitize renders only string / string-message Error", () => {
  let toStringCalls = 0;
  const counting = { toString: () => { toStringCalls++; return MARK; } };
  assert.equal(sanitizeErrorText(counting), "unknown error");
  assert.equal(toStringCalls, 0, "arbitrary toString must not be called");
  for (const v of evils()) {
    assert.equal(sanitizeErrorText(v), "unknown error");
    assert.equal(sanitizeRpcErrorText(v), "unknown error");
    assert.equal(errorMessageOf(v), null);
    assert.equal(isNamedError(v, "intent policy"), false);
    assert.equal(isNamedError(v, /^intent policy/), false);
  }
});

test("thrown-value: honest string/Error rendering byte-identical", () => {
  assert.equal(sanitizeErrorText("rpc down 503"), "rpc down 503");
  assert.equal(sanitizeErrorText(new Error("rpc down 503")), "rpc down 503");
  assert.equal(sanitizeRpcErrorText("rpc down 503"), "rpc down 503");
  assert.equal(sanitizeErrorText(""), "");
  assert.equal(sanitizeErrorText(new Error("")), "");
  assert.equal(sanitizeErrorText("null"), "unknown error");
  assert.equal(sanitizeErrorText(new Error("null")), "unknown error");
  const dirty = `boom ${SEED} https://u:p@host.example/x end`;
  const cleaned = sanitizeErrorText(dirty);
  assert.ok(!cleaned.includes(SEED) && !cleaned.includes("u:p@"));
  assert.equal(sanitizeErrorText(new Error(dirty)), cleaned);
  assert.equal(sanitizeErrorText("x".repeat(300)).length, 200);
  assert.equal(errorMessageOf(new Error("named: boom")), "named: boom");
  assert.equal(isNamedError(new Error("named: boom"), "named:"), true);
  assert.equal(isNamedError(new Error("named: boom"), /^named:/), true);
  assert.equal(isNamedError(new Error("other"), "named:"), false);
});

const thrower = (field, v) => Object.defineProperty(
  {}, field, { get() { throw v; } });
const guardEvils = () => [
  msgGetterThrows(),
  Object.assign(new Error("x"), { message: 42 }),
  Object.assign(new Error("x"),
    { message: { toString: () => "dashboard fleet malformed: " + MARK } }),
  { message: "dashboard fleet malformed: " + MARK },
  null, Symbol(MARK), { toString: () => MARK },
];
const cleanThrow = (fn, label) => {
  try { fn(); } catch (e) {
    assert.ok(e instanceof Error, `${label}: rethrew non-Error`);
    assert.ok(!e.message.includes(SEED), `${label}: seed echoed`);
    assert.ok(!e.message.includes(MARK), `${label}: marker echoed`);
    return e;
  }
  assert.fail(`${label}: did not throw`);
};

test("thrown-value: dashboard/report guards refuse evil named, honest passes", () => {
  for (const v of guardEvils()) {
    assert.match(cleanThrow(
      () => annotateFleet(thrower("vaults", v)), "annotateFleet").message,
      /^dashboard fleet malformed: unreadable fleet \(unknown error\)$/);
    assert.match(cleanThrow(
      () => buildAuditReport(thrower("vaults", v)), "buildAuditReport").message,
      /unreadable record \(unknown error\)/);
    assert.match(cleanThrow(
      () => reportToCsv(thrower("rows", v)), "reportToCsv").message,
      /^audit report CSV: unreadable report \(unknown error\)/);
  }
  // Honest named refusals keep their exact bytes.
  assert.throws(() => annotateFleet(null),
    (e) => e.message ===
      "dashboard fleet malformed: fleet data is not an object");
  assert.throws(() => reportToCsv({}),
    (e) => e.message === "audit report CSV: report.rows is not an array; " +
      "refusing to export a malformed report");
});

test("thrown-value: indexer guards refuse evil named, honest passes", async () => {
  for (const v of guardEvils()) {
    assert.match(cleanThrow(
      () => summarizeFleet([thrower("contractId", v)]),
      "summarizeFleet").message,
      /^summarizeFleet: vault 1 could not be read \(unknown error\)$/);
    await assert.rejects(
      indexFleet([thrower("name", v)]),
      (e) => e instanceof Error && !e.message.includes(SEED) &&
        !e.message.includes(MARK) &&
        /could not be read \(unknown error\)$/.test(e.message));
  }
  const named = new Error("summarizeFleet: vaults must be an array");
  assert.throws(() => summarizeFleet("nope"),
    (e) => e.message === named.message);
  const honest = new Error("summarizeFleet forged-but-real");
  assert.throws(() => summarizeFleet([thrower("contractId", honest)]),
    (e) => e === honest);
});

test("thrown-value: VaultClient intentPolicy guard refuses evil named", () => {
  const agent = StellarSdk.Keypair.random();
  const merch = StellarSdk.Keypair.random().publicKey();
  const vault = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
  const wire = (v) => new VaultClient({
    contractId: vault, agentKeypair: agent,
    intentPolicy: { merchants: { [merch]: thrower("category", v) } },
  });
  for (const v of [
    { message: "intent policy forged " + MARK },
    { message: { toString: () => "intentPolicy " + MARK } },
    msgGetterThrows(), null, Symbol(MARK),
  ]) {
    assert.equal(cleanThrow(() => wire(v), "VaultClient").message,
      "VaultClient constructor argument intentPolicy must be " +
      "readable; value not echoed");
  }
  // Honest malformed policy keeps its named bytes.
  assert.throws(() => new VaultClient({
    contractId: vault, agentKeypair: agent,
    intentPolicy: { merchants: { [merch]: { category: "" } } },
  }), (e) => /^intentPolicy\.merchants\./.test(e.message));
});
