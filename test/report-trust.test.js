// Audit-report input trust (2026-12-23 probe): buildAuditReport
// silently dropped unknown event kinds (rows 0, spent 0 — a complete-
// looking export that undercounts), totalled negative spends/deposits
// as negative money, iterated a string `events` char-by-char into a
// zero report, counted a string `denials` as 1, invented approval
// buckets for junk actions, and died unnamed (TypeError/SyntaxError)
// on null/junk/float amounts, null entries and a "__proto__" merchant
// key. An audit export must refuse malformed indexer records named
// instead of exporting false totals or crashing without a name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport } from "../src/report.js";

const M1 = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const HASH = "a".repeat(64);
const V = (over = {}) => ({
  name: "v1", contractId: CID, asset: "XLM", agent: "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q",
  events: [], denials: [], ...over,
});
const spend = (over = {}) => ({
  kind: "spend", ledger: 10, at: null, to: M1,
  amount: 5000000n, txHash: HASH, ...over,
});
const malformed = /audit report input malformed/;

test("report refuses malformed containers and unknown kinds named, never silently undercounts", () => {
  assert.throws(() => buildAuditReport({ vaults: "x" }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [null] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: "spend" })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: {} })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: "x" })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [null] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [null] })] }), malformed);
  // Unknown kind used to vanish: 0 rows, spent 0, export looked complete.
  assert.throws(
    () => buildAuditReport({ vaults: [V({ events: [spend({ kind: "spendd" })] })] }),
    /unknown event kind/);
  assert.throws(
    () => buildAuditReport({ vaults: [V({ events: [
      { kind: "approval", action: "exploded", id: 1, ledger: 1, amount: 5n, txHash: HASH }] })] }),
    /unknown approval action/);
});

test("report refuses negative/junk/missing money amounts named; honest zero and null denial stay", () => {
  for (const amount of [-5000000n, "-5", null, undefined, "1.5", 1.5, "junk", {}]) {
    assert.throws(
      () => buildAuditReport({ vaults: [V({ events: [spend({ amount })] })] }),
      malformed, `spend amount ${String(amount)}`);
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "deposit", amount: -9n, ledger: 1, txHash: HASH }] })] }),
    malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { ledger: 1, amount: -1n, errorCode: 5, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "limits", ledger: 1, txHash: HASH,
      limits: { perTxCap: -1n, windowLimit: 2n, maxTxsPerWindow: 3,
        expiresLedger: 4, approvalThreshold: 5n } }] })] }), malformed);
  // Honest shapes keep working: cleared sub-budget (cap 0), a denial
  // with no amount (refused approve/reject), decimal-string amount.
  const r = buildAuditReport({ vaults: [V({
    events: [
      spend({ amount: "5000000" }),
      { kind: "owner", action: "m_cap", merchant: M1, cap: 0n, ledger: 9, txHash: "b".repeat(64) },
    ],
    denials: [{ ledger: 11, amount: null, errorCode: 5, txHash: "c".repeat(64) }],
  })] });
  assert.equal(r.vaults[0].spentStroops, "5000000");
  assert.match(r.rows.find((x) => x.txHash === "b".repeat(64)).detail, /sub-budget cleared/);
  assert.equal(r.rows.find((x) => x.txHash === "c".repeat(64)).amountStroops, null);
});

test("report refuses missing/junk ledger named instead of exporting unordered rows", () => {
  for (const ledger of [undefined, null, "10", NaN, -1, 1.5]) {
    assert.throws(
      () => buildAuditReport({ vaults: [V({ events: [spend({ ledger })] })] }),
      malformed, `ledger ${String(ledger)}`);
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { amount: 1n, errorCode: 5, txHash: HASH }] })] }), malformed);
});

test("report refuses a __proto__ merchant named, totals unpolluted", () => {
  // Was: totals a __proto__ merchant bucket. Since the structured-
  // field round a non-StrKey payee refuses named instead of
  // exporting as merchant of record; prototype safety of the
  // label-keyed totals is covered via asset "__proto__" in
  // report-structured-field-trust.
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    spend({ to: "__proto__" }),
  ] })] }), malformed);
  assert.equal({}.stroops, undefined);
});
