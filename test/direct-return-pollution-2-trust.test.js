// Direct-return prototype-pollution trust, second sweep
// (2026-12-27 probe): the first sweep guarded simulate /
// recommend / intent / vault / dashboard / notify returns; the
// ttl report tree (OwnerClient checkTtl/maintainTtl ride it),
// deploy-vault, x402-auth, indexer and report returns still
// stringified through an Object.prototype.toJSON polluted
// before OR after construction, OWNER_EVENTS/APPROVAL_EVENTS
// were caller-mutable into decodeEvent/summarizeFleet/report
// classification, and buildDeployPlan's internal
// JSON.stringify(allowlist) sent the polluted shape into the
// set_allowlist argv under pre-existing pollution. SDK XDR
// identity values (ledger keys, the x402 entry), a Buffer
// wasmHash and injected-fetcher identity objects stay the
// caller's — pinned below as the honest bound; ttlReportJson
// is the guarded JSON view of a TTL report.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  assessTtl, summarizeTtl, parseInstanceEntry, checkVaultTtl,
  maintainVaultTtl, extendDueEntries, restoreArchivedEntries,
  ttlReportJson, instanceLedgerKey, codeLedgerKey,
  merchantWindowLedgerKey, tokenBalanceLedgerKey,
} from "../src/ttl.js";
import { OwnerClient } from "../src/vault.js";
import { buildDeployPlan, renderDeployScript, runDeployPlan,
  parseDeployArgs } from "../src/deploy-vault.js";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";
import {
  OWNER_EVENTS, APPROVAL_EVENTS, decodeEvent, buildEventFilters,
  segmentRanges, fetchVaultEvents, decodeFailedSpend, fetchDenials,
  fetchVaultState, summarizeFleet, indexFleet,
} from "../src/indexer.js";
import { buildAuditReport, parseReportArgs } from "../src/report.js";

const G = StellarSdk.Keypair.random().publicKey();
const G2 = StellarSdk.Keypair.random().publicKey();
const C = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const LATEST = 6_300_000;
const keyId = (k) => k.toXDR("base64");

// JSON.stringify semantics without the BigInt-slot bound: a
// plain/array node's toJSON is consulted through the prototype
// chain exactly once (as the spec does), BigInt slots render
// as tagged strings, volatile hash/indexedAt values normalize,
// and non-plain values (XDR, Buffer, Set) go through the real
// JSON.stringify so their own toJSON shape is what is measured.
const ser = (v, skip = false) => {
  if (typeof v === "bigint") return JSON.stringify(`bigint:${v}`);
  if (typeof v === "function" || typeof v === "symbol"
      || v === undefined) return "undefined";
  if (v && typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) || proto === Object.prototype
        || proto === null) {
      if (!skip && typeof v.toJSON === "function")
        return ser(v.toJSON(), true);
      if (Array.isArray(v)) return `[${v.map((x) => ser(x)).join(",")}]`;
      return `{${Object.keys(v).map((k) =>
        `${JSON.stringify(k)}:${k === "hash" || k === "indexedAt"
          ? '"VOLATILE"' : ser(v[k])}`).join(",")}}`;
    }
  }
  return JSON.stringify(v) ?? "undefined";
};
function polluted(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return fn(); } finally { delete Object.prototype.toJSON; }
}
async function pollutedAsync(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return await fn(); }
  finally { delete Object.prototype.toJSON; }
}
function guarded(name, build) {
  const clean = ser(build());
  const v = build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(polluted(() => ser(build())), clean,
    `${name} pre-existing pollution`);
}
async function guardedAsync(name, build) {
  const clean = ser(await build());
  const v = await build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(await pollutedAsync(async () => ser(await build())),
    clean, `${name} pre-existing pollution`);
}
const shadowed = (v, name) => {
  const d = Object.getOwnPropertyDescriptor(v, "toJSON");
  assert.ok(d && d.value === undefined && !d.enumerable,
    `${name} carries the toJSON shadow`);
};

