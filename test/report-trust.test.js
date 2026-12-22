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

const V = (over = {}) => ({
  name: "v1", contractId: "C1", asset: "XLM", agent: "G1",
  events: [], denials: [], ...over,
});
const spend = (over = {}) => ({
  kind: "spend", ledger: 10, at: null, to: "Gmerch",
  amount: 5000000n, txHash: "abc", ...over,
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
      { kind: "approval", action: "exploded", id: 1, ledger: 1, amount: 5n, txHash: "h" }] })] }),
    /unknown approval action/);
});

test("report refuses negative/junk/missing money amounts named; honest zero and null denial stay", () => {
  for (const amount of [-5000000n, "-5", null, undefined, "1.5", 1.5, "junk", {}]) {
    assert.throws(
      () => buildAuditReport({ vaults: [V({ events: [spend({ amount })] })] }),
      malformed, `spend amount ${String(amount)}`);
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "deposit", amount: -9n, ledger: 1, txHash: "h" }] })] }),
    malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { ledger: 1, amount: -1n, errorCode: 5, txHash: "h" }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "limits", ledger: 1, txHash: "h",
      limits: { perTxCap: -1n, windowLimit: 2n, maxTxsPerWindow: 3,
        expiresLedger: 4, approvalThreshold: 5n } }] })] }), malformed);
  // Honest shapes keep working: cleared sub-budget (cap 0), a denial
  // with no amount (refused approve/reject), decimal-string amount.
  const r = buildAuditReport({ vaults: [V({
    events: [
      spend({ amount: "5000000" }),
      { kind: "owner", action: "m_cap", merchant: "Gmerch", cap: 0n, ledger: 9, txHash: "m" },
    ],
    denials: [{ ledger: 11, amount: null, errorCode: 5, txHash: "d" }],
  })] });
  assert.equal(r.vaults[0].spentStroops, "5000000");
  assert.match(r.rows.find((x) => x.txHash === "m").detail, /sub-budget cleared/);
  assert.equal(r.rows.find((x) => x.txHash === "d").amountStroops, null);
});

test("report refuses missing/junk ledger named instead of exporting unordered rows", () => {
  for (const ledger of [undefined, null, "10", NaN, -1, 1.5]) {
    assert.throws(
      () => buildAuditReport({ vaults: [V({ events: [spend({ ledger })] })] }),
      malformed, `ledger ${String(ledger)}`);
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { amount: 1n, errorCode: 5, txHash: "h" }] })] }), malformed);
});

test("report totals a __proto__ merchant key without crashing or polluting", () => {
  const r = buildAuditReport({ vaults: [V({ events: [
    spend({ to: "__proto__" }), spend({ to: "__proto__", ledger: 11, txHash: "def" }),
  ] })] });
  assert.equal(r.vaults[0].spentByMerchant["__proto__"].stroops, "10000000");
  assert.equal(r.vaults[0].spentByMerchant["__proto__"].spends, 2);
  assert.equal({}.stroops, undefined);
  assert.equal(JSON.parse(JSON.stringify(r)).vaults[0]
    .spentByMerchant["__proto__"].stroops, "10000000");
});
