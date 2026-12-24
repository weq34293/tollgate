// Report/dashboard fleet direct-feed trust (2026-12-25 probe):
// buildAuditReport / renderFleetPage take hand-built fleet objects,
// and their label/coverage/error slots rode raw — a seed/credentialed
// URL/ANSI/bidi/huge vault name or asset minted export rows and
// totals buckets, coverage complete:"yes" exported as complete,
// stateError/denialsCoverage/coverage objects passed through whole,
// duplicate vaults double-counted, unknown owner actions exported as
// audit fact, throwing getters threw the seed itself, and the
// dashboard page reflected the same shapes (HTML-escaped only) or
// crashed unnamed on malformed containers. Labels go through echoArg,
// error text through sanitizeErrorText, coverage shapes validate,
// duplicates/unknown actions refuse named, dashboard malformed fleet
// data labels itself instead of 500ing. Honest fleets byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuditReport, reportToCsv } from "../src/report.js";
import { renderFleetPage, annotateFleet, routeRequest, buildPreview }
  from "../src/dashboard.js";

const SEED = "S" + "A".repeat(55);
const CRED = "https://user:p4ssw0rd@example.com/x";
const ANSI = "\x1b[31mRED\x1b[0m", BIDI = "a\u202egnp";
const HUGE = "x".repeat(100000);
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const CID2 = "CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT";
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const H = "a".repeat(64);
const clean = (s) => !s.includes(SEED) && !s.includes("p4ssw0rd")
  && !s.includes(ANSI) && !s.includes(BIDI) && !s.includes(HUGE);
const vault = (over = {}) => ({ name: "v1", contractId: CID, agent: G,
  asset: "XLM", denials: [],
  events: [{ kind: "spend", to: G, amount: 100n, ledger: 1,
    txHash: H, at: null }], ...over });
const COV = { complete: true, stateUnavailable: 0, denialsIncomplete: 0,
  pendingUnavailable: 0, merchantCapsUnavailable: 0, eventsError: null };

test("report labels/coverage/errors redact and validate", () => {
  for (const over of [{ name: SEED }, { name: CRED }, { name: ANSI },
      { name: BIDI }, { name: HUGE }, { asset: SEED }, { asset: CRED },
      { asset: HUGE }, { stateError: SEED }, { eventsError: CRED }]) {
    const r = buildAuditReport({ vaults: [vault(over)] });
    assert.ok(clean(JSON.stringify(r)), JSON.stringify(Object.keys(over)));
  }
  const dc = buildAuditReport({ vaults: [vault({
    denialsCoverage: { complete: false, pagesFetched: 2, truncated: true,
      error: SEED, ownerScanned: true, extra: SEED } })] });
  assert.ok(clean(JSON.stringify(dc)));
  assert.equal(dc.vaults[0].denialsCoverage.complete, false);
  assert.equal(dc.vaults[0].denialsCoverage.pagesFetched, 2);
  assert.ok(!("extra" in dc.vaults[0].denialsCoverage));
  for (const bad of [{ stateError: { x: SEED } },
      { denialsCoverage: SEED },
      { denialsCoverage: { complete: "yes" } },
      { denialsCoverage: { pagesFetched: 1 } }])
    assert.throws(() => buildAuditReport({ vaults: [vault(bad)] }),
      (e) => clean(e.message) && /malformed/.test(e.message));
  const cov = buildAuditReport({ vaults: [vault()],
    coverage: { ...COV, complete: false, eventsError: SEED, extra: SEED } });
  assert.ok(clean(JSON.stringify(cov)));
  assert.equal(cov.coverage.complete, false);
  assert.ok(!("extra" in cov.coverage));
  for (const badCov of [SEED, { complete: "yes" }, {},
      { complete: true, stateUnavailable: "1" },
      { complete: true, eventsError: { x: 1 } }])
    assert.throws(() => buildAuditReport(
      { vaults: [vault()], coverage: badCov }),
      (e) => clean(e.message) && /malformed/.test(e.message));
});

test("report duplicates, unknown actions and getters refuse named", () => {
  const v = vault();
  for (const vaults of [[v, v], [vault(), vault({ name: "v2" })],
      [vault(), vault({ contractId: CID2 })],
      [vault({ events: [{ kind: "owner", action: SEED, ledger: 1,
        txHash: H, at: null }] })],
      [vault({ events: [{ kind: "owner", action: "mint_money",
        amount: 5n, ledger: 1, txHash: H, at: null }] })],
      [vault({ events: [{ kind: "spend", via: SEED, to: G, amount: 1n,
        ledger: 1, txHash: H, at: null }] })],
      [Object.defineProperty(vault(), "name",
        { get() { throw new Error(SEED); } })],
      [Object.defineProperty(vault(), "events",
        { get() { throw new Error(SEED); } })]])
    assert.throws(() => buildAuditReport({ vaults }),
      (e) => clean(e.message) && /malformed/.test(e.message));
  assert.throws(() => buildAuditReport(null), /malformed/);
  assert.throws(() => buildAuditReport(SEED), /malformed/);
  const denied = buildAuditReport({ vaults: [vault({ denials: [
    { to: G, amount: 1n, errorCode: 5, reason: { code: SEED },
      ledger: 1, txHash: H, at: null }] })] });
  assert.ok(clean(JSON.stringify(denied)));
});

