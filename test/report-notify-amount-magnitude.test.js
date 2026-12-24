// Report/notify amount magnitude trust: the audit report's stroops()
// validator and notify's buildNotification ran BigInt(value) before
// fromStroops' 128-digit bound, so a giant indexer/pending amount
// string allocated a giant BigInt (~0.6 s at 1M digits, superlinear)
// before being refused, and junk/negative amounts echoed whole into
// the error (1M-char message). Both now bound-check before allocating
// and truncate echoes; honest i128 edges and zero padding stay exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport } from "../src/report.js";
import { buildNotification } from "../src/notify.js";

const vault = (amount) => ({ vaults: [{ name: "v", contractId: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG", asset: "XLM",
  events: [{ kind: "spend", ledger: 1, to: "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B", amount, txHash: "a".repeat(64) }], denials: [] }] });
const notify = (amount) => buildNotification({ vault: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG", action: "requested",
  id: 1, to: "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B", amount, source: "pending" });
const I128_MAX = (2n ** 127n - 1n).toString();

test("report stroops() bounds magnitude before BigInt and truncates echoes", () => {
  for (const bad of ["9".repeat(100000), "-" + "9".repeat(100000), "9".repeat(129),
                     "x".repeat(100000), { toString: () => "x".repeat(100000) }]) {
    assert.throws(() => buildAuditReport(vault(bad)), (e) =>
      /audit report input malformed/.test(e.message) && e.message.length < 300);
  }
  assert.equal(buildAuditReport(vault(I128_MAX)).rows[0].amountStroops, I128_MAX);
  assert.equal(buildAuditReport(vault("0".repeat(100000) + "1")).rows[0].amountStroops, "1");
  assert.equal(buildAuditReport(vault(5000000n)).rows[0].amount, "0.5");
  assert.throws(() => buildAuditReport(vault(-5n)), /is negative/);
});

test("notify buildNotification bounds magnitude before BigInt, named truncated errors", () => {
  for (const bad of ["9".repeat(100000), "x".repeat(100000), 1.5, null, true]) {
    assert.throws(() => notify(bad), (e) =>
      e.constructor === Error && e.message.length < 300);
  }
  assert.equal(notify(I128_MAX).amountStroops, I128_MAX);
  assert.equal(notify("0".repeat(100000) + "20000000").amountXlm, "2");
  assert.equal(notify(20000000n).amountXlm, "2");
});
