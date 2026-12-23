// Dashboard route-parameter trust: /preview and /api/preview return
// a safety verdict (weakening/tightening, safeWithoutReview), so a
// query parameter the route does not consume must never be silently
// dropped — a typo'd guard (perTxcap=999999) previewed as
// "unchanged, safe without review" is a false green, the same
// failure MCP unknown-argument rejection already guards. Duplicate
// parameters are ambiguous (first wins, the rest vanish) and refuse
// named too. Honest known-parameter previews stay 200.
import { test } from "node:test";
import assert from "node:assert/strict";
import { annotateFleet, routeRequest } from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";

function fleet() {
  return annotateFleet({
    vaults: [{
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
        merchantCaps: { [M]: 15_000_000n }, merchantWindows: {},
        pending: [],
      },
    }],
    totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
      approvalsApproved: 0, pending: 0 },
    indexedAt: "2026-12-23T00:50:00.000Z",
  });
}

test("dashboard routes: unknown preview parameter refuses named, never a safe verdict", () => {
  const data = fleet();
  // Typo'd guard: was 200 verdict=unchanged safeWithoutReview=true.
  const typo = routeRequest(
    `/api/preview?vault=${VAULT}&perTxcap=999999`, data);
  assert.equal(typo.status, 400);
  const err = JSON.parse(typo.body).error;
  assert.match(err, /unknown parameter "perTxcap"/);
  assert.match(err, /did you mean "perTxCap"/);
  assert.doesNotMatch(typo.body, /safeWithoutReview/);
  // Lowercase window limit, an uneditable kill-switch field, and an
  // empty key are all unconsumed parameters, not no-ops.
  for (const q of ["windowlimit=999999", "paused=false", "=999"]) {
    const r = routeRequest(`/api/preview?vault=${VAULT}&${q}`, data);
    assert.equal(r.status, 400, q);
    assert.match(JSON.parse(r.body).error, /unknown parameter/);
  }
  // The HTML route refuses the same way instead of rendering the
  // unchanged/safe preview page.
  const page = routeRequest(
    `/preview?vault=${VAULT}&perTxcap=999999`, data);
  assert.equal(page.status, 400);
  assert.match(page.body, /unknown parameter "perTxcap"/);
  assert.doesNotMatch(page.body, /safe without review/);
});

test("dashboard routes: duplicate preview parameter refuses named, never first-wins", () => {
  const data = fleet();
  // Second perTxCap (the weakening one) was silently dropped.
  const dup = routeRequest(
    `/api/preview?vault=${VAULT}&perTxCap=1&perTxCap=999999`, data);
  assert.equal(dup.status, 400);
  assert.match(JSON.parse(dup.body).error,
    /duplicate parameter "perTxCap"/);
  // Duplicate vault was order-dependent: real-first previewed,
  // junk-first 404'd. Both orders now refuse the same named way.
  for (const q of [`vault=${VAULT}&vault=nope`,
                   `vault=nope&vault=${VAULT}`]) {
    const r = routeRequest(`/api/preview?${q}`, data);
    assert.equal(r.status, 400, q);
    assert.match(JSON.parse(r.body).error,
      /duplicate parameter "vault"/);
  }
});

test("dashboard routes: honest preview parameters and other routes unchanged", () => {
  const data = fleet();
  // Every known parameter together still previews (form shape).
  const full = routeRequest(
    `/api/preview?vault=${VAULT}&perTxCap=1&windowLimit=5` +
    `&approvalThreshold=1&windowLedgers=17280&maxTxsPerWindow=20` +
    `&expiresLedger=0&allowlist=${M}` +
    `&merchantCaps=${encodeURIComponent(`${M} 1.5`)}` +
    `&owner=${OWNER}&agent=${AGENT}`, data);
  assert.equal(full.status, 200);
  assert.equal(JSON.parse(full.body).proposed.perTxCap, "1");
  // No edit parameters: honest unchanged preview stays.
  const bare = routeRequest(`/api/preview?vault=${VAULT}`, data);
  assert.equal(bare.status, 200);
  assert.equal(JSON.parse(bare.body).diff.verdict.level, "unchanged");
  // Unknown vault is still 404, unknown route still 404, and the
  // read-only fleet/root routes are untouched by preview strictness.
  assert.equal(routeRequest("/api/preview?vault=nope", data).status, 404);
  assert.equal(routeRequest("/nope", data).status, 404);
  assert.equal(routeRequest("/api/fleet", data).status, 200);
  assert.equal(routeRequest("/", data).status, 200);
});
