// Audit-export injection trust (2026-12-24 probe): foreign strings
// (vault/merchant names, owner action, denial reason code, via) reached
// the CSV export raw — ANSI ESC[2K + CR cleared/overwrote the real row
// when the file was cat-ed, a newline forged a fake ledger row, bidi
// overrides visually reordered names, and a formula cell led by
// CR/LF/VT/FF/NBSP/BOM slipped past the spreadsheet-formula prefix
// (only space/tab leaders were neutralized). The human `detail` text
// and the malformed-record refusal likewise interpolated foreign
// action/reason strings raw, and limits/count/id numerics rendered
// -5 / NaN / "3\nfake" as audit fact. CSV is a human/spreadsheet
// sink: control/format chars render as visible escapes there (and in
// detail/refusals), formula leaders are neutralized after any blank
// a sheet might trim, and impossible numerics refuse named. Honest
// printable/unicode names, comma/quote quoting and signed numeric
// amounts stay byte-identical; structured JSON fields keep the raw
// value (data fidelity — JSON.stringify already escapes controls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport, reportToCsv } from "../src/report.js";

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
// Row separators are the only raw CR/LF a CSV may contain.
const noRawControls = (csv) => !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
  .test(csv.replaceAll("\r\n", ""));

test("CSV renders foreign control/bidi chars as visible escapes, never raw", () => {
  for (const name of ["vault\u001b[2K\rFORGED,999", "a\u0007\u0008b",
    "line1\n999,fake,row", "x\u202eevil", "y\u2066z", "a\u200bb"]) {
    const csv = reportToCsv(buildAuditReport({ vaults: [V({
      name, events: [spend()] })] }));
    assert.ok(noRawControls(csv), JSON.stringify(csv));
    assert.equal(csv.trimEnd().split("\r\n").length, 2, JSON.stringify(csv));
  }
  const csv = reportToCsv(buildAuditReport({ vaults: [V({
    name: "vault\u001b[2K\rFORGED", events: [spend()] })] }));
  assert.ok(csv.includes("vault\\x1b[2K\\x0dFORGED"), csv);
});

test("CSV formula neutralization covers blank/control leaders a sheet may trim", () => {
  for (const name of ["\r=2+5+cmd|' /C calc'!A0", "\n=2+5", "\u000b=2+5",
    "\u000c=2+5", " \r=2+5", "\u00a0=2+5", "\ufeff=2+5", "\u3000@SUM(1+1)",
    "\t+2+5", " -2+5"]) {
    const csv = reportToCsv(buildAuditReport({ vaults: [V({
      name, events: [spend()] })] }));
    assert.ok(noRawControls(csv), JSON.stringify(csv));
    // The cell must not begin (after the ledger/at commas) with a
    // bare formula leader; it is quote-prefixed or visibly escaped.
    const cell = csv.split("\r\n")[1].split(",")[2];
    assert.ok(!/^[=+\-@|%]/.test(cell.replace(/^"/, "")), `${JSON.stringify(name)} -> ${cell}`);
    assert.ok(cell.startsWith("'") || cell.includes("\\x")
      || cell.includes("\\u") || cell.startsWith("\"'")
      || cell.startsWith("\"\\"), `${JSON.stringify(name)} -> ${cell}`);
  }
});

test("honest CSV stays byte-identical: unicode, comma/quote quoting, signed numbers", () => {
  const r = buildAuditReport({ vaults: [V({
    name: 'café ☕, "main" agent', events: [spend()] })] });
  assert.equal(reportToCsv(r),
    "ledger,at,vault,contractId,asset,kind,via,to,amount,amountStroops,"
    + "errorCode,reasonCode,reasonSource,detail,txHash,explorer\r\n"
    + `10,,"café ☕, ""main"" agent",${CID},XLM,spend,spend,${M1},0.5,5000000,,,,vault spend,${HASH},`
    + `https://stellar.expert/explorer/testnet/tx/${HASH}\r\n`);
  const neg = reportToCsv({ rows: [{ ledger: 1, vault: "v",
    amount: "-1.5", amountStroops: -15000000n }] });
  assert.ok(neg.includes(",-1.5,-15000000,"), neg);
});

test("detail text and malformed refusals escape foreign strings at construction", () => {
  const r = buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "deposit\u001b[2K\rFORGED", amount: "5",
      ledger: 1, txHash: HASH },
    { kind: "owner", action: "agent_rot", oldAgent: "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW",
      newAgent: "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q", ledger: 2, txHash: "b".repeat(64) },
  ], denials: [
    { ledger: 3, amount: null, errorCode: 3, via: "spend", txHash: "c".repeat(64),
      reason: { code: "DENIED\u001b[2K\rFORGED" } },
  ] })] });
  for (const row of r.rows) {
    assert.ok(!/[\u0000-\u001f\u007f]/.test(row.detail), JSON.stringify(row.detail));
  }
  assert.ok(r.rows[0].detail.includes("\\x1b[2K\\x0dFORGED"), r.rows[0].detail);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "x\u001b[2K\rFORGED-OK", amount: "-5",
      ledger: 1, txHash: HASH }] })] }),
    (e) => malformed.test(e.message) && !/[\u001b\r]/.test(e.message)
      && e.message.includes("\\x1b"));
});

