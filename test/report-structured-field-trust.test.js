// Report structured-field trust (2026-12-24 probe): the indexer
// boundary is sealed, but buildAuditReport also takes hand-built /
// foreign fleet records, and their txHash/at/address slots rode raw
// into the audit export — an ANSI txHash landed raw in JSON, a
// path-shaped one rewrote the explorer URL (tx/../../etc?x=1), a
// missing one minted tx/undefined, junk at (-5, object, year 99999)
// exported as audit fact, and an injection string in to/merchant
// became the merchant of record and a spentByMerchant bucket
// ("[object Object]" / "undefined" buckets for object/missing to).
// CSV termSafe escaping does not fix a forged explorer link or a
// false merchant in JSON. Structured fields refuse malformed named,
// mirroring the indexer shapes; labels (vault name, asset) keep
// their label discipline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport, reportToCsv } from "../src/report.js";

const M1 = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const AGENT = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const OLD = "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW";
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const HASH = "a".repeat(64);
const V = (over = {}) => ({
  name: "v1", contractId: CID, asset: "XLM", agent: AGENT,
  events: [], denials: [], ...over,
});
const spend = (over = {}) => ({
  kind: "spend", ledger: 10, at: "2026-12-18T10:00:00Z", to: M1,
  amount: 5000000n, txHash: HASH, ...over,
});
const malformed = /audit report input malformed/;

test("report refuses non-64-hex txHash named on every row kind, explorer never forged", () => {
  for (const txHash of ["\x1b[2K\rFORGED", "../../etc?x=1#frag", "z".repeat(5000),
      12345, undefined, null, { toString: () => "evil" }, "aa", "g".repeat(64)]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [spend({ txHash })] })] }),
      malformed, JSON.stringify(String(txHash)).slice(0, 40));
  }
  // Same discipline on approval / owner / revoked / denial rows.
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "approval", action: "requested", id: 1, to: M1, amount: 5n, ledger: 1, txHash: "../x" }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "deposit", amount: 5n, ledger: 1, txHash: "x" }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "revoked", ledger: 1, txHash: undefined }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { to: M1, amount: 5n, errorCode: 5, ledger: 1, txHash: "../evil" }] })] }), malformed);
});

test("report refuses junk at/indexedAt named; null at stays null", () => {
  for (const at of ["not-a-time\x1b[2K", -5, { evil: 1 }, "99999-01-01T00:00:00Z",
      "2026-02-30T00:00:00Z", "2026-12-18 10:00:00", 1766052000]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [spend({ at })] })] }),
      malformed, JSON.stringify(at));
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { to: M1, amount: 5n, errorCode: 5, ledger: 1, txHash: HASH, at: "junk" }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [], indexedAt: "\x1b[2Kevil" }), malformed);
  const r = buildAuditReport({ vaults: [V({ events: [spend({ at: null })] })], indexedAt: null });
  assert.equal(r.rows[0].at, null);
  assert.equal(r.indexedAt, null);
});

test("report refuses non-StrKey address slots and vault identity named", () => {
  for (const to of ["\x1b[2K\rFORGED MERCHANT", "__proto__", { evil: 1 }, undefined, 42, "=2+5+cmd"]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ events: [spend({ to })] })] }),
      malformed, JSON.stringify(String(to)).slice(0, 40));
  }
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "approval", action: "requested", id: 1, to: "junk", amount: 5n, ledger: 1, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "m_added", merchant: "\x1b[2Kevil", count: 1, ledger: 1, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "agent_rot", oldAgent: OLD, newAgent: "not-a-key", ledger: 1, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ events: [
    { kind: "owner", action: "agent_rot", oldAgent: "\x1b[2Kold", newAgent: AGENT, ledger: 1, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { to: "\x1b[2Kevil", amount: 5n, errorCode: 5, ledger: 1, txHash: HASH }] })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ denials: [
    { via: "set_merchant_cap", merchant: "junk", cap: 5n, errorCode: 5, ledger: 1, txHash: HASH }] })] }), malformed);
  // Vault identity: contractId is a C StrKey, agent a G StrKey when present.
  assert.throws(() => buildAuditReport({ vaults: [V({ contractId: "\x1b[2Kevil" })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ contractId: M1 })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ agent: "not-a-key" })] }), malformed);
  assert.throws(() => buildAuditReport({ vaults: [V({ agent: CID })] }), malformed);
});

