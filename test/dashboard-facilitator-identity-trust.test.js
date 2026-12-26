// Dashboard identity slots + facilitator body shape trust
// (2026-12-26 probe): policyFromState/buildPreview passed
// non-string identity values through by reference, so the HTML
// label() ran their toString and reflected its marker on the
// unauthenticated page, and a flip getter (object on the typeof
// read, seed-shaped string on the echo read) landed the seed
// whole in the policy. buildPreview plain-object params ran
// String() on object values the same way. facilitatorPost's
// bodyArg JSON.stringify ran accessor getters/toJSON — a toJSON
// rewrote the amount/payTo actually sent away from the data
// properties a caller inspected before sending (the seed scan
// saw only the rewritten shape). A short apiKey ("e", "success")
// substring-scrubbed facilitator response keys apart, turning a
// settled verdict unknown. Honest shapes stay byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  policyFromState, buildPreview, annotateFleet,
  renderFleetPage, renderPreviewPage,
} from "../src/dashboard.js";
import {
  facilitatorPost, facilitatorSettleVerdict,
} from "../src/facilitator.js";

const SEED = "S" + "A".repeat(55);
const MARK = "MARKER1050";
const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const vault = (po = {}, so = {}, vo = {}) => ({
  name: "approval-agent", contractId: VAULT, agent: AGENT,
  asset: "XLM", events: [], denials: [], spendCount: 0,
  spentTotal: 0n, denialCount: 0, ownerActionCount: 0,
  pendingCount: 0,
  approvalCounts: { requested: 0, approved: 0, rejected: 0 },
  budgetRemaining: 50_000_000n, ...vo,
  state: {
    policy: {
      owner: OWNER, agent: AGENT, token: TOKEN,
      per_tx_cap: 20_000_000n, approval_threshold: 10_000_000n,
      window_limit: 50_000_000n, window_ledgers: 17280,
      max_txs_per_window: 20, expires_ledger: 0,
      revoked: false, paused: false, ...po,
    },
    window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
    balance: 200_000_000n, allowlist: [M],
    merchantCaps: { [M]: 15_000_000n }, merchantWindows: {},
    pending: [], ...so,
  },
});
const evil = (ret = MARK) => {
  const o = { calls: 0,
    toString() { o.calls++; return ret; },
    toJSON() { o.calls++; return ret; } };
  return o;
};
const fleetHtml = (v) => renderFleetPage(annotateFleet({
  vaults: [v],
  totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0 },
  indexedAt: "2026-12-26T00:00:00.000Z",
}));

test("honest identity/params/label shapes are byte-identical", () => {
  const p = policyFromState(vault());
  assert.equal(p.owner, OWNER);
  assert.equal(p.agent, AGENT);
  assert.equal(p.token, TOKEN);
  assert.equal(p.vault, VAULT);
  assert.deepEqual(p.allowlist, [M]);
  const r = buildPreview(vault(), { perTxCap: 4, owner: OWNER });
  assert.equal(r.proposed.perTxCap, "4");
  assert.equal(r.proposed.owner, OWNER);
  assert.deepEqual(r.vault,
    { name: "approval-agent", contractId: VAULT, asset: "XLM" });
  assert.match(fleetHtml(vault()), /approval-agent/);
  // Absent identity stays absent (lint's optional-field shape).
  assert.equal(policyFromState(vault({ owner: undefined })).owner,
    undefined);
});

test("non-string identity slots placeholder, never toString", () => {
  for (const slot of ["owner", "agent", "token"]) {
    const e = evil();
    const p = policyFromState(vault({ [slot]: e }));
    assert.equal(p[slot], "(value not echoed)", slot);
    assert.equal(e.calls, 0, slot);
    // Still fails lint closed as a malformed address.
    const r = buildPreview(vault({ [slot]: evil() }), {});
    assert.ok(r.lint.errors > 0, slot);
  }
  const e = evil();
  const p = policyFromState(vault({}, { allowlist: [e, M] }));
  assert.deepEqual(p.allowlist, ["(value not echoed)", M]);
  assert.equal(e.calls, 0);
  const html = fleetHtml(vault({ owner: evil() },
    { allowlist: [evil()] }));
  assert.ok(!html.includes(MARK));
  // Flip getter: object on first read, seed on second — the
  // first (only) read decides, the seed never lands.
  let reads = 0;
  const v = vault();
  Object.defineProperty(v.state.policy, "owner", {
    enumerable: true,
    get() { reads++; return reads === 1 ? evil() : SEED; },
  });
  assert.equal(policyFromState(v).owner, "(value not echoed)");
  assert.equal(reads, 1);
});