// ---- ttl fixtures -----------------------------------------------------------
const wasmHash = Buffer.alloc(32, 7);
const instanceVal = () => ({
  executable: { type: "contractExecutableWasm", value: wasmHash },
  storage: [
    { key: StellarSdk.xdr.ScVal.scvVec(
        [StellarSdk.xdr.ScVal.scvSymbol("Allowlist")]),
      val: StellarSdk.nativeToScVal(
        [StellarSdk.Address.fromString(G)], { type: "address" }) },
    { key: StellarSdk.xdr.ScVal.scvVec(
        [StellarSdk.xdr.ScVal.scvSymbol("Policy")]),
      val: StellarSdk.nativeToScVal({ token: TOKEN }) },
  ],
});
class MockRpc {
  constructor(due = false) {
    this.live = new Map([
      [keyId(instanceLedgerKey(C)), LATEST + (due ? 1000 : 400_000)],
      [keyId(codeLedgerKey(wasmHash)), LATEST + 400_000],
      [keyId(merchantWindowLedgerKey(C, G)), LATEST + 400_000],
      [keyId(tokenBalanceLedgerKey(TOKEN, C)), LATEST + 400_000],
    ]);
    this.seq = 0;
  }
  async getLedgerEntries(...keys) {
    const entries = [];
    for (const key of keys) {
      const id = keyId(key);
      if (!this.live.has(id)) continue;
      entries.push({ key, liveUntilLedgerSeq: this.live.get(id),
        val: id === keyId(instanceLedgerKey(C))
          ? { contractData: { val: { instance: instanceVal() } } }
          : { contractData: { val: StellarSdk.xdr.ScVal.scvVoid() } } });
    }
    return { entries, latestLedger: LATEST };
  }
  async getAccount(pub) {
    return new StellarSdk.Account(pub, String(++this.seq));
  }
  async simulateTransaction(tx) {
    const fp = tx.toEnvelope().value.tx.ext.value.resources.footprint;
    return { _parsed: true, minResourceFee: "1000",
      result: { auth: [] },
      transactionData: new StellarSdk.SorobanDataBuilder()
        .setReadOnly(fp.readOnly).setReadWrite(fp.readWrite)
        .setResourceFee(1000) };
  }
  async sendTransaction(tx) {
    const op = tx.operations[0];
    const fp = tx.toEnvelope().value.tx.ext.value.resources.footprint;
    if (op.type === "extendFootprintTtl")
      for (const k of fp.readOnly)
        this.live.set(keyId(k), LATEST + op.extendTo);
    if (op.type === "restoreFootprint")
      for (const k of fp.readWrite) this.live.set(keyId(k), LATEST + 1000);
    return { status: "PENDING", hash: "0".repeat(64) };
  }
  async getTransaction() { return { status: "SUCCESS", ledger: LATEST + 1 }; }
}
const owner = StellarSdk.Keypair.random();

test("ttl sync returns guarded; XDR/Buffer identity bounded", () => {
  const assessed = () => assessTtl([
    { kind: "instance", label: "i", liveUntilLedgerSeq: LATEST + 100 },
    { kind: "merchantCap", label: "c", merchant: G,
      liveUntilLedgerSeq: null },
  ], { latestLedger: LATEST, thresholdLedgers: 100 });
  guarded("assessTtl", assessed);
  guarded("assessTtl[0]", () => assessed()[0]);
  guarded("summarizeTtl", () => summarizeTtl(assessed()));
  guarded("parseInstanceEntry absent", () => parseInstanceEntry(null));
  guarded("parseInstanceEntry problems",
    () => parseInstanceEntry({ val: {} }).problems);
  guarded("parseInstanceEntry problems[0]",
    () => parseInstanceEntry({ val: {} }).problems[0]);
  const full = parseInstanceEntry(
    { val: { contractData: { val: { instance: instanceVal() } } } });
  shadowed(full, "parseInstanceEntry");
  guarded("parseInstanceEntry merchants", () => full.merchants);
  // Bound: wasmHash is the RPC entry's own Uint8Array identity;
  // its Buffer toJSON tree is not ours to shadow (doing so
  // would rewrite its honest JSON shape).
  assert.equal(full.wasmHash, wasmHash);
  assert.equal(polluted(() => JSON.stringify(full.wasmHash)),
    JSON.stringify({ type: "Buffer", data: { evil: 1 } }));
  // Bound: a caller-supplied ledgerKey rides assessTtl by
  // identity (XDR object; ttlReportJson drops it).
  const key = instanceLedgerKey(C);
  const withKey = assessTtl([{ kind: "instance", label: "i",
    liveUntilLedgerSeq: LATEST + 100, ledgerKey: key }],
    { latestLedger: LATEST, thresholdLedgers: 100 });
  assert.equal(withKey[0].ledgerKey, key);
  shadowed(withKey, "assessTtl with ledgerKey");
  shadowed(withKey[0], "assessTtl entry with ledgerKey");
  assert.equal(polluted(() => JSON.stringify(key)),
    JSON.stringify({ contract_data: { evil: 1 } }));
});