test("report refuses junk denial code/via/reason shapes; asset/name keep label discipline", () => {
  const denial = (over = {}) => ({ to: M1, amount: 5n, errorCode: 5,
    reason: { code: "PER_TX_CAP_EXCEEDED" }, reasonSource: "diagnostic",
    via: "spend", ledger: 1, txHash: HASH, at: null, ...over });
  for (const over of [{ errorCode: "\x1b[2K9" }, { errorCode: -1 }, { errorCode: 4294967296 },
      { errorCode: 1.5 }, { via: "junk-via" }, { via: 42 },
      { reasonSource: "made-up" }, { reason: { code: { evil: 1 } } },
      { reason: "PER_TX_CAP_EXCEEDED" }]) {
    assert.throws(() => buildAuditReport({ vaults: [V({ denials: [denial(over)] })] }),
      malformed, JSON.stringify(over));
  }
  // Asset is an operator label (summarizeFleet discipline): blank /
  // non-string buckets "unknown", strings trim; __proto__ total kept.
  const r = buildAuditReport({ vaults: [
    V({ asset: { evil: 1 }, events: [spend()] }),
    V({ name: "v2", asset: "__proto__", contractId: "CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT", events: [spend({ ledger: 11 })] }),
    V({ name: "v3", asset: "  USDC  ", contractId: "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X", events: [spend({ ledger: 12 })] }),
  ] });
  assert.equal(r.rows[0].asset, "unknown");
  assert.equal(r.totalsByAsset.unknown.spentStroops, "5000000");
  assert.equal(r.totalsByAsset["__proto__"].spentStroops, "5000000");
  assert.equal(r.totalsByAsset.USDC.spentStroops, "5000000");
  assert.equal({}.spentStroops, undefined);
  // Vault name: string label or absent, never an object cell.
  assert.throws(() => buildAuditReport({ vaults: [V({ name: { evil: 1 } })] }), malformed);
});

test("honest fleet shapes export byte-identical rows and CSV", () => {
  const r = buildAuditReport({
    indexedAt: "2026-12-18T12:00:00.000Z",
    vaults: [V({ name: 'research, "main" agent', events: [
      spend(),
      spend({ via: "transfer", to: CID, ledger: 11, txHash: "B".repeat(64),
        at: "2026-12-18T10:00:00.123+08:00" }),
      { kind: "owner", action: "agent_rot", oldAgent: OLD, newAgent: AGENT,
        ledger: 12, txHash: "c".repeat(64), at: null },
    ], denials: [
      { via: "approve_spend", requestId: 7, to: null, amount: null, errorCode: 17,
        reason: { code: "APPROVAL_NOT_FOUND" }, reasonSource: "replay",
        ledger: 13, txHash: "d".repeat(64), at: null },
      { via: null, to: M1, amount: 5n, errorCode: null, reason: null,
        reasonSource: null, ledger: 14, txHash: "e".repeat(64), at: null },
    ] })],
  });
  assert.deepEqual(r.rows[0], {
    vault: 'research, "main" agent', contractId: CID, asset: "XLM",
    ledger: 10, at: "2026-12-18T10:00:00Z", kind: "spend", via: "spend",
    to: M1, amountStroops: "5000000", amount: "0.5",
    errorCode: null, reasonCode: null, reasonSource: null,
    detail: "vault spend", txHash: HASH,
    explorer: `https://stellar.expert/explorer/testnet/tx/${HASH}`,
  });
  assert.equal(r.rows[1].via, "native-x402");
  assert.equal(r.rows[1].to, CID); // contract payee stays exact
  assert.equal(r.rows[2].detail, `owner agent_rot ${OLD} -> ${AGENT}`);
  assert.equal(r.rows[3].detail, "owner approval #7 denied: APPROVAL_NOT_FOUND");
  assert.equal(r.rows[4].errorCode, null);
  assert.equal(r.vaults[0].agent, AGENT);
  assert.equal(r.vaults[0].spentByMerchant[M1].stroops, "5000000");
  const csv = reportToCsv(r);
  assert.ok(csv.includes(`10,2026-12-18T10:00:00Z,"research, ""main"" agent",${CID},XLM,spend,spend,${M1},0.5,5000000,,,,vault spend,${HASH},https://stellar.expert/explorer/testnet/tx/${HASH}\r\n`), csv);
  // Agent absent (hand-built minimal vault) stays absent, not invented.
  const bare = buildAuditReport({ vaults: [{ contractId: CID, events: [], denials: [] }] });
  assert.equal(bare.vaults[0].agent, null);
  assert.equal(bare.vaults[0].asset, "unknown");
});
