import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeEvent, fetchDenials, summarizeFleet } from "../src/indexer.js";

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const b64 = (v) => v.toXDR("base64");
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const HASH = "ab".repeat(32);
const AT = "2026-12-13T00:00:00Z";

const spendEv = (over = {}, topic2 = addr(MERCHANT)) => ({
  contractId: VAULT,
  topic: [sym("spend"), ...(topic2 ? [topic2] : [])].map(b64),
  value: b64(vec([i128(15000000n), i128(15000000n), u32(6224345)])),
  ledger: 6224345, txHash: HASH, ledgerClosedAt: AT, ...over,
});
const ownerEv = (action, data, topic2 = null, over = {}) => ({
  contractId: VAULT,
  topic: [sym(action), ...(topic2 ? [topic2] : [])].map(b64),
  value: b64(data), ledger: 6224400, txHash: "cd".repeat(32),
  ledgerClosedAt: AT, ...over,
});

// Structured envelope fields (txHash / at / contractId) rode raw
// from a malformed/compromised RPC into the audit JSON, the
// explorer URL, dashboard hrefs and notify webhook text: an ANSI
// txHash cleared the terminal row, a path-shaped one rewrote the
// explorer link, a junk `at` exported as audit fact. Amounts and
// ledgers already refuse named; these must too (fetchVaultEvents
// turns the throw into partialEvents + incomplete coverage).
test("decodeEvent refuses malformed txHash/at/contractId", () => {
  for (const txHash of ["\x1b[2K\rFORGED", "z".repeat(64), "ab".repeat(31),
    "ab".repeat(33), "../../etc?x=1", 12345, null, undefined, ""]) {
    assert.throws(() => decodeEvent(spendEv({ txHash })), /malformed event/);
  }
  for (const ledgerClosedAt of ["not-a-time", -5, 0, {}, [],
    "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-12-13 00:00:00", "2026-12-13T25:00:00Z",
    "99999-01-01T00:00:00Z", "2026-12-13T00:00:00+05:00\x1b[2K"]) {
    assert.throws(() => decodeEvent(spendEv({ ledgerClosedAt })),
      /malformed event/);
  }
  for (const contractId of ["not-a-strkey\x1b[2K", MERCHANT, 42, null,
    undefined, "", { _id: Buffer.alloc(3) }, { _id: "junk" }]) {
    assert.throws(() => decodeEvent(spendEv({ contractId })),
      /malformed event/);
  }
  // Every event kind, not just spend.
  assert.throws(() => decodeEvent(ownerEv("paused", u32(6224400), null,
    { txHash: "junk" })), /malformed event/);
  assert.throws(() => decodeEvent({
    contractId: VAULT, topic: [sym("revoked")].map(b64),
    value: b64(u32(6224400)), ledger: 6224400, txHash: HASH,
    ledgerClosedAt: "yesterday",
  }), /malformed event/);
  assert.throws(() => decodeEvent({
    contractId: VAULT,
    topic: [sym("transfer"), addr(VAULT), addr(MERCHANT)].map(b64),
    value: b64(i128(5n)), ledger: 6224400, txHash: "cd".repeat(31),
    ledgerClosedAt: AT,
  }), /malformed event/);
});

// Address topic slots: a string/symbol topic in the payee/merchant/
// agent slot decoded to an arbitrary string that exported as the
// merchant of record and interpolated raw into notify messages.
test("decodeEvent refuses non-address topic/data address slots", () => {
  for (const bad of [str("GFAKE\x1b[2K\rFORGED,999"), sym("notanaddr"),
    str(MERCHANT.slice(0, -1) + "A"), u32(7)]) {
    assert.throws(() => decodeEvent(spendEv({}, bad)), /malformed event/);
  }
  assert.throws(() => decodeEvent(spendEv({}, null)), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("m_added",
    vec([u32(3), u32(6224400)]), str("evil\n999,fake"))), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("m_cap",
    vec([i128(1n), u32(6224400)]), null)), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("agent_rot",
    vec([addr(MERCHANT), u32(6224400)]), str("new evil"))),
    /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("agent_rot",
    vec([str("old\x1b[2K\rFORGED"), u32(6224400)]), addr(MERCHANT))),
    /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("requested",
    vec([StellarSdk.nativeToScVal(1n, { type: "u64" }), i128(1n),
      u32(9), u32(6224400)]), str("payee evil"))), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("approved",
    vec([StellarSdk.nativeToScVal(1n, { type: "u64" }), i128(1n),
      u32(6224400)]), null)), /malformed event/);
  assert.throws(() => decodeEvent({
    contractId: VAULT,
    topic: [sym("transfer"), str("from evil"), addr(MERCHANT)].map(b64),
    value: b64(i128(5n)), ledger: 6224400, txHash: HASH,
    ledgerClosedAt: AT,
  }), /malformed event/);
  assert.throws(() => decodeEvent({
    contractId: VAULT,
    topic: [sym("transfer"), addr(VAULT), str("to evil")].map(b64),
    value: b64(i128(5n)), ledger: 6224400, txHash: HASH,
    ledgerClosedAt: AT,
  }), /malformed event/);
  // A merchant topic on an action that has none is not a merchant:
  // it must not ride into the report's `to` column.
  const dep = decodeEvent(ownerEv("deposit",
    vec([i128(5n), u32(6224400)]), str("evil merchant")));
  assert.equal(dep.merchant, null);
  assert.equal(dep.amount, 5n);
});