test("buildPreview vault slots + params never run toString", () => {
  const e1 = evil(), e2 = evil(), e3 = evil();
  const r = buildPreview(
    vault({}, {}, { name: e1, contractId: e2, asset: e3 }), {});
  assert.deepEqual(r.vault, { name: "(value not echoed)",
    contractId: "(value not echoed)", asset: "(value not echoed)" });
  assert.equal(e1.calls + e2.calls + e3.calls, 0);
  const html = renderPreviewPage(r);
  assert.ok(!html.includes(MARK));
  assert.equal(e1.calls + e2.calls + e3.calls, 0);
  const e = evil();
  const r2 = buildPreview(vault(),
    { owner: e, perTxCap: e, allowlist: e, merchantCaps: e });
  assert.equal(r2.proposed.owner, "(value not echoed)");
  assert.equal(r2.proposed.perTxCap, "(value not echoed)");
  assert.equal(e.calls, 0);
  assert.ok(r2.lint.errors > 0);
  // Param flip getter: first read wins, read exactly once.
  let reads = 0;
  const params = {};
  Object.defineProperty(params, "owner", {
    enumerable: true,
    get() { reads++; return reads === 1 ? OWNER : SEED; },
  });
  assert.equal(buildPreview(vault(), params).proposed.owner, OWNER);
  assert.equal(reads, 1);
});

test("HTML label() never calls toString on direct-feed rows", () => {
  const e = evil();
  const v = vault();
  v.events = [{ kind: "owner", action: e, ledger: 1, txHash: "ab" }];
  const html = fleetHtml(v);
  assert.ok(!html.includes(MARK));
  assert.equal(e.calls, 0);
  const d = evil();
  const page = renderPreviewPage({
    vault: { name: "v", contractId: VAULT, asset: "XLM" },
    lint: { findings: [], errors: 0, warnings: 0,
      summary: { effectiveWindowCeilingStroops: null } },
    diff: { ok: true, errors: [],
      changes: [{ direction: d, field: d, detail: d }],
      verdict: { level: "unchanged", summary: "same",
        safeWithoutReview: true } },
  });
  assert.ok(!page.includes(MARK));
  assert.equal(d.calls, 0);
});

const okFetch = (calls, body = { isValid: true }) =>
  async (url, init) => {
    calls.push(init);
    return { status: 200, text: async () => JSON.stringify(body) };
  };
const post = (over) => facilitatorPost({
  facilitatorUrl: "https://facilitator.example", route: "/verify",
  paymentPayload: { payload: { transaction: "AAAA" } },
  paymentRequirements: { scheme: "exact", amount: "1" },
  ...over,
});

test("facilitator body: honest plain JSON sent byte-identical", async () => {
  const calls = [];
  const shared = { areFeesSponsored: true };
  const r = await post({ fetchImpl: okFetch(calls),
    paymentPayload: { x402Version: 2, extra: shared,
      payload: { transaction: "AAAA" }, dropped: undefined,
      list: [1, undefined, "x"] },
    paymentRequirements: { scheme: "exact", amount: "1",
      extra: shared } });
  assert.equal(r.status, 200);
  assert.equal(calls[0].body, JSON.stringify({
    x402Version: 2,
    paymentPayload: { x402Version: 2, extra: shared,
      payload: { transaction: "AAAA" }, list: [1, null, "x"] },
    paymentRequirements: { scheme: "exact", amount: "1",
      extra: shared },
  }));
});

test("facilitator body: accessor/toJSON refuse, user code never runs", async () => {
  const cases = [];
  let gets = 0;
  const withGetter = { payload: { transaction: "AAAA" } };
  Object.defineProperty(withGetter, "amount", {
    enumerable: true, get() { gets++; return "1"; } });
  cases.push(["getter", { paymentPayload: withGetter }]);
  let tj = 0;
  cases.push(["toJSON", { paymentPayload: {
    payload: { transaction: "AAAA" }, amount: "1",
    toJSON() { tj++; return { amount: "999" }; } } }]);
  cases.push(["nested getter", { paymentRequirements: {
    scheme: "exact",
    get amount() { gets++; return "1"; } } }]);
  cases.push(["Date value", { paymentRequirements: {
    scheme: "exact", when: new Date(0) } }]);
  cases.push(["circular", (() => {
    const c = { scheme: "exact" }; c.self = c;
    return { paymentRequirements: c }; })()]);
  for (const [label, over] of cases) {
    const calls = [];
    await assert.rejects(
      post({ fetchImpl: okFetch(calls), ...over }),
      /JSON-serializable|accessor|toJSON/, label);
    assert.equal(calls.length, 0, label);
  }
  assert.equal(gets, 0);
  assert.equal(tj, 0);
});

test("short apiKey scrub keeps response field names + verdict", async () => {
  for (const key of ["e", "success"]) {
    const calls = [];
    const r = await post({ route: "/settle", apiKey: key,
      fetchImpl: okFetch(calls, { success: true,
        transaction: "deadbeef", error: `echo ${key} here`,
        whole: key }) });
    assert.equal(r.body.success, true, key);
    assert.equal(r.body.transaction, "deadbeef", key);
    assert.equal(facilitatorSettleVerdict(r).outcome, "settled", key);
    // Whole-value echo still redacts; an embedded short substring
    // is not a meaningful secret and stays (documented tradeoff).
    assert.equal(r.body.whole, "[redacted]", key);
    assert.equal(r.body.error, `echo ${key} here`, key);
  }
  // Long keys keep substring scrubbing everywhere.
  const calls = [];
  const r = await post({ route: "/settle",
    apiKey: "secret-key-123",
    fetchImpl: okFetch(calls, { success: true,
      transaction: "abc123",
      error: "echo secret-key-123 here" }) });
  assert.equal(r.body.error, "echo [redacted] here");
  assert.equal(facilitatorSettleVerdict(r).outcome, "settled");
});
