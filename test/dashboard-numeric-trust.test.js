// Dashboard numeric trust: counts/totals/coverage/tx_count are
// indexer-shaped numbers interpolated into the fleet page. A
// malformed value (string/object payload, NaN, negative, fractional,
// beyond u32/safe-integer) must never inject markup, render as a
// real count, or throw the page; it labels itself malformed (⚠️ /
// STATE MALFORMED / history malformed) instead. Honest counts,
// txs-this-window and window percentage render unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { annotateFleet, renderFleetPage } from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const SCRIPT = "<script>alert(1)</script>";

function vault(over = {}) {
  return {
    name: "approval-agent", contractId: VAULT, agent: AGENT,
    asset: "XLM", events: [], denials: [], spendCount: 0,
    spentTotal: 0n, denialCount: 0, ownerActionCount: 0,
    pendingCount: 0,
    approvalCounts: { requested: 0, approved: 0, rejected: 0 },
    budgetRemaining: 50_000_000n,
    state: {
      policy: {
        owner: OWNER, agent: AGENT, token: TOKEN,
        per_tx_cap: 20_000_000n, approval_threshold: 10_000_000n,
        window_limit: 50_000_000n, window_ledgers: 17280,
        max_txs_per_window: 20, expires_ledger: 0,
        revoked: false, paused: false,
      },
      window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
      balance: 200_000_000n, allowlist: [M],
      merchantCaps: {}, merchantWindows: {}, pending: [],
    },
    ...over,
  };
}
const fleetOf = (v, totalsOver = {}, coverage) => annotateFleet({
  vaults: [v],
  totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0, ...totalsOver },
  indexedAt: "2026-12-23T00:00:00.000Z", coverage,
});

test("dashboard counts/totals/coverage: malformed numbers never inject or pose as counts", () => {
  const v = vault({
    spendCount: SCRIPT, denialCount: { toString: () => SCRIPT },
    ownerActionCount: NaN, pendingCount: -2,
    approvalCounts: { requested: SCRIPT, approved: 1.5, rejected: 1e21 },
    events: [
      { kind: "owner", ledger: 2, action: "set_merchant_cap",
        merchant: M, count: SCRIPT, txHash: "abc123" },
      { kind: "approval", ledger: 1, action: "requested", id: SCRIPT,
        amount: 10_000_000n, to: M, txHash: "def456" },
    ],
  });
  const html = renderFleetPage(fleetOf(v,
    { agents: SCRIPT, spends: NaN, denials: -1, adminDenials: SCRIPT,
      revoked: 2.5, approvalsApproved: SCRIPT, pending: SCRIPT },
    { complete: false, stateUnavailable: SCRIPT,
      denialsIncomplete: NaN, pendingUnavailable: -1,
      merchantCapsUnavailable: SCRIPT }));
  assert.ok(!html.includes(SCRIPT), "raw script leaked via a numeric field");
  assert.doesNotMatch(html, /NaN|1e\+21|-1 denials|-2 pending/);
  assert.match(html, /⚠️ spends/);
  assert.match(html, /<b>⚠️ agents<\/b>/);
  assert.match(html, /partial index: ⚠️ vault state\(s\) unavailable/);
});

test("dashboard state numbers: bad tx_count/max_txs/pending id is STATE MALFORMED, pct never Infinity", () => {
  for (const mutate of [
    (v) => { v.state.window.tx_count = -5; },
    (v) => { v.state.window.tx_count = 1.5; },
    (v) => { v.state.window.tx_count = 1e21; },
    (v) => { v.state.policy.max_txs_per_window = SCRIPT; },
    (v) => { v.state.policy.max_txs_per_window = -3; },
    (v) => { v.state.policy.max_txs_per_window = 2.5; },
    (v) => { v.state.pending = [{ id: NaN, amount: 1n, to: M,
      expiresLedger: 5 }]; },
    (v) => { v.state.pending = [{ id: 1, amount: 1n, to: M,
      expiresLedger: -5 }]; },
  ]) {
    const v = vault(); mutate(v);
    const html = renderFleetPage(fleetOf(v));
    assert.match(html, /STATE MALFORMED/);
    assert.ok(!html.includes(SCRIPT));
    assert.doesNotMatch(html, /NaN|txs this window/);
  }
  const huge = vault();
  huge.state.window.effective_spent = 10n ** 400n;
  const hugeHtml = renderFleetPage(fleetOf(huge));
  assert.doesNotMatch(hugeHtml, /Infinity/);
  assert.match(hugeHtml, /\(>1000000%\)/);
  assert.match(hugeHtml, /style="width:100%"/);
  const neg = vault();
  neg.state.window.effective_spent = -25_000_000n;
  assert.match(renderFleetPage(fleetOf(neg)), /style="width:0%"/);
});

test("dashboard ledger sort + honest numbers: malformed ledger cannot throw, real counts stay", () => {
  const v = vault({
    events: [
      { kind: "spend", ledger: Symbol("x"), amount: 1n, to: M,
        txHash: "aaa" },
      { kind: "spend", ledger: SCRIPT, amount: 1n, to: M,
        txHash: "bbb" },
      { kind: "spend", ledger: 9, amount: 1n, to: M, txHash: "ccc" },
    ],
  });
  let html;
  assert.doesNotThrow(() => { html = renderFleetPage(fleetOf(v)); });
  assert.ok(!html.includes(SCRIPT));
  assert.match(html, /history malformed/);

  const honest = vault({ spendCount: 3, denialCount: 2,
    ownerActionCount: 1, pendingCount: 1,
    approvalCounts: { requested: 4, approved: 1, rejected: 1 } });
  honest.state.window.tx_count = 3;
  honest.state.window.effective_spent = 25_000_000n;
  const ok = renderFleetPage(fleetOf(honest,
    { spends: 3, denials: 2, approvalsApproved: 1, pending: 1 }));
  assert.match(ok, /<b>1 agents<\/b> · 3 spends/);
  assert.match(ok, /txs this window 3\/20/);
  assert.match(ok, /\(50%\)/);
  assert.match(ok, /style="width:50%"/);
  assert.match(ok, /3 spends \(0 XLM total\) · 2 denials indexed · 1 owner actions · approvals 4 requested \/ 1 approved \/ 1 rejected · 1 pending/);
  assert.doesNotMatch(ok, /⚠️|STATE MALFORMED|history malformed/);
});