// Horizon denial envelope fields: hash/ledger/created_at rode raw
// with coverage complete — a string ledger sorted/exported as fact,
// an ANSI hash reached the explorer URL. A recognized refusal with
// malformed envelope fields is incomplete coverage, named, exactly
// like type-confused args; a past-u32 contract error code in the
// result string is not a code the contract can emit.
test("fetchDenials refuses malformed hash/ledger/at/errorCode", async () => {
  const agentKp = StellarSdk.Keypair.random();
  const acct = new StellarSdk.Account(agentKp.publicKey(), "123");
  const tx = new StellarSdk.TransactionBuilder(acct, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(VAULT).call("spend",
    StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(100n, { type: "i128" })))
    .setTimeout(60).build();
  const env = tx.toXDR();
  const run = async (recOver) => {
    const rec = { successful: false, hash: HASH, ledger: 6224400,
      created_at: AT, envelope_xdr: env,
      result_xdr: "Error(Contract, #7)", ...recOver };
    const fetchImpl = async () => ({ ok: true, json: async () => ({
      _embedded: { records: [rec] }, _links: {} }) });
    return fetchDenials(
      { agent: agentKp.publicKey(), owner: agentKp.publicKey(),
        contractId: VAULT }, null,
      { fetchImpl, getTransaction: async () => ({ diagnosticEventsXdr: [] }) });
  };
  for (const over of [
    { hash: "\x1b[2K\rFORGED" }, { hash: "cc" }, { hash: undefined },
    { ledger: "6224400\n999" }, { ledger: -3.5 }, { ledger: undefined },
    { ledger: 4294967296 },
    { created_at: "not-a-time" }, { created_at: -5 },
    { created_at: undefined },
    { result_xdr: "Error(Contract, #99999999999999999999999)" },
    { result_xdr: "Error(Contract, #4294967296)" },
  ]) {
    const { denials, coverage } = await run(over);
    assert.equal(denials.length, 0, JSON.stringify(over));
    assert.equal(coverage.complete, false, JSON.stringify(over));
    assert.match(coverage.error, /malformed (denial|Horizon record)/);
  }
  const ok = await run({});
  assert.equal(ok.coverage.complete, true);
  assert.equal(ok.denials.length, 1);
  assert.equal(ok.denials[0].txHash, HASH);
  assert.equal(ok.denials[0].ledger, 6224400);
  assert.equal(ok.denials[0].at, AT);
  assert.equal(ok.denials[0].errorCode, 7);
});

// Asset is an operator label, but the fleet bucket was a plain
// object: asset "__proto__" silently swallowed the spent total,
// and a non-string asset bucketed under its toString. Totals must
// survive any label; unlabelled/non-string buckets as "unknown".
test("summarizeFleet asset buckets survive hostile labels", () => {
  // Unique names, no contractId: duplicate identity now refuses
  // at the summarizeFleet boundary (identity is not this test's
  // subject — the asset bucket is).
  const vault = (asset, amount) => ({
    name: `v-${amount}`, asset, state: null, denials: [],
    events: [{ kind: "spend", amount }],
  });
  const t = summarizeFleet([vault("__proto__", 5n), vault("constructor", 7n),
    vault("XLM", 11n), vault(42, 13n), vault({ toString: () => "EVIL" }, 17n),
    vault("  ", 19n), vault(undefined, 23n)]);
  assert.equal(t.spentByAsset["__proto__"], 5n);
  assert.equal(t.spentByAsset.constructor, 7n);
  assert.equal(t.spentByAsset.XLM, 11n);
  assert.equal(t.spentByAsset.unknown, 13n + 17n + 19n + 23n);
  assert.equal(Object.keys(t.spentByAsset).length, 4);
});

test("decodeEvent honest structured fields stay byte-identical", () => {
  const e = decodeEvent(spendEv());
  assert.deepEqual(
    { contractId: e.contractId, to: e.to, txHash: e.txHash, at: e.at },
    { contractId: VAULT, to: MERCHANT, txHash: HASH, at: AT });
  // Contract payee, fractional-second close time, uppercase hex,
  // SDK object-form contractId, absent close time.
  const c = decodeEvent(spendEv({
    contractId: { _id: StellarSdk.StrKey.decodeContract(VAULT) },
    txHash: "AB".repeat(32), ledgerClosedAt: "2026-12-13T00:00:00.123456Z",
  }, addr(VAULT)));
  assert.equal(c.contractId, VAULT);
  assert.equal(c.to, VAULT);
  assert.equal(c.txHash, "AB".repeat(32));
  assert.equal(c.at, "2026-12-13T00:00:00.123456Z");
  assert.equal(decodeEvent(spendEv({ ledgerClosedAt: undefined })).at, null);
  assert.equal(decodeEvent(spendEv({ ledgerClosedAt: null })).at, null);
  const rot = decodeEvent(ownerEv("agent_rot",
    vec([addr(MERCHANT), u32(6224400)]), addr(VAULT)));
  assert.equal(rot.oldAgent, MERCHANT);
  assert.equal(rot.newAgent, VAULT);
  assert.equal(rot.merchant, null);
  const added = decodeEvent(ownerEv("m_added",
    vec([u32(3), u32(6224400)]), addr(MERCHANT)));
  assert.equal(added.merchant, MERCHANT);
  const tr = decodeEvent({
    contractId: VAULT,
    topic: [sym("transfer"), addr(MERCHANT), addr(VAULT)].map(b64),
    value: b64(i128(5n)), ledger: 6224400, txHash: HASH,
    ledgerClosedAt: AT,
  });
  assert.equal(tr.contractId, MERCHANT);
  assert.equal(tr.to, VAULT);
});