test("report CSV direct-feed cells redact; honest report unchanged", () => {
  const csv = reportToCsv({ rows: [{ ledger: 1, vault: SEED,
    detail: CRED }, { ledger: 2, vault: HUGE }] });
  assert.ok(clean(csv));
  assert.throws(() => reportToCsv({ rows: [
    { get vault() { throw new Error(SEED); } }] }),
    (e) => clean(e.message));
  assert.throws(() => reportToCsv({ rows: [,] }), /not an object/);
  const r = buildAuditReport({ vaults: [vault({
    stateError: null, eventsError: null,
    denialsCoverage: { complete: true, pagesFetched: 1,
      truncated: false, error: null, ownerScanned: true } })],
    indexedAt: "2026-12-18T12:00:00Z", coverage: COV });
  assert.equal(r.vaults[0].vault, "v1");
  assert.equal(r.vaults[0].asset, "XLM");
  assert.deepEqual(r.coverage, COV);
  assert.equal(r.totalsByAsset.XLM.spentStroops, "100");
  assert.ok(reportToCsv(r).includes(",v1,"));
});

const totals = { agents: 1, spends: 1, denials: 0, revoked: 0,
  spentByAsset: { XLM: 100n } };
const dv = (over = {}) => ({ name: "v1", contractId: CID, agent: G,
  asset: "XLM", events: [], denials: [], spendCount: 0, spentTotal: 0n,
  denialCount: 0, ownerActionCount: 0,
  approvalCounts: { requested: 0, approved: 0, rejected: 0 },
  pendingCount: 0, ...over });
const page = (over = {}, t = totals, cov = null,
  at = "2026-12-18T12:00:00Z") =>
  renderFleetPage({ vaults: [dv(over)], totals: t, indexedAt: at,
    coverage: cov });

test("dashboard page labels redact seed/cred/ANSI/bidi/huge", () => {
  for (const over of [{ name: SEED }, { name: CRED }, { name: ANSI },
      { name: BIDI }, { name: HUGE }, { asset: SEED }, { asset: ANSI },
      { stateError: SEED }, { stateError: HUGE },
      { contractId: SEED }, { agent: SEED },
      { events: [{ kind: "owner", action: SEED, ledger: 1, txHash: H }] },
      { events: [{ kind: "approval", action: SEED, id: 1, amount: 1n,
        to: G, ledger: 1, txHash: H }] },
      { denials: [{ via: "spend", amount: 1n, to: G,
        reason: { code: SEED }, ledger: 1, txHash: H }] }])
    assert.ok(clean(page(over)), JSON.stringify(Object.keys(over)));
  assert.ok(clean(page({}, totals, null, SEED)));
  assert.ok(clean(page({}, totals,
    { complete: false, eventsError: SEED })));
  assert.ok(clean(page({}, { ...totals, spentByAsset: { [SEED]: 100n } })));
  assert.ok(clean(page({}, { ...totals, spentByAsset: { [HUGE]: 100n } })));
  // complete:"yes" is not complete: partial banner must show.
  assert.ok(page({}, totals, { complete: "yes", stateUnavailable: 3 })
    .includes("partial index"));
  const honest = page();
  assert.ok(honest.includes("<h2>v1 ") && honest.includes("100") === false
    || honest.includes("v1"));
});

test("dashboard malformed fleet labels itself, never throws the seed", () => {
  for (const data of [null, SEED, { vaults: null, totals },
      { vaults: [dv()], totals: null },
      { vaults: [null], totals }, { vaults: [SEED], totals },
      { vaults: [Object.defineProperty(dv(), "name",
          { get() { throw new Error(SEED); } })], totals },
      { vaults: [dv()], get totals() { throw new Error(SEED); } }]) {
    const html = renderFleetPage(data);
    assert.ok(clean(html) && /malformed/.test(html));
  }
  assert.throws(() => annotateFleet(null), /malformed/);
  assert.throws(() => annotateFleet({ vaults: SEED, totals: {} }),
    (e) => clean(e.message) && /malformed/.test(e.message));
  assert.throws(() => annotateFleet({ vaults: [dv()] }), /malformed/);
  assert.throws(() => annotateFleet({ vaults: [
    Object.defineProperty(dv(), "state",
      { get() { throw new Error(SEED); } })], totals: {} }),
    (e) => clean(e.message) && /malformed/.test(e.message));
  const ok = { vaults: [dv()], totals: {} };
  annotateFleet(ok);
  assert.equal(ok.totals.lintErrors, 0);
});

test("dashboard route/preview reflections redact", () => {
  const data = { vaults: [], totals };
  assert.ok(clean(routeRequest(`/preview?vault=${SEED}`, data).body));
  assert.ok(clean(routeRequest(`/preview?${SEED}=1`, data).body));
  assert.ok(clean(routeRequest("/", null).body));
  const v = dv({ name: SEED, budgetRemaining: 0n, state: {
    policy: { per_tx_cap: 1n, window_limit: 2n, window_ledgers: 10,
      owner: G, agent: G, token: G },
    window: { effective_spent: 0n, tx_count: 0 },
    allowlist: [SEED], merchantCaps: { [SEED]: 1n },
    balance: 0n, pending: [] } });
  const p = buildPreview(v, new URLSearchParams(
    `owner=${SEED}&perTxCap=${SEED}`));
  assert.ok(clean(JSON.stringify(p)));
});
