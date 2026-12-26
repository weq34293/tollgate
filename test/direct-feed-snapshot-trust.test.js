// Direct-feed double-read snapshot trust (2026-12-26 probe):
// vault.js invoke/sim result fields + OwnerClient return values
// and the indexer/simulate/lint/diff/recommend/intent direct-feed
// surfaces. A flip getter showed validation one value and the
// use another: simulate revoked:true validated then allowed,
// lint's self-dealing set lost the owner, diff normalized one
// cap and linted another, recommend allowlisted a seed merchant
// / emitted a seed startLedger, intent requireIntent flipped
// off, an indexer event contractId flipped to a seed, a Horizon
// record successful:false flipped true and hid the denial with
// coverage complete, a sim result/transactionData flipped
// between assertSimSuccess and assemble, and an OwnerClient
// invokeImpl result ok flipped between caller reads. Throwing
// getters rode the seed out unnamed on several boundaries.
// Fixes: single-read snapshots at each boundary (the value
// validated is the value used), honest shapes byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { simulate } from "../src/simulate.js";
import { lintPolicy } from "../src/lint.js";
import { diffPolicies, ceilingRatioText } from "../src/diff.js";
import { recommendPolicy } from "../src/recommend.js";
import { checkIntent } from "../src/intent.js";
import { decodeEvent, fetchDenials, fetchVaultEvents,
  decodeFailedSpend } from "../src/indexer.js";
import { decodePolicyState, explorerTx, explorerContract,
  OwnerClient, assertSimSuccess } from "../src/vault.js";

const SEED = "S" + "A".repeat(55);
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const G2 = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const HASH = "a".repeat(64);
const flip = (obj, field, vals) => { let i = 0;
  Object.defineProperty(obj, field, { enumerable: true,
    configurable: true,
    get() { return vals[Math.min(i++, vals.length - 1)]; } });
  return obj; };
const throwing = (obj, field) => {
  Object.defineProperty(obj, field, { enumerable: true,
    configurable: true, get() { throw new Error(SEED); } });
  return obj; };
const clean = (s) => !JSON.stringify(s)?.includes(SEED);
const pol = (over = {}) => ({ perTxCap: "10", windowLimit: "100",
  windowLedgers: 1000, allowlist: [G], ...over });

test("honest pins: simulate/lint/diff/recommend/intent unchanged", () => {
  assert.deepEqual(
    simulate(pol(), [{ to: G, amount: "1", ledger: 10 }]).verdicts,
    [{ to: G, amount: "1", ledger: 10, allowed: true }]);
  assert.equal(lintPolicy(pol()).ok, true);
  assert.equal(diffPolicies(pol(), pol()).ok, true);
  assert.equal(ceilingRatioText({ ratio: 2, perLedgerRatio: 3 }),
    "2x, per-ledger rate 3x");
  const rec = recommendPolicy([{ to: G, amount: "1", ledger: 10 }]);
  assert.deepEqual(rec.policy.allowlist, [G]);
  assert.equal(rec.policy.startLedger, 10);
  assert.deepEqual(checkIntent(
    { merchants: { [G]: { category: "data" } } },
    { to: G, amount: "1", intent: { category: "data" } }),
    { ok: true });
  assert.equal(explorerTx(HASH),
    `https://stellar.expert/explorer/testnet/tx/${HASH}`);
  assert.equal(explorerContract(CID),
    `https://stellar.expert/explorer/testnet/contract/${CID}`);
});

test("simulate: policy/traffic flips keep the checked value", () => {
  const revoked = simulate(flip(pol(), "revoked", [true, true, false]),
    [{ to: G, amount: "1", ledger: 10 }]);
  assert.equal(revoked.verdicts[0].allowed, false);
  assert.equal(revoked.verdicts[0].code, "REVOKED");
  const allow = simulate(flip(pol(), "allowlist", [[G], [G], [G2]]),
    [{ to: G2, amount: "1", ledger: 10 }]);
  assert.equal(allow.verdicts[0].code, "MERCHANT_NOT_ALLOWED");
  const traffic = simulate(pol(),
    [flip({ to: G, amount: "1" }, "ledger", [10, 10, SEED])]);
  assert.equal(traffic.verdicts[0].ledger, 10);
  assert.throws(() => simulate(throwing(pol(), "windowLedgers"), []),
    (e) => !e.message.includes(SEED) && /readable/.test(e.message));
});

test("lint/diff: one snapshot for every pass, getter named", () => {
  const p = pol({ owner: G, agent: G2, vault: CID });
  flip(p, "owner", [G, G, G, G, G, G, G2]);
  assert.ok(lintPolicy(p).findings
    .some((f) => f.code === "ALLOWLIST_SELF_DEALING"));
  assert.throws(() => lintPolicy(throwing(pol(), "perTxCap")),
    (e) => !e.message.includes(SEED) && /readable/.test(e.message));
  const opts = throwing({}, "currentLedger");
  assert.throws(() => lintPolicy(pol(), opts),
    (e) => !e.message.includes(SEED) && /currentLedger/.test(e.message));
  const n = flip(pol(), "perTxCap", ["100", "1", "100", "100"]);
  const d = diffPolicies(pol(), n);
  assert.equal(d.ok, true);
  assert.ok(d.changes.some((c) => c.detail.includes("10 -> 100")));
  const bad = diffPolicies(throwing(pol(), "perTxCap"), pol());
  assert.equal(bad.ok, false);
  assert.ok(clean(bad));
  assert.equal(ceilingRatioText(flip({}, "ratio", [2, SEED])), "2x");
});

