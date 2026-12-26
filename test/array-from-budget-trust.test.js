// Array.from budget trust (2026-12-26 probe, 16:50 residual
// item 1): snapshotArray got its element budget, but every
// other Array.from(raw) in vault/indexer/dashboard/report
// stayed bare. Proven: sparse length-2e8 allowlist/queue/
// contractIds/resEvents/Horizon batch densified hang; infinite
// custom iterators hung summarizeFleet events/vaults,
// indexFleet registry, annotateFleet vaults, reportToCsv rows
// (distinct valid yields) and a finite iterator silently
// substituted the index shape summarizeFleet totals checked;
// Proxy topic/events/rows reporting huge length with valid
// elements hung the mapFn sites (plain sparse holes refuse
// fast there — falsified); buildEventFilters accepted a
// string/Set/generator (a contract-id string split into
// per-character filters); Buffer.from(contractId._id) on a
// sparse huge array hung decodeEvent; vault diagnostic cid
// bytes flipped between the every() check and
// Uint8Array.from re-read, matching a contract the checked
// bytes did not name; MCP editDistance on a 200k-char unknown
// key built a 200k-row matrix per schema field and echoed the
// key whole. Falsified/pinned: self-built length arrays
// (indexer jobs min(3,...), lint base32 out, vault symBytes
// <=32, ttl wasmHash 64-hex/32-byte) are bounded by
// construction; checkStrKey on a 10M-char string was linear
// with no amplification but now refuses past a plausible
// StrKey length before decoding. Fixes reuse snapshotArray
// (descriptor length/elements, non-standard iterator named
// refusal) with per-site budgets; honest shapes byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeAllowlist, decodePendingQueue,
  extractContractErrorCode } from "../src/vault.js";
import { decodeEvent, buildEventFilters, fetchVaultEvents,
  fetchDenials, summarizeFleet, indexFleet } from "../src/indexer.js";
import { annotateFleet } from "../src/dashboard.js";
import { reportToCsv } from "../src/report.js";
import { checkStrKey } from "../src/lint.js";
import { callTool } from "../src/mcp.js";

const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const C = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const sparse = (n = 200_000_000) => { const a = []; a.length = n; return a; };
const customIter = (indexShape, yields) => {
  const a = [...indexShape];
  Object.defineProperty(a, Symbol.iterator, {
    value: function* () { yield* yields; } });
  return a;
};
const proxyArr = (valid, n = 200_000_000) => {
  const target = []; target.length = n;
  return new Proxy(target, {
  get(t, p, r) {
    if (p === "length") return n;
    if (p === Symbol.iterator) return Array.prototype[Symbol.iterator];
    if (typeof p === "string" && /^\d+$/.test(p)) return valid;
    return Reflect.get(t, p, r);
  },
  });
};

test("honest pins: shapes and salvage unchanged", async () => {
  assert.deepEqual(decodeAllowlist([G, C]), [G, C]);
  assert.deepEqual(decodeAllowlist([]), []);
  const q = decodePendingQueue([{ id: 1n, to: G, amount: 5n,
    requested_ledger: 10, expires_ledger: 20 }]);
  assert.equal(q[0].id, 1);
  assert.deepEqual(buildEventFilters([C, C]), [
    { type: "contract", contractIds: [C] }]);
  assert.deepEqual(buildEventFilters([]), []);
  // Events past the generic 100k snapshot bound stay whole:
  // fetchVaultEvents can honestly return more over retention.
  const many = Array.from({ length: 100_001 },
    () => ({ kind: "spend", amount: 1n }));
  const totals = summarizeFleet([{ events: many, denials: [] }]);
  assert.equal(totals.spends, 100_001);
  assert.equal(reportToCsv({ rows: [{ ledger: 1 }] })
    .split("\r\n").length, 3);
  const fleet = { vaults: [{ events: [], denials: [] }], totals: {} };
  assert.equal(annotateFleet(fleet), fleet);
  assert.equal(checkStrKey(G).kind, "account");
  // Horizon page over the 200 limit still salvages the first
  // 200 records and labels coverage incomplete.
  const records = Array.from({ length: 201 },
    () => ({ successful: true }));
  const fetchImpl = async () => ({ ok: true, status: 200,
    json: async () => ({ _embedded: { records }, _links: {} }) });
  const den = await fetchDenials({ agent: G, contractId: C }, null,
    { fetchImpl, maxPages: 1 });
  assert.equal(den.coverage.complete, false);
  assert.match(den.coverage.error, /exceed the requested limit/);
});

test("vault allowlist/queue + diagnostic cid flip", () => {
  assert.throws(() => decodeAllowlist(sparse()),
    /malformed simulation: allowlist has the wrong shape/);
  assert.throws(() => decodeAllowlist(customIter(["junk"], [G])),
    /malformed simulation: allowlist has the wrong shape/);
  assert.throws(() => decodePendingQueue(sparse()),
    /malformed pending: queue has the wrong shape/);
  assert.throws(() => decodePendingQueue(customIter([{}], [])),
    /malformed pending: queue has the wrong shape/);
  // Bytes checked are the bytes encoded: flip accessors that
  // showed 0-bytes to the check and 7-bytes to the re-read no
  // longer match the 7-byte contract.
  const value = []; value.length = 32;
  for (let i = 0; i < 32; i++) {
    let n = 0;
    Object.defineProperty(value, i, { enumerable: true,
      get() { n++; return n === 1 ? 0 : 7; } });
  }
  const ev = { event: { body: { v0: { topics:
    [{ sym: "error" }, { error: { contractCode: 5 } }] } },
    contractId: { value } } };
  const cid7 = StellarSdk.StrKey.encodeContract(
    Buffer.from(new Uint8Array(32).fill(7)));
  assert.equal(extractContractErrorCode([ev], cid7), null);
  const honest = { event: { body: { v0: { topics:
    [{ sym: "error" }, { error: { contractCode: 5 } }] } },
    contractId: { value: [...new Uint8Array(32).fill(7)] } } };
  assert.equal(extractContractErrorCode([honest], cid7), 5);
});

