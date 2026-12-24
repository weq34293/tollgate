// Owner audit report: the export an owner hands to accounting.
// Pure functions over indexer records — no network, exact stroops.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport, reportToCsv, parseReportArgs } from "../src/report.js";

const M1 = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const M2 = "GA34XXDFDSHABHFHHLQJPZM5MG23YKKRII27SOQDAGN3G7FXQUJ6EX6S";
const H = (c) => c.repeat(64);

function fleet() {
  return {
    indexedAt: "2026-12-18T12:00:00.000Z",
    vaults: [
      {
        name: 'research, "main" agent', contractId: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG",
        agent: "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q", asset: "XLM",
        events: [
          { kind: "spend", to: M1, amount: 15000000n, ledger: 100, txHash: H("a"), at: "2026-12-18T10:00:00Z" },
          { kind: "spend", via: "transfer", to: M1, amount: 5000000n, ledger: 120, txHash: H("b"), at: "2026-12-18T10:10:00Z" },
          { kind: "spend", to: M2, amount: 1n, ledger: 90, txHash: H("c"), at: null },
          { kind: "approval", action: "requested", id: 3, to: M1, amount: 20000000n, ledger: 130, txHash: H("d"), at: null },
          { kind: "approval", action: "approved", id: 3, to: M1, amount: 20000000n, ledger: 131, txHash: H("e"), at: null },
          { kind: "owner", action: "m_cap", merchant: M1, cap: 15000000n, ledger: 80, txHash: H("f"), at: null },
        ],
        denials: [
          { kind: "denied", to: M1, amount: 30000000n, errorCode: 5, reason: { code: "PER_TX_CAP_EXCEEDED" }, reasonSource: "diagnostic", ledger: 110, txHash: H("1"), at: null },
          { kind: "denied", to: M2, amount: 1000000n, errorCode: 6, reason: { code: "MERCHANT_NOT_ALLOWED" }, reasonSource: "replay", ledger: 111, txHash: H("2"), at: null },
          { kind: "denied", to: M1, amount: 30000000n, errorCode: 5, reason: { code: "PER_TX_CAP_EXCEEDED" }, reasonSource: "diagnostic", ledger: 112, txHash: H("3"), at: null },
        ],
      },
      {
        name: "api-agent", contractId: "CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT",
        agent: "GDOCHQFEKGJ7TN6EQY5UCM2DPNI3RL6B5BNXQ43YHMSTOX3WF3QOOBQH", asset: "USDC",
        events: [
          { kind: "spend", to: M1, amount: 123456789012345678n, ledger: 105, txHash: H("4"), at: null },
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
  const native = r.rows.find((x) => x.txHash === H("b"));
  assert.equal(native.kind, "spend");
  assert.equal(native.via, "native-x402");
  assert.equal(r.rows.find((x) => x.txHash === H("a")).via, "spend");
  const denied = r.rows.find((x) => x.txHash === H("2"));
  assert.equal(denied.kind, "denied");
  assert.equal(denied.errorCode, 6);
  assert.equal(denied.reasonCode, "MERCHANT_NOT_ALLOWED");
  // A replay-labelled code must stay labelled: state may have moved.
  assert.equal(denied.reasonSource, "replay");
  assert.equal(r.rows.find((x) => x.txHash === H("d")).detail, "approval requested #3");
  assert.match(r.rows.find((x) => x.txHash === H("a")).explorer,
    /stellar\.expert\/explorer\/testnet\/tx\/a{64}$/);
});

test("amounts are exact stroops strings, never floats", () => {
  const r = buildAuditReport(fleet());
  const big = r.rows.find((x) => x.txHash === H("4"));
  assert.equal(big.amountStroops, "123456789012345678");
  assert.equal(big.amount, "12345678901.2345678");
  assert.equal(r.rows.find((x) => x.txHash === H("c")).amount, "0.0000001");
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

test("owner money/policy events keep their values, not just their names", () => {
  const OLD = "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW";
  const r = buildAuditReport({ vaults: [{
    name: "v", contractId: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG",
    agent: M1, asset: "XLM", denials: [],
    events: [
      // Shape decodeEvent emits today: values only inside raw data.
      { kind: "owner", action: "deposit", data: [200000000n, 10], ledger: 10, txHash: H("1") },
      { kind: "owner", action: "withdraw", data: [50000000n, 11], ledger: 11, txHash: H("2") },
      { kind: "owner", action: "limits", data: [20000000n, 100000000n, 5, 9999, 10000000n, 12], ledger: 12, txHash: H("3") },
      { kind: "owner", action: "allowlist", data: [3, 13], ledger: 13, txHash: H("4") },
      { kind: "owner", action: "agent_rot", newAgent: M2, oldAgent: OLD, data: [OLD, 14], ledger: 14, txHash: H("5") },
      { kind: "owner", action: "m_cap", merchant: M1, cap: 0n, data: [0n, 15], ledger: 15, txHash: H("6") },
      { kind: "approval", action: "requested", id: 7, to: M1, amount: 30000000n, expiresLedger: 4242, ledger: 16, txHash: H("7") },
    ],
  }] });
  const by = Object.fromEntries(r.rows.map((x) => [x.txHash, x]));
  assert.equal(by[H("1")].amountStroops, "200000000");
  assert.equal(by[H("1")].amount, "20");
  assert.equal(by[H("2")].amountStroops, "50000000");
  assert.match(by[H("3")].detail, /perTxCapStroops=20000000/);
  assert.match(by[H("3")].detail, /windowLimitStroops=100000000/);
  assert.match(by[H("3")].detail, /maxTxsPerWindow=5/);
  assert.match(by[H("3")].detail, /expiresLedger=9999/);
  assert.match(by[H("3")].detail, /approvalThresholdStroops=10000000/);
  assert.match(by[H("4")].detail, /count=3/);
  assert.ok(by[H("5")].detail.includes(OLD) && by[H("5")].detail.includes(M2));
  assert.match(by[H("6")].detail, /cleared/);
  assert.match(by[H("7")].detail, /expiresLedger=4242/);
  assert.equal(r.vaults[0].depositedStroops, "200000000");
  assert.equal(r.vaults[0].withdrawnStroops, "50000000");
  assert.equal(r.totalsByAsset.XLM.depositedStroops, "200000000");
  assert.equal(r.totalsByAsset.XLM.withdrawnStroops, "50000000");
  assert.doesNotThrow(() => JSON.stringify(r));
});

test("CSV neutralizes spreadsheet formula injection, keeps signed numbers", () => {
  // CSV layer unit: a negative cap is a malformed record now refused
  // by buildAuditReport (report-trust), so feed reportToCsv a row
  // directly — the signed-number rule is the CSV escaper's own.
  const r = { rows: [{
    ledger: 1, at: null, vault: "=2+5+cmd|' /C calc'!A0",
    contractId: "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG",
    asset: "XLM", kind: "owner", via: null, to: M1,
    amount: "-1.5", amountStroops: "-15000000", errorCode: null,
    reasonCode: null, reasonSource: null, detail: "owner m_cap",
    txHash: "f1", explorer: "https://example.invalid/f1",
  }] };
  const csv = reportToCsv(r);
  assert.ok(csv.includes("'=2+5"), csv);
  assert.ok(!/(^|,)=2\+5/m.test(csv), csv);
  // A genuinely negative amount stays a number, not text.
  assert.ok(csv.includes(",-1.5,-15000000,"), csv);
});

test("CLI args: a flag missing its value fails loudly, never eats the next flag", () => {
  assert.throws(() => parseReportArgs(["--out"]), /--out/);
  assert.throws(() => parseReportArgs(["--registry"]), /--registry/);
  assert.throws(() => parseReportArgs(["--out", "--format", "csv"]), /--out/);
  assert.throws(() => parseReportArgs(["--format"]), /--format/);
  // Empty value is missing too: --out "" used to fall through to
  // stdout, silently moving the audit export's destination.
  assert.throws(() => parseReportArgs(["--out", ""]), /--out requires a value/);
  assert.throws(() => parseReportArgs(["--registry", ""]), /--registry requires a value/);
});

test("report carries index coverage so partial data never exports as complete", () => {
  const f = fleet();
  f.coverage = { complete: false, stateUnavailable: 1, denialsIncomplete: 1 };
  f.vaults[0].stateError = "RPC timeout";
  f.vaults[0].denialsCoverage = { complete: false, pagesFetched: 2,
    truncated: true, error: null };
  const r = buildAuditReport(f);
  assert.deepEqual(r.coverage, f.coverage);
  assert.equal(r.vaults[0].stateError, "RPC timeout");
  assert.deepEqual(r.vaults[0].denialsCoverage, f.vaults[0].denialsCoverage);
  // Vaults indexed without coverage metadata export as unknown, not
  // silently complete.
  assert.equal(r.vaults[1].denialsCoverage, null);
  assert.equal(buildAuditReport(fleet()).coverage, null);
});

test("report exports eventsError so salvaged spends never read as complete", () => {
  const f = fleet();
  f.coverage = { complete: false, stateUnavailable: 0,
    denialsIncomplete: 0, eventsError: "getEvents RPC 503" };
  f.vaults[0].eventsError = "getEvents RPC 503";
  const r = buildAuditReport(f);
  assert.deepEqual(r.coverage, f.coverage);
  assert.equal(r.vaults[0].eventsError, "getEvents RPC 503");
  // Indexed before events coverage existed: unknown, not complete.
  assert.equal(r.vaults[1].eventsError, null);
});

test("report keeps denied approval requests distinct from denied spends", () => {
  const f = fleet();
  f.vaults[0].denials.push({ kind: "denied", via: "request_spend", to: M1,
    amount: 900000000n, errorCode: 18, reason: { code: "APPROVAL_QUEUE_FULL" },
    reasonSource: "diagnostic", ledger: 115, txHash: H("5"), at: null });
  const r = buildAuditReport(f);
  const row = r.rows.find((x) => x.txHash === H("5"));
  assert.equal(row.kind, "denied");
  assert.equal(row.via, "request_spend");
  assert.match(row.detail, /approval request/);
  assert.match(reportToCsv(r), /request_spend/);
  // Legacy denials indexed before via existed: unknown, not "spend".
  assert.equal(r.rows.find((x) => x.txHash === H("1")).via, null);
});

test("report exports a refused owner approval with request id, no invented amount", () => {
  const f = fleet();
  f.vaults[0].denials.push({ kind: "denied", via: "approve_spend", requestId: 7,
    to: null, amount: null, errorCode: 17,
    reason: { code: "PENDING_EXPIRED" }, reasonSource: "diagnostic",
    ledger: 116, txHash: H("6"), at: null });
  const r = buildAuditReport(f);
  const row = r.rows.find((x) => x.txHash === H("6"));
  assert.equal(row.kind, "denied");
  assert.equal(row.via, "approve_spend");
  assert.equal(row.to, null);
  assert.equal(row.amount, null);
  assert.equal(row.amountStroops, null);
  assert.match(row.detail, /owner approval #7 denied: PENDING_EXPIRED/);
  assert.match(reportToCsv(r), /approve_spend/);
});

test("report exports a refused owner rejection with request id, no invented amount", () => {
  const f = fleet();
  f.vaults[0].denials.push({ kind: "denied", via: "reject_spend", requestId: 9,
    to: null, amount: null, errorCode: 16,
    reason: { code: "PENDING_NOT_FOUND" }, reasonSource: "diagnostic",
    ledger: 117, txHash: H("7"), at: null });
  const r = buildAuditReport(f);
  const row = r.rows.find((x) => x.txHash === H("7"));
  assert.equal(row.kind, "denied");
  assert.equal(row.via, "reject_spend");
  assert.equal(row.to, null);
  assert.equal(row.amount, null);
  assert.equal(row.amountStroops, null);
  assert.match(row.detail, /owner rejection #9 denied: PENDING_NOT_FOUND/);
  assert.match(reportToCsv(r), /reject_spend/);
});

test("report exports refused owner admin txs with envelope fields only", () => {
  const f = fleet();
  f.vaults[0].denials.push(
    { kind: "denied", via: "set_merchant_cap", merchant: M2,
      cap: 15_000_000n, to: null, amount: null, errorCode: 13,
      reason: { code: "SELF_DEALING" }, reasonSource: "diagnostic",
      ledger: 118, txHash: H("8"), at: null },
    { kind: "denied", via: "pause", to: null, amount: null,
      errorCode: null, reason: null, reasonSource: null,
      ledger: 119, txHash: H("9"), at: null });
  const r = buildAuditReport(f);
  const capRow = r.rows.find((x) => x.txHash === H("8"));
  assert.equal(capRow.kind, "denied");
  assert.equal(capRow.via, "set_merchant_cap");
  assert.equal(capRow.to, M2); // merchant, as owner rows do
  assert.equal(capRow.amount, null); // a refused cap moved no money
  assert.match(capRow.detail,
    /owner set_merchant_cap denied: SELF_DEALING capStroops=15000000/);
  const pauseRow = r.rows.find((x) => x.txHash === H("9"));
  assert.equal(pauseRow.via, "pause");
  assert.equal(pauseRow.errorCode, null);
  assert.equal(pauseRow.reasonCode, null);
  assert.match(pauseRow.detail,
    /owner pause denied: no typed contract error/);
  assert.match(reportToCsv(r), /set_merchant_cap/);
});