test("ttl async report tree guarded (check/maintain/extend/restore/OwnerClient)", async () => {
  const check = () => checkVaultTtl({ contractId: C, rpcImpl: new MockRpc() });
  // entries carry XDR ledgerKeys (bound above), so the plain
  // nodes are asserted via their shadows + the JSON view.
  const report = await check();
  for (const [v, n] of [[report, "check"], [report.discovered, "discovered"],
      [report.discovered.merchants, "merchants"],
      [report.discovered.problems, "problems"],
      [report.discoveryProblems, "discoveryProblems"],
      [report.entryProblems, "entryProblems"],
      [report.entries, "entries"], [report.entries[0], "entry"],
      [report.summary, "summary"],
      [report.summary.discoveryProblems, "summary problems"]])
    shadowed(v, n);
  await guardedAsync("ttlReportJson(check)",
    async () => ttlReportJson(await check()));
  const dueReport = () => ({ extendToLedgers: 518_400, entries: [
    { kind: "instance", label: "i", status: "due",
      ledgerKey: instanceLedgerKey(C) }] });
  const archReport = () => ({ extendToLedgers: 518_400, entries: [
    { kind: "instance", label: "i", status: "archived-or-absent",
      ledgerKey: instanceLedgerKey(C) }] });
  await guardedAsync("extendDueEntries", () => extendDueEntries(
    dueReport(), { signerKeypair: owner, rpcImpl: new MockRpc(),
      sleepImpl: async () => {} }));
  await guardedAsync("restoreArchivedEntries", () =>
    restoreArchivedEntries(archReport(),
      { signerKeypair: owner, rpcImpl: new MockRpc(),
        sleepImpl: async () => {} }));
  const maintain = (due) => maintainVaultTtl({ contractId: C,
    signerKeypair: owner, rpcImpl: new MockRpc(due),
    sleepImpl: async () => {} });
  const m = await maintain(true);
  for (const [v, n] of [[m, "maintain"], [m.restored, "restored"],
      [m.extended, "extended"], [m.extended[0], "extended tx"],
      [m.extended[0].entries, "extended labels"],
      [m.restoreFailures, "restoreFailures"],
      [m.before, "before"], [m.after, "after"]])
    shadowed(v, n);
  await guardedAsync("ttlReportJson(maintain)",
    async () => ttlReportJson(await maintain(true)));
  const client = () => new OwnerClient(
    { contractId: C, ownerKeypair: owner, rpcImpl: new MockRpc() });
  shadowed(await client().checkTtl(), "OwnerClient.checkTtl");
  shadowed(await client().maintainTtl({ sleepImpl: async () => {} }),
    "OwnerClient.maintainTtl");
});