test("indexer topic/ids/pages/batch/_id bounded", async () => {
  const sym = StellarSdk.nativeToScVal("revoked",
    { type: "symbol" }).toXDR("base64");
  const val = StellarSdk.nativeToScVal(5,
    { type: "u32" }).toXDR("base64");
  const base = { value: val, contractId: C,
    txHash: "a".repeat(64), ledger: 5, ledgerClosedAt: null };
  assert.equal(decodeEvent({ ...base, topic: [sym] }).kind, "revoked");
  assert.throws(() => decodeEvent({ ...base, topic: proxyArr(sym) }),
    /malformed event: topic has the wrong shape/);
  assert.throws(() => decodeEvent(
    { ...base, topic: customIter(["junk"], [sym]) }),
    /malformed event: topic has the wrong shape/);
  const id = sparse();
  assert.throws(() => decodeEvent(
    { ...base, topic: [sym], contractId: { _id: id } }),
    /malformed event: contractId has the wrong shape/);
  assert.equal(decodeEvent({ ...base, topic: [sym],
    contractId: { _id: StellarSdk.StrKey.decodeContract(C) } })
    .contractId, C);
  assert.throws(() => buildEventFilters(sparse()),
    /buildEventFilters: contractIds must be a readable array/);
  assert.throws(() => buildEventFilters(C),
    /buildEventFilters: contractIds must be an array/);
  assert.throws(() => buildEventFilters(new Set([C])),
    /buildEventFilters: contractIds must be an array/);
  assert.throws(() => buildEventFilters([C], sparse()),
    /buildEventFilters: tokenContractIds must be a readable array/);
  await assert.rejects(fetchVaultEvents(sparse(),
    { rpcImpl: { getLatestLedger: async () => ({ sequence: 10 }) } }),
    /fetchVaultEvents: contractIds must be a readable array/);
  // Malformed getEvents page: salvaged-partial throw, named.
  const rpcImpl = { getLatestLedger: async () => ({ sequence: 100 }),
    getEvents: async () => ({ events: sparse(), cursor: null }) };
  await assert.rejects(
    fetchVaultEvents([C], { lookbackLedgers: 10, rpcImpl }),
    (e) => /malformed getEvents response: events/.test(e.message)
      && Array.isArray(e.partialEvents));
  // Malformed Horizon page: incomplete coverage, no hang/throw.
  const fetchImpl = async () => ({ ok: true, status: 200,
    json: async () => ({ _embedded: { records: sparse() },
      _links: {} }) });
  const den = await fetchDenials({ agent: G, contractId: C }, null,
    { fetchImpl, maxPages: 1 });
  assert.equal(den.coverage.complete, false);
  assert.match(den.coverage.error, /records have the wrong shape/);
});

test("summarize/indexFleet iterator + proxy shapes refuse", async () => {
  const substituted = customIter([{ kind: "junk" }],
    [{ kind: "spend", amount: 777n }]);
  assert.throws(() => summarizeFleet(
    [{ events: substituted, denials: [] }]),
    /summarizeFleet: vault 1 events must be a readable array/);
  assert.throws(() => summarizeFleet([{ events:
    proxyArr({ kind: "spend", amount: 1n }), denials: [] }]),
    /summarizeFleet: vault 1 events must be a readable array/);
  assert.throws(() => summarizeFleet(
    [{ events: [], denials: sparse() }]),
    /summarizeFleet: vault 1 denials must be a readable array/);
  assert.throws(() => summarizeFleet(sparse()),
    /summarizeFleet: vaults must be a readable array/);
  await assert.rejects(indexFleet(sparse()),
    /indexFleet: registry must be a readable array/);
  await assert.rejects(indexFleet(
    customIter([{ contractId: C, agent: G }], [])),
    /indexFleet: registry must be a readable array/);
});

test("dashboard/report iterator + proxy shapes refuse", () => {
  assert.throws(() => annotateFleet(
    { vaults: customIter([{}], []), totals: {} }),
    /dashboard fleet malformed: vaults must be a readable array/);
  assert.throws(() => annotateFleet(
    { vaults: proxyArr({}), totals: {} }),
    /dashboard fleet malformed: vaults must be a readable array/);
  assert.throws(() => reportToCsv(
    { rows: customIter([{}], []) }),
    /audit report CSV: rows must be a readable array/);
  assert.throws(() => reportToCsv({ rows: proxyArr({}) }),
    /audit report CSV: rows must be a readable array/);
});

test("mcp huge unknown key + checkStrKey huge string bounded",
  async () => {
    const key = "x".repeat(2_000_000);
    const t0 = Date.now();
    const res = await callTool("tollgate_lint",
      { [key]: 1, policy: {} });
    const text = res.content[0].text;
    assert.match(text, /unknown argument/);
    assert.ok(text.length < 1000, `echo bounded: ${text.length}`);
    assert.ok(Date.now() - t0 < 2000, "no quadratic edit distance");
    // Typo suggestion unchanged for plausible keys.
    const typo = await callTool("tollgate_lint",
      { currentLedgr: 1, policy: {} });
    assert.match(typo.content[0].text,
      /unknown argument \\"currentLedgr\\".*did you mean \\"currentLedger\\"/s);
    assert.deepEqual(checkStrKey("A".repeat(1_000_000)),
      { error: "format" });
  });