test("impossible limits/count/id numerics refuse named, honest u32 edges exact", () => {
  const limits = (over) => ({ perTxCap: "1", windowLimit: "2",
    maxTxsPerWindow: 5, expiresLedger: 9999, approvalThreshold: "1", ...over });
  for (const over of [{ maxTxsPerWindow: -5 }, { maxTxsPerWindow: NaN },
    { maxTxsPerWindow: 1.5 }, { maxTxsPerWindow: "5" },
    { maxTxsPerWindow: 4294967296 }, { expiresLedger: -1 },
    { expiresLedger: Infinity }, { expiresLedger: "9\nfake" }]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [
      { kind: "owner", action: "limits", limits: limits(over),
        ledger: 1, txHash: HASH }] })] }), malformed, JSON.stringify(over));
  }
  for (const count of [-1, NaN, 1.5, "3\n999,fake", 4294967296]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [
      { kind: "owner", action: "allowlist", count, ledger: 1, txHash: HASH }] })] }),
      malformed, `count ${String(count)}`);
  }
  for (const over of [{ id: "7\u001b[2K" }, { id: -1 }, { id: 1.5 },
    { id: undefined }, { expiresLedger: "9\nfake" }, { expiresLedger: -1 }]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [
      { kind: "approval", action: "requested", id: 7, to: M1, amount: "1",
        ledger: 1, txHash: HASH, ...over }] })] }), malformed, JSON.stringify(over));
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { ledger: 1, amount: null, errorCode: 3, via: "set_allowlist",
      merchantCount: "3\nfake", txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { ledger: 1, amount: null, errorCode: 3, via: "approve_spend",
      requestId: "7\u001b[2K", txHash: HASH }] })] }), malformed);
  // Honest edges: u32 max, zero count/id, absent expiry/requestId.
  const r = buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "limits", ledger: 1, txHash: HASH,
      limits: limits({ maxTxsPerWindow: 0, expiresLedger: 4294967295 }) },
    { kind: "owner", action: "allowlist", count: 0, ledger: 2, txHash: "b".repeat(64) },
    { kind: "approval", action: "approved", id: 0, to: M1, amount: "1",
      ledger: 3, txHash: "c".repeat(64) },
  ], denials: [
    { ledger: 4, amount: null, errorCode: 3, via: "approve_spend", txHash: "d".repeat(64) },
  ] })] });
  assert.match(r.rows[0].detail, /maxTxsPerWindow=0 expiresLedger=4294967295/);
  assert.match(r.rows[1].detail, /count=0/);
  assert.match(r.rows[3].detail, /#\? denied/);
});

test("reportToCsv refuses foreign report/row/cell shapes named", () => {
  for (const bad of [null, {}, { rows: "x" }, { rows: [null] },
    { rows: [{ vault: {} }] }, { rows: [{ vault: true }] },
    { rows: [{ amount: NaN }] }, { rows: [{ amount: Infinity }] }]) {
    assert.throws(() => reportToCsv(bad), /audit report CSV/,
      JSON.stringify(bad));
  }
});