test("deploy-vault returns guarded; internal allowlist argv clean", async () => {
  const policy = { perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
    maxTxsPerWindow: 20, approvalThreshold: "1", allowlist: [G2],
    merchantCaps: { [G2]: "1.5" }, owner: G,
    agent: StellarSdk.Keypair.random().publicKey() };
  const opts = { token: TOKEN, source: "my-owner", fund: "20" };
  const plan = () => buildDeployPlan(policy, opts);
  guarded("buildDeployPlan", plan);
  guarded("buildDeployPlan.commands", () => plan().commands);
  guarded("buildDeployPlan.commands[0]", () => plan().commands[0]);
  guarded("buildDeployPlan.commands[0].argv",
    () => plan().commands[0].argv);
  guarded("buildDeployPlan.warnings", () => plan().warnings);
  // Internal computation: the set_allowlist argv is a JSON
  // string built inside buildDeployPlan; pre-existing
  // pollution must not rewrite it.
  const script = renderDeployScript(plan());
  assert.equal(polluted(() => renderDeployScript(plan())), script);
  assert.match(script, /--merchants '\["G/);
  await guardedAsync("runDeployPlan", () => runDeployPlan(plan(),
    async (a) => a.includes("deploy") ? C : ""));
  guarded("parseDeployArgs", () => parseDeployArgs(
    ["p.json", "--token", TOKEN, "--source", "me", "--execute"]));
});

test("x402-auth wrapper guarded; entry XDR identity bounded", () => {
  const kp = StellarSdk.Keypair.random();
  const build = () => buildNativeX402AuthEntry({ vaultId: C, tokenId: TOKEN,
    to: G, amountStroops: 2_500_000n, agentKeypair: kp,
    signatureExpirationLedger: 123_456, nonce: 42n });
  const built = build();
  shadowed(built, "buildNativeX402AuthEntry");
  assert.equal(polluted(() => build().entryXdrBase64),
    built.entryXdrBase64);
  assert.equal(polluted(() => build().payloadHashHex),
    built.payloadHashHex);
  // Bound: entry is an SDK XDR object whose own toJSON tree
  // rides realm pollution; entryXdrBase64 is the wire form.
  assert.equal(polluted(() => JSON.stringify(built.entry)),
    JSON.stringify({ credentials: { evil: 1 },
      root_invocation: { evil: 1 } }));
});

const spendEv = () => ({ contractId: C,
  topic: [StellarSdk.nativeToScVal("spend", { type: "symbol" }),
    StellarSdk.Address.fromString(G).toScVal()]
    .map((v) => v.toXDR("base64")),
  value: StellarSdk.nativeToScVal([15_000_000n, 15_000_000n, 6224345],
    { type: ["i128", "i128", "u32"] }).toXDR("base64"),
  ledger: 6224345, txHash: "ab".repeat(32),
  ledgerClosedAt: "2026-12-13T00:00:00Z" });
const ownerEv = () => ({ contractId: C,
  topic: [StellarSdk.nativeToScVal("limits", { type: "symbol" })]
    .map((v) => v.toXDR("base64")),
  value: StellarSdk.nativeToScVal([10n, 20n, 3, 99, 5n, 6224400],
    { type: ["i128", "i128", "u32", "u32", "i128", "u32"] })
    .toXDR("base64"),
  ledger: 6224400, txHash: "cd".repeat(32),
  ledgerClosedAt: "2026-12-13T00:00:00Z" });

test("indexer static sets read-only; sync decoders guarded", () => {
  for (const [set, member] of [[OWNER_EVENTS, "paused"],
      [APPROVAL_EVENTS, "requested"]]) {
    assert.ok(set instanceof Set);
    assert.ok(set.has(member));
    assert.throws(() => set.add("evil"), TypeError);
    assert.throws(() => set.delete(member), TypeError);
    assert.throws(() => set.clear(), TypeError);
    assert.ok(set.has(member) && !set.has("evil"));
    assert.equal(polluted(() => JSON.stringify(set)), "{}");
  }
  guarded("decodeEvent spend", () => decodeEvent(spendEv()));
  guarded("decodeEvent owner", () => decodeEvent(ownerEv()));
  guarded("decodeEvent owner limits",
    () => decodeEvent(ownerEv()).limits);
  guarded("decodeEvent owner data", () => decodeEvent(ownerEv()).data);
  guarded("buildEventFilters", () => buildEventFilters([C], [TOKEN]));
  guarded("buildEventFilters[0]", () => buildEventFilters([C], [TOKEN])[0]);
  guarded("buildEventFilters topics",
    () => buildEventFilters([C], [TOKEN])[1].topics);
  guarded("segmentRanges", () => segmentRanges(1, 12_000));
  guarded("segmentRanges[0]", () => segmentRanges(1, 12_000)[0]);
  const kp = StellarSdk.Keypair.random();
  const failTx = (method, args) => new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(kp.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(new StellarSdk.Contract(C).call(method, ...args))
    .setTimeout(60).build().toXDR();
  guarded("decodeFailedSpend spend", () => decodeFailedSpend(
    { envelopeXdr: failTx("spend",
        [StellarSdk.Address.fromString(G).toScVal(),
         StellarSdk.nativeToScVal(30_000_000n, { type: "i128" })]),
      resultXdr: "Error(Contract, #5)" }, C));
  const limitsArgs = [10n, 20n, 3, 99, 5n].map((v, i) =>
    StellarSdk.nativeToScVal(v, { type: i < 2 || i === 4 ? "i128" : "u32" }));
  guarded("decodeFailedSpend update_limits", () => decodeFailedSpend(
    { envelopeXdr: failTx("update_limits", limitsArgs),
      resultXdr: null }, C));
  guarded("decodeFailedSpend limits", () => decodeFailedSpend(
    { envelopeXdr: failTx("update_limits", limitsArgs),
      resultXdr: null }, C).limits);
});

test("indexer async returns guarded; replay reason identity bounded", async () => {
  const kp = StellarSdk.Keypair.random();
  const evRpc = (fail = false) => ({
    async getLatestLedger() { return { sequence: 6225000 }; },
    async getEvents() {
      if (fail) throw new Error("boom");
      return { events: [spendEv()], cursor: null };
    },
  });
  await guardedAsync("fetchVaultEvents", () => fetchVaultEvents([C],
    { lookbackLedgers: 1000, rpcImpl: evRpc() }));
  let err;
  try {
    await fetchVaultEvents([C], { lookbackLedgers: 1000, rpcImpl: evRpc(true) });
  } catch (e) { err = e; }
  shadowed(err.partialEvents, "err.partialEvents");
  assert.equal(polluted(() => ser(err.partialEvents)), "[]");

  const failTx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(kp.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(new StellarSdk.Contract(C).call("spend",
      StellarSdk.Address.fromString(G).toScVal(),
      StellarSdk.nativeToScVal(30_000_000n, { type: "i128" })))
    .setTimeout(60).build().toXDR();
  const denFetch = async () => ({ ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { successful: false, hash: "ef".repeat(32), ledger: 6224500,
        created_at: "2026-12-13T00:00:00Z", envelope_xdr: failTx,
        result_xdr: "Error(Contract, #5)" }] }, _links: {} }) });
  const denials = () => fetchDenials(
    { agent: kp.publicKey(), owner: G2, contractId: C }, null,
    { fetchImpl: denFetch });
  await guardedAsync("fetchDenials", denials);
  await guardedAsync("fetchDenials.denials",
    async () => (await denials()).denials);
  await guardedAsync("fetchDenials.denials[0].reason",
    async () => (await denials()).denials[0].reason);
  await guardedAsync("fetchDenials.coverage",
    async () => (await denials()).coverage);
  // Bound: a replay checkSpend's denied object rides by
  // identity (caller-owned), like a gate result.
  const replayDenied = { errorCode: 5, code: "PER_TX_CAP_EXCEEDED" };
  const replayFetch = async () => ({ ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { successful: false, hash: "ef".repeat(32), ledger: 6224500,
        created_at: "2026-12-13T00:00:00Z", envelope_xdr: failTx,
        result_xdr: null }] }, _links: {} }) });
  const replayed = await fetchDenials(
    { agent: kp.publicKey(), owner: G2, contractId: C },
    async () => ({ denied: replayDenied }),
    { fetchImpl: replayFetch,
      rpcImpl: { async getTransaction() { throw new Error("gone"); } } });
  assert.equal(replayed.denials[0].reason, replayDenied);
  shadowed(replayed, "fetchDenials replay");
  shadowed(replayed.denials[0], "fetchDenials replay denial");

  const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o)
    .map(([k, v]) => new StellarSdk.xdr.ScMapEntry(
      { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
  const stateRpc = {
    getAccount: async (a) => new StellarSdk.Account(a, "0"),
    simulateTransaction: async (tx) => {
      const fn = Buffer.from(tx.operations[0].func.invokeContract
        .functionName.bytes).toString();
      const ok = (v) => ({ result: { retval: v } });
      if (fn === "get_policy") return ok(scMap({
        per_tx_cap: StellarSdk.nativeToScVal(10n, { type: "i128" }),
        window_limit: StellarSdk.nativeToScVal(100n, { type: "i128" }),
        window_ledgers: StellarSdk.nativeToScVal(100, { type: "u32" }),
        approval_threshold: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        revoked: StellarSdk.nativeToScVal(false, { type: "bool" }) }));
      if (fn === "window_state") return ok(scMap({
        spent: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        effective_spent: StellarSdk.nativeToScVal(0n, { type: "i128" }),
        tx_count: StellarSdk.nativeToScVal(0, { type: "u32" }) }));
      if (fn === "vault_balance")
        return ok(StellarSdk.nativeToScVal(7n, { type: "i128" }));
      if (fn === "get_allowlist")
        return { result: { retval: StellarSdk.nativeToScVal([G]) } };
      if (fn === "get_pending") return ok(StellarSdk.xdr.ScVal.scvVec([]));
      if (fn === "get_merchant_cap")
        return ok(StellarSdk.nativeToScVal(50n, { type: "i128" }));
      if (fn === "merchant_window_state") return ok(scMap({
        spent: StellarSdk.nativeToScVal(0n, { type: "i128" }) }));
      return ok(StellarSdk.nativeToScVal(0, { type: "u32" }));
    },
  };
  const vstate = () => fetchVaultState(
    { contractId: C, agent: kp.publicKey(), rpcImpl: stateRpc });
  await guardedAsync("fetchVaultState", vstate);
  await guardedAsync("fetchVaultState.merchantCaps",
    async () => (await vstate()).merchantCaps);
  await guardedAsync("fetchVaultState.merchantWindows",
    async () => (await vstate()).merchantWindows);
});

test("summarizeFleet/indexFleet self-built nodes guarded", async () => {
  const vaults = () => [{ name: "a", contractId: C, asset: "XLM",
    events: [{ kind: "spend", amount: 15_000_000n }],
    denials: [{ via: "spend" }],
    state: { policy: { window_limit: 50_000_000n, revoked: false },
      window: { spent: 20_000_000n }, pending: [] },
    denialsCoverage: { complete: true } }];
  guarded("summarizeFleet", () => summarizeFleet(vaults()));
  guarded("summarizeFleet.spentByAsset",
    () => summarizeFleet(vaults()).spentByAsset);
  const vs = vaults();
  summarizeFleet(vs);
  shadowed(vs[0].approvalCounts, "vault.approvalCounts");
  assert.equal(polluted(() => ser(vs[0].approvalCounts)),
    ser({ requested: 0, approved: 0, rejected: 0 }));

  const kp = StellarSdk.Keypair.random();
  const stateObj = { policy: { owner: G2, token: TOKEN,
      window_limit: 100n, revoked: false },
    window: { spent: 0n }, pending: [] };
  const fleet = () => indexFleet(
    [{ name: "v", contractId: C, agent: kp.publicKey(), asset: "XLM" }], {
      fetchState: async () => stateObj,
      fetchEvents: async () => [decodeEvent(spendEv())],
      fetchDenialsImpl: async () => ({ denials: [], coverage: {
        complete: true, pagesFetched: 1, truncated: false,
        error: null } }),
    });
  const f = await fleet();
  // Bound: injected fetchers' state/denials/coverage ride by
  // identity; every node indexFleet itself builds is shadowed.
  assert.equal(f.vaults[0].state, stateObj);
  for (const [v, n] of [[f, "indexFleet"], [f.vaults, "vaults"],
      [f.vaults[0], "vault"], [f.vaults[0].events, "events"],
      [f.vaults[0].approvalCounts, "approvalCounts"],
      [f.totals, "totals"], [f.totals.spentByAsset, "spentByAsset"],
      [f.coverage, "coverage"]])
    shadowed(v, n);
  await guardedAsync("indexFleet.totals", async () => (await fleet()).totals);
  await guardedAsync("indexFleet.coverage",
    async () => (await fleet()).coverage);
  await guardedAsync("indexFleet.vaults[0].events",
    async () => (await fleet()).vaults[0].events);
});

test("report parseReportArgs guarded; audit report stays guarded", () => {
  guarded("parseReportArgs",
    () => parseReportArgs(["--format", "csv", "--out", "x.csv"]));
  const fleetIn = () => ({ indexedAt: "2026-12-18T12:00:00.000Z",
    vaults: [{ name: "v", contractId: C, agent: G, asset: "XLM",
      events: [{ kind: "spend", to: G2, amount: 15_000_000n, ledger: 100,
        txHash: "a".repeat(64), at: "2026-12-18T10:00:00Z" }],
      denials: [] }] });
  guarded("buildAuditReport", () => buildAuditReport(fleetIn()));
});