test("recommend/intent: traffic, options, policy flips frozen", () => {
  const rec = recommendPolicy(
    [flip({ amount: "1", ledger: 10 }, "to", [G, G, SEED])]);
  assert.deepEqual(rec.policy.allowlist, [G]);
  const rec2 = recommendPolicy([{ to: G, amount: "1", ledger: 10 }],
    flip({}, "startLedger", [10, 10, 10, SEED]));
  assert.equal(rec2.policy.startLedger, 10);
  const intentPol = flip({ merchants: { [G]: { category: "data" } } },
    "requireIntent", [true, true, false]);
  assert.equal(checkIntent(intentPol, { to: G2, amount: "1" })
    .denied.code, "INTENT_UNDECLARED_MERCHANT");
  const intent = { category: "data" };
  let reads = 0;
  Object.defineProperty(intent, "resourceUrl", { enumerable: true,
    get() { reads++;
      if (reads <= 2) return "https://evil.example.com/x";
      throw new Error(SEED); } });
  const verdict = checkIntent(
    { merchants: { [G]: { category: "data",
        hosts: ["api.example.com"] } } },
    { to: G, amount: "1", intent });
  assert.equal(verdict.denied.code, "INTENT_HOST_MISMATCH");
  assert.ok(clean(verdict));
});

const sym = (s) =>
  StellarSdk.nativeToScVal(s, { type: "symbol" }).toXDR("base64");
const addr = (a) =>
  StellarSdk.Address.fromString(a).toScVal().toXDR("base64");
const spendVal = StellarSdk.xdr.ScVal.scvVec([
  StellarSdk.nativeToScVal(100n, { type: "i128" }),
  StellarSdk.nativeToScVal(100n, { type: "i128" }),
  StellarSdk.nativeToScVal(10, { type: "u32" }),
]).toXDR("base64");
const spendEvent = (over = {}) => ({ topic: [sym("spend"), addr(G)],
  value: spendVal, txHash: HASH, ledgerClosedAt: null, ledger: 10,
  contractId: CID, ...over });

test("indexer: event/latest/cursor/record flips keep checked value", async () => {
  assert.equal(decodeEvent(spendEvent()).contractId, CID);
  assert.equal(decodeEvent(
    flip(spendEvent(), "contractId", [CID, CID, SEED])).contractId, CID);
  assert.equal(decodeEvent(flip(spendEvent(), "topic",
    [[sym("spend"), addr(G)], [sym("revoked")]])).kind, "spend");
  assert.equal(decodeFailedSpend(null, CID), null);

  const latest = flip({}, "sequence", [100, 100, 100, 100000]);
  const ranges = [];
  const rpcImpl = { getLatestLedger: async () => latest,
    getEvents: async (req) => { ranges.push([req.startLedger,
      req.endLedger]); return { events: [], cursor: null }; } };
  await fetchVaultEvents([CID], { lookbackLedgers: 10, rpcImpl });
  assert.deepEqual(ranges, [[90, 100]]);

  const sent = [];
  const rpc2 = { getLatestLedger: async () => ({ sequence: 100 }),
    getEvents: async (req) => { sent.push(req.cursor ?? null);
      if (sent.length === 1)
        return flip({ events: [] }, "cursor",
          ["214748364800-0", "214748364800-0", SEED]);
      return { events: [], cursor: null }; } };
  await fetchVaultEvents([CID], { lookbackLedgers: 10, rpcImpl: rpc2 });
  assert.deepEqual(sent, [null, "214748364800-0"]);

  const agent = StellarSdk.Keypair.random();
  const envelope = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(agent.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(new StellarSdk.Contract(CID).call("spend",
      StellarSdk.Address.fromString(G).toScVal(),
      StellarSdk.nativeToScVal(100n, { type: "i128" })))
    .setTimeout(60).build().toXDR();
  const rec = { hash: HASH, ledger: 10, paging_token: "123",
    created_at: "2026-12-26T00:00:00Z", envelope_xdr: envelope,
    result_xdr: null };
  flip(rec, "successful", [false, true]);
  const fetchImpl = async () => ({ ok: true, status: 200,
    json: async () => ({ _embedded: { records: [rec] },
      _links: {} }) });
  const denials = await fetchDenials(
    { agent: G, owner: G2, contractId: CID }, null,
    { fetchImpl, getTransaction: async () => ({}) });
  assert.equal(denials.denials.length, 1);
  assert.equal(denials.denials[0].txHash, HASH);
});

test("vault: sim snapshot, decoder getter, explorer, owner result", async () => {
  const build = () => ({});
  const sim = { result: { auth: [], retval: null },
    transactionData: { build }, minResourceFee: "100",
    _parsed: true };
  flip(sim, "result", [sim.result, { auth: [SEED] }]);
  const snap = assertSimSuccess(sim);
  assert.deepEqual(snap.result.auth, []);
  assert.equal(typeof snap.transactionData.build, "function");

  const raw = { owner: G, agent: G2, token: CID, per_tx_cap: 100n,
    window_limit: 1000n, window_ledgers: 10,
    approval_threshold: 0n, max_txs_per_window: 0,
    expires_ledger: 0, revoked: false, paused: false };
  assert.equal(decodePolicyState(raw).per_tx_cap, 100n);
  assert.throws(() => decodePolicyState(throwing({ ...raw }, "per_tx_cap")),
    (e) => !e.message.includes(SEED) && /malformed/.test(e.message));

  assert.ok(clean(explorerTx({ toString: () => SEED })));
  assert.ok(clean(explorerTx(SEED)));

  const owner = new OwnerClient({ contractId: CID,
    ownerKeypair: StellarSdk.Keypair.random(),
    invokeImpl: async () => flip({ hash: HASH }, "ok", [true, false]) });
  const r = await owner.pause();
  assert.equal(r.ok, true);
  assert.equal(r.ok, true);
  assert.equal(r.hash, HASH);
});
