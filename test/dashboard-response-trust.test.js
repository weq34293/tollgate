// Dashboard response trust: the console is unauthenticated and
// reflects request/indexer text (unknown vault id, unknown
// parameter name, registry asset label, event tx hash/count).
// Every response must pin its declared type (nosniff + charset),
// forbid script execution/framing/caching via CSP + no-store, and
// the fleet page must escape indexer/registry text instead of
// interpolating it raw into HTML/href attributes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annotateFleet, renderFleetPage, routeRequest, dashboardHeaders,
} from "../src/dashboard.js";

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
const fleetOf = (v) => annotateFleet({
  vaults: [v],
  totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0 },
  indexedAt: "2026-12-23T00:00:00.000Z",
});

test("dashboard responses: nosniff/CSP/no-store + charset on every route", () => {
  const data = fleetOf(vault());
  const cases = [
    ["/", 200, "text/html"],
    ["/api/fleet", 200, "application/json"],
    [`/preview?vault=${VAULT}`, 200, "text/html"],
    [`/api/preview?vault=${VAULT}`, 200, "application/json"],
    // Reflected request text: vault id / parameter name verbatim.
    [`/preview?vault=${encodeURIComponent(SCRIPT)}`, 404, "text/plain"],
    [`/api/preview?vault=${encodeURIComponent(SCRIPT)}`, 404, "application/json"],
    [`/preview?${encodeURIComponent(SCRIPT)}=1`, 400, "text/plain"],
    ["/nope", 404, "text/plain"],
  ];
  for (const [url, status, type] of cases) {
    const r = routeRequest(url, data);
    assert.equal(r.status, status, url);
    assert.equal(r.contentType, `${type}; charset=utf-8`, url);
    assert.equal(r.headers["x-content-type-options"], "nosniff", url);
    assert.match(r.headers["content-security-policy"],
      /default-src 'none'/, url);
    assert.match(r.headers["content-security-policy"],
      /frame-ancestors 'none'/, url);
    assert.doesNotMatch(r.headers["content-security-policy"],
      /script-src[^;]*unsafe-inline/, url);
    assert.equal(r.headers["cache-control"], "no-store", url);
    assert.equal(r.headers["referrer-policy"], "no-referrer", url);
  }
  // The 500 path shares the same header set (server wraps both).
  assert.equal(dashboardHeaders()["x-content-type-options"], "nosniff");
});

test("dashboard fleet page: registry asset + indexer tx hash/count escaped", () => {
  const v = vault({
    asset: SCRIPT,
    events: [
      { kind: "spend", ledger: 2, amount: 10_000_000n, to: M,
        txHash: `">${SCRIPT}` },
      { kind: "owner", ledger: 1, action: "set_merchant_cap",
        merchant: M, count: SCRIPT, txHash: "abc123" },
    ],
  });
  const html = renderFleetPage(fleetOf(v));
  assert.ok(!html.includes(SCRIPT), "raw script leaked into fleet page");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes(`href="https://stellar.expert/explorer/testnet/tx/">`),
    "tx hash broke out of href attribute");
});

test("dashboard honest rendering stays: asset label, explorer link, preview", () => {
  const v = vault({
    events: [{ kind: "spend", ledger: 1, amount: 10_000_000n,
      to: M, txHash: "abc123" }],
  });
  const data = fleetOf(v);
  const html = renderFleetPage(data);
  assert.match(html, /<span class=asset>XLM<\/span>/);
  assert.match(html,
    /href="https:\/\/stellar\.expert\/explorer\/testnet\/tx\/abc123"/);
  const prev = routeRequest(`/preview?vault=${VAULT}&perTxCap=4`, data);
  assert.equal(prev.status, 200);
  assert.match(prev.body, /class="change weakening"/);
});
