// Dashboard numeric-parameter trust: the u32 preview fields
// (windowLedgers/maxTxsPerWindow/expiresLedger) are ledger/count
// values the owner types in decimal. Bare Number() silently
// reinterprets hex/binary/octal/exponent/decimal-point forms
// (0x14, 0b10100, 2e1, 20.0 all previewed as the current 20 with
// verdict unchanged, safeWithoutReview true), while the amount
// fields reject hex outright and lint --current-ledger /
// ttl-keeper / notify already enforce strict decimal for exactly
// this reason. A non-decimal u32 preview value must fail closed
// (lint error + invalid diff), never be assessed as a different
// number than the text the owner typed. Honest decimal previews,
// clearing a guard (empty = removal), and the u32 bound stay.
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

const preview = (data, q) => {
  const r = routeRequest(`/api/preview?vault=${VAULT}&${q}`, data);
  assert.equal(r.status, 200, q);
  return JSON.parse(r.body);
};

test("dashboard numeric params: non-decimal forms reinterpreting to current never preview unchanged/safe", () => {
  const data = fleet();
  // Each of these Number()-parses to exactly the live value, so the
  // preview used to verdict unchanged + safeWithoutReview even
  // though the typed text is not that decimal value.
  for (const q of [
    "windowLedgers=0x4380", "windowLedgers=1.728e4",
    "windowLedgers=17280.0", "maxTxsPerWindow=0x14",
    "maxTxsPerWindow=0b10100", "maxTxsPerWindow=0o24",
    "maxTxsPerWindow=2e1", "maxTxsPerWindow=20.0",
    "maxTxsPerWindow=%2B20", "expiresLedger=0x0",
  ]) {
    const b = preview(data, q);
    assert.equal(b.diff.verdict.level, "invalid", q);
    assert.equal(b.diff.verdict.safeWithoutReview, false, q);
    assert.ok(b.lint.errors >= 1, q);
    assert.ok(b.diff.errors.some((e) => e.includes(q.split("=")[0])), q);
  }
});

test("dashboard numeric params: non-decimal weakening/tightening is invalid, not assessed at the reinterpreted value", () => {
  const data = fleet();
  for (const q of [
    "windowLedgers=0x10", // was weakening to 16
    "maxTxsPerWindow=1e2", // was weakening to 100
    "expiresLedger=1e9", // was tightening, safeWithoutReview
    "maxTxsPerWindow=-5", "maxTxsPerWindow=20.5",
    "maxTxsPerWindow=Infinity", "windowLedgers=1_7280",
  ]) {
    const b = preview(data, q);
    assert.equal(b.diff.verdict.level, "invalid", q);
    assert.equal(b.diff.verdict.safeWithoutReview, false, q);
    assert.equal(b.diff.changes.length, 0, q);
  }
  // The HTML route labels it invalid too, never safe without review.
  const page = routeRequest(
    `/preview?vault=${VAULT}&maxTxsPerWindow=0x14`, data);
  assert.equal(page.status, 200);
  assert.match(page.body, /verdict: invalid/);
  assert.match(page.body, /not safe without review/);
});

test("dashboard numeric params: honest decimal previews stay exact", () => {
  const data = fleet();
  const same = preview(data,
    "windowLedgers=17280&maxTxsPerWindow=20&expiresLedger=0");
  assert.equal(same.diff.verdict.level, "unchanged");
  assert.equal(same.diff.verdict.safeWithoutReview, true);
  assert.equal(same.lint.errors, 0);
  // Leading zeros / form whitespace are still plain decimal.
  const padded = preview(data, "maxTxsPerWindow=%20020%20");
  assert.equal(padded.proposed.maxTxsPerWindow, 20);
  assert.equal(padded.diff.verdict.level, "unchanged");
  // Decimal weakening and guard removal (empty) still label as such.
  const weaker = preview(data, "maxTxsPerWindow=100");
  assert.equal(weaker.diff.verdict.level, "weakening");
  const removed = preview(data, "maxTxsPerWindow=");
  assert.equal(removed.proposed.maxTxsPerWindow, 0);
  assert.equal(removed.diff.verdict.level, "weakening");
  // u32 bound: max is a valid decimal tightening, max+1 invalid.
  const max = preview(data, "expiresLedger=4294967295");
  assert.equal(max.proposed.expiresLedger, 4294967295);
  assert.equal(max.diff.verdict.level, "tightening");
  const over = preview(data, "expiresLedger=4294967296");
  assert.equal(over.diff.verdict.level, "invalid");
  assert.equal(over.diff.verdict.safeWithoutReview, false);
});
