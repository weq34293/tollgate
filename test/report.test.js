// Owner audit report: the export an owner hands to accounting.
// Pure functions over indexer records — no network, exact stroops.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport, reportToCsv, parseReportArgs } from "../src/report.js";

const M1 = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const M2 = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function fleet() {
  return {
    indexedAt: "2026-12-18T12:00:00.000Z",
    vaults: [
      {
        name: 'research, "main" agent', contractId: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG",
        agent: "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q", asset: "XLM",
        events: [
          { kind: "spend", to: M1, amount: 15000000n, ledger: 100, txHash: "aa", at: "2026-12-18T10:00:00Z" },
          { kind: "spend", via: "transfer", to: M1, amount: 5000000n, ledger: 120, txHash: "bb", at: "2026-12-18T10:10:00Z" },
          { kind: "spend", to: M2, amount: 1n, ledger: 90, txHash: "cc", at: null },
          { kind: "approval", action: "requested", id: 3, to: M1, amount: 20000000n, ledger: 130, txHash: "dd", at: null },
          { kind: "approval", action: "approved", id: 3, to: M1, amount: 20000000n, ledger: 131, txHash: "ee", at: null },
          { kind: "owner", action: "m_cap", merchant: M1, cap: 15000000n, ledger: 80, txHash: "ff", at: null },
        ],
        denials: [
          { kind: "denied", to: M1, amount: 30000000n, errorCode: 5, reason: { code: "PER_TX_CAP_EXCEEDED" }, reasonSource: "diagnostic", ledger: 110, txHash: "gg", at: null },
          { kind: "denied", to: M2, amount: 1000000n, errorCode: 6, reason: { code: "MERCHANT_NOT_ALLOWED" }, reasonSource: "replay", ledger: 111, txHash: "hh", at: null },
          { kind: "denied", to: M1, amount: 30000000n, errorCode: 5, reason: { code: "PER_TX_CAP_EXCEEDED" }, reasonSource: "diagnostic", ledger: 112, txHash: "ii", at: null },
        ],
      },
      {
        name: "api-agent", contractId: "CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT",
        agent: "GDOCHQFEKGJ7TN6EQY5UCM2DPNI3RL6B5BNXQ43YHMSTOX3WF3QOOBQH", asset: "USDC",
        events: [
          { kind: "spend", to: M1, amount: 123456789012345678n, ledger: 105, txHash: "jj", at: null },
        ],
        denials: [],
      },
    ],
  };
}

test("report rows unify spends, denials, approvals, owner actions in ledger order", () => {
  const r = buildAuditReport(fleet());
  assert.equal(r.indexedAt, "2026-12-18T12:00:00.000Z");
  assert.equal(r.rows.length, 10);
  const ledgers = r.rows.map((x) => x.ledger);
  assert.deepEqual(ledgers, [...ledgers].sort((a, b) => a - b));
  const native = r.rows.find((x) => x.txHash === "bb");
  assert.equal(native.kind, "spend");
  assert.equal(native.via, "native-x402");
  assert.equal(r.rows.find((x) => x.txHash === "aa").via, "spend");
  const denied = r.rows.find((x) => x.txHash === "hh");
  assert.equal(denied.kind, "denied");
  assert.equal(denied.errorCode, 6);
  assert.equal(denied.reasonCode, "MERCHANT_NOT_ALLOWED");
  // A replay-labelled code must stay labelled: state may have moved.
  assert.equal(denied.reasonSource, "replay");
  assert.equal(r.rows.find((x) => x.txHash === "dd").detail, "approval requested #3");
  assert.match(r.rows.find((x) => x.txHash === "aa").explorer,
    /stellar\.expert\/explorer\/testnet\/tx\/aa$/);
});

test("amounts are exact stroops strings, never floats", () => {
  const r = buildAuditReport(fleet());
  const big = r.rows.find((x) => x.txHash === "jj");
  assert.equal(big.amountStroops, "123456789012345678");
  assert.equal(big.amount, "12345678901.2345678");
  assert.equal(r.rows.find((x) => x.txHash === "cc").amount, "0.0000001");
  // JSON-serializable as-is (no BigInt leaks).
  assert.doesNotThrow(() => JSON.stringify(r));
});

test("summary splits by asset and never sums XLM with USDC", () => {
  const r = buildAuditReport(fleet());
  assert.deepEqual(Object.keys(r.totalsByAsset).sort(), ["USDC", "XLM"]);
  assert.equal(r.totalsByAsset.XLM.spentStroops, "20000001");
  assert.equal(r.totalsByAsset.XLM.spends, 3);
  assert.equal(r.totalsByAsset.XLM.nativeX402Spends, 1);
  assert.equal(r.totalsByAsset.XLM.denials, 3);
  assert.equal(r.totalsByAsset.USDC.spentStroops, "123456789012345678");
  const v = r.vaults[0];
  assert.equal(v.spentByMerchant[M1].stroops, "20000000");
  assert.equal(v.spentByMerchant[M1].spends, 2);
  assert.equal(v.denialsByCode["5"].count, 2);
  assert.equal(v.denialsByCode["5"].reasonCode, "PER_TX_CAP_EXCEEDED");
  assert.deepEqual(v.approvals, { requested: 1, approved: 1, rejected: 0 });
  assert.equal(v.ownerActions, 1);
});

test("empty fleet reports zeros, not a crash", () => {
  const r = buildAuditReport({ vaults: [], indexedAt: null });
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.totalsByAsset, {});
  assert.match(reportToCsv(r), /^ledger,at,vault,/);
});

test("CSV is RFC4180-quoted and carries the same rows", () => {
  const csv = reportToCsv(buildAuditReport(fleet()));
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.length, 11); // header + 10 rows
  assert.ok(lines.some((l) => l.includes('"research, ""main"" agent"')));
  assert.ok(lines.some((l) => l.includes("PER_TX_CAP_EXCEEDED") && l.includes("diagnostic")));
});

test("CLI args: format validated loudly, defaults sane", () => {
  assert.deepEqual(parseReportArgs([]), { format: "json", out: null, registry: null });
  assert.deepEqual(parseReportArgs(["--format", "csv", "--out", "r.csv"]),
    { format: "csv", out: "r.csv", registry: null });
  assert.throws(() => parseReportArgs(["--format", "xml"]), /--format/);
  assert.throws(() => parseReportArgs(["--bogus"]), /unknown/);
});
