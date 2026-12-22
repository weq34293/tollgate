// Dashboard history-amount trust: event/denial amounts come from
// untrusted RPC/Horizon decoding. One malformed amount must not
// 500 the whole fleet page (routeRequest throw -> 500), and a
// negative spend/denial/total must not render as a real -5 XLM
// movement. Malformed rows are labelled, never guessed; clean
// vaults and good rows still render exactly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { annotateFleet, renderFleetPage } from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";

function vault(mut = () => {}) {
  const v = {
    name: "v", contractId: VAULT, agent: AGENT, asset: "XLM",
    events: [], denials: [], spendCount: 0, spentTotal: 0n,
    denialCount: 0, ownerActionCount: 0, pendingCount: 0,
    approvalCounts: { requested: 0, approved: 0, rejected: 0 },
    budgetRemaining: 50_000_000n, state: null, stateError: "dark",
  };
  mut(v);
  return v;
}
const fleetOf = (vaults, totals = {}) => annotateFleet({
  vaults,
  totals: { agents: vaults.length, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0, ...totals },
  indexedAt: "2026-12-23T04:50:00.000Z",
  coverage: { complete: true },
});

test("dashboard history trust: junk row amounts labelled malformed, page and clean vault survive", () => {
  const bad = vault((v) => {
    v.events = [
      { kind: "spend", amount: "zz", to: M, ledger: 9, txHash: "aa" },
      { kind: "spend", amount: null, to: M, ledger: 8, txHash: "ab" },
      { kind: "owner", action: "m_cap", cap: 1.5, ledger: 7, txHash: "ac" },
      { kind: "approval", action: "requested", id: 1, amount: {},
        to: M, ledger: 6, txHash: "ad" },
      { kind: "spend", amount: 10_000_000n, to: M, ledger: 5, txHash: "ae" },
    ];
    v.denials = [{ via: "spend", amount: "1.5", to: M, ledger: 9,
      txHash: "af", reason: { code: "OVER_CAP" } }];
    v.spentTotal = "zz";
  });
  let html;
  assert.doesNotThrow(() => {
    html = renderFleetPage(fleetOf([bad, vault()],
      { spentByAsset: { XLM: "zz" } }));
  });
  assert.match(html, /amount malformed/);
  assert.doesNotMatch(html, /stroops zz/);
  // The one good spend still renders its exact amount.
  assert.match(html, /spend <b>1 XLM<\/b>/);
  // Both cards render (clean vault not taken down with the bad one).
  assert.equal((html.match(/class=card/g) ?? []).length, 2);
});

test("dashboard history trust: negative spend/denial/totals are malformed, never -5 XLM", () => {
  const bad = vault((v) => {
    v.events = [{ kind: "spend", amount: -50_000_000n, to: M,
      ledger: 9, txHash: "aa" }];
    v.denials = [{ via: "spend", amount: -50_000_000n, to: M, ledger: 8,
      txHash: "ab", reason: { code: "OVER_CAP" } }];
    v.spentTotal = -50_000_000n;
  });
  const html = renderFleetPage(fleetOf([bad],
    { spentByAsset: { XLM: -50_000_000n } }));
  assert.match(html, /amount malformed/);
  assert.doesNotMatch(html, /-5 XLM/);
});

test("dashboard history trust: non-array/null history labelled, never a TypeError page", () => {
  for (const mut of [
    (v) => { v.events = "junk"; },
    (v) => { v.denials = {}; },
    (v) => { v.events = [null, 42,
      { kind: "spend", amount: 10_000_000n, to: M, ledger: 5, txHash: "aa" }]; },
    (v) => { v.denials = [null]; },
  ]) {
    let html;
    assert.doesNotThrow(() => {
      html = renderFleetPage(fleetOf([vault(mut), vault()]));
    });
    assert.match(html, /history malformed/);
    assert.equal((html.match(/class=card/g) ?? []).length, 2);
  }
});

test("dashboard history trust: integer-string/zero amounts and negative budget-left still render", () => {
  const v = vault((x) => {
    x.events = [
      { kind: "spend", amount: "10000000", to: M, ledger: 9, txHash: "aa" },
      { kind: "owner", action: "m_cap", cap: 0n, ledger: 8, txHash: "ab" },
    ];
    // Window spent past a lowered limit: budget left is honestly
    // negative and must not be relabelled malformed.
    x.budgetRemaining = -10_000_000n;
    x.state = {
      policy: { owner: OWNER, agent: AGENT, token: TOKEN,
        per_tx_cap: 20_000_000n, approval_threshold: 0n,
        window_limit: 50_000_000n, window_ledgers: 17280,
        max_txs_per_window: 0, expires_ledger: 0,
        revoked: false, paused: false },
      window: { spent: 60_000_000n, effective_spent: 60_000_000n, tx_count: 1 },
      balance: 200_000_000n, allowlist: [M],
      merchantCaps: {}, merchantWindows: {}, pending: [],
    };
  });
  const html = renderFleetPage(fleetOf([v]));
  assert.match(html, /spend <b>1 XLM<\/b>/);
  assert.match(html, /cap 0 XLM/);
  assert.match(html, /budget left <b>-1 XLM<\/b>/);
  assert.doesNotMatch(html, /amount malformed|history malformed/);
});
