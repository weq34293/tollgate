// Dashboard fmtStroops trust: fmtStroops was a bare BigInt()
// duplicate of amount.js fromStroops, so type-confused hand-built /
// indexer state (hex string, bool, vec, "", valueOf object) was
// silently reinterpreted into a real cap/limit/balance — lint-clean
// and ACTIVE — and a 1M-digit string allocated/rendered ~1 MB into
// the fleet page. stateMalformed's bare BigInt() checks had the
// same hole for window/budget/merchant-window/pending amounts:
// hex effective_spent passed as not-malformed with a fake percent.
// Strict shape now (fromStroops discipline); honest negative
// effective_spent/budget-left and i128-max magnitudes stay exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtStroops, lintPolicy } from "../src/lint.js";
import { annotateFleet, renderFleetPage, stateMalformed }
  from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const I128_MAX = 2n ** 127n - 1n;

function vault(mut = () => {}) {
  const v = {
    name: "v", contractId: VAULT, agent: AGENT, asset: "XLM",
    events: [], denials: [], spendCount: 0, spentTotal: 0n,
    denialCount: 0, ownerActionCount: 0, pendingCount: 0,
    approvalCounts: { requested: 0, approved: 0, rejected: 0 },
    budgetRemaining: 50_000_000n,
    state: {
      policy: {
        owner: OWNER, agent: AGENT, token: TOKEN,
        per_tx_cap: 20_000_000n, approval_threshold: 0n,
        window_limit: 50_000_000n, window_ledgers: 17280,
        max_txs_per_window: 0, expires_ledger: 0,
        revoked: false, paused: false,
      },
      window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
      balance: 200_000_000n, allowlist: [M],
      merchantCaps: {}, merchantWindows: {}, pending: [],
    },
  };
  mut(v);
  return v;
}
const fleetOf = (...vaults) => annotateFleet({
  vaults,
  totals: { agents: vaults.length, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0 },
  indexedAt: "2026-12-24T02:50:00.000Z",
  coverage: { complete: true },
});

test("fmtStroops trust: type-confused shapes refuse named, never BigInt()-reinterpreted", () => {
  for (const bad of ["0x1312d00", "0b101", true, false, [20000000], [],
    "", " ", { valueOf: () => 20000000n }, 1.5, NaN, Infinity,
    null, undefined, Symbol("x"), "2.0", "2e7"])
    assert.throws(() => fmtStroops(bad), /not an integer|out of range/,
      String(typeof bad));
  // Magnitude bound before allocation/render; error never echoes it.
  let err;
  try { fmtStroops("9".repeat(1_000_000)); } catch (e) { err = e; }
  assert.match(err.message, /out of range/);
  assert.ok(err.message.length < 200);
  assert.throws(() => fmtStroops(10n ** 100000n), /out of range/);
  // Derived amounts stay fail-closed findings, never a throw: a
  // giant maxTxsPerWindow must not derive a giant velocity
  // ceiling for fmtStroops to refuse (policy-fuzz P1 regression).
  const r = lintPolicy({ perTxCap: "-1", windowLimit: "5",
    windowLedgers: 17280, maxTxsPerWindow: Number("9".repeat(200)),
    allowlist: [M] });
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => f.code === "MAX_TXS_INVALID"));
});

test("dashboard fmtStroops trust: malformed amount shapes are state-malformed, never lint-clean ACTIVE", () => {
  for (const mut of [
    (v) => { v.state.policy.per_tx_cap = "0x1312d00"; },
    (v) => { v.state.policy.per_tx_cap = true; },
    (v) => { v.state.policy.per_tx_cap = [20000000]; },
    (v) => { v.state.policy.per_tx_cap = ""; },
    (v) => { v.state.policy.window_limit = false; },
    (v) => { v.state.policy.approval_threshold = "0x1312d00"; },
    (v) => { v.state.balance = []; },
    (v) => { v.state.merchantCaps = { [M]: "0xe4e1c0" }; },
    (v) => { v.state.window.effective_spent = "0x17d7840"; },
    (v) => { v.state.window.effective_spent = true; },
    (v) => { v.budgetRemaining = [50000000]; },
    (v) => { v.state.merchantCaps = { [M]: 15_000_000n };
             v.state.merchantWindows = { [M]: { effective_spent: "0x7270e0" } }; },
    (v) => { v.state.pending = [{ id: 1, amount: "0x1312d00", to: M, expiresLedger: 9 }]; },
    (v) => { v.state.policy.per_tx_cap = "9".repeat(100_000); },
  ]) {
    const data = fleetOf(vault(mut), vault());
    assert.equal(data.vaults[0].stateMalformed, true);
    assert.equal(data.vaults[0].lint, null);
    assert.equal(data.totals.lintUnavailable, 1);
    let html;
    assert.doesNotThrow(() => { html = renderFleetPage(data); });
    assert.match(html, /state malformed/i);
    assert.ok(html.length < 100_000, "giant amount must not render whole");
    // The clean vault still renders ACTIVE + lint-clean.
    assert.match(html, /ACTIVE/);
    assert.match(html, /lint clean/);
  }
  // Single malformed vault: no ACTIVE, no lint-clean false green.
  const solo = renderFleetPage(fleetOf(
    vault((v) => { v.state.policy.per_tx_cap = "0x1312d00"; })));
  assert.doesNotMatch(solo, /ACTIVE|lint clean/);
  assert.match(solo, /STATE MALFORMED/);
});

test("fmtStroops trust: honest edges exact — 0, negative clamp render, i128 bounds", () => {
  assert.equal(fmtStroops(0n), "0");
  assert.equal(fmtStroops(0), "0");
  assert.equal(fmtStroops("20000000"), "2");
  assert.equal(fmtStroops(15000000), "1.5");
  assert.equal(fmtStroops(-50_000_000n), "-5");
  assert.equal(fmtStroops(I128_MAX),
    "17014118346046923173168730371588.4105727");
  assert.equal(fmtStroops(-(2n ** 127n)),
    "-17014118346046923173168730371588.4105728");
  // Deliberate behaviour kept: negative effective_spent (limit cut)
  // and negative budget-left render exact, bar clamps to 0, the
  // vault is not malformed and still lints clean.
  const neg = vault((v) => {
    v.state.window.effective_spent = -25_000_000n;
    v.budgetRemaining = -10_000_000n;
  });
  assert.equal(stateMalformed(neg), false);
  const negHtml = renderFleetPage(fleetOf(neg));
  assert.match(negHtml, /-2\.5 XLM/);
  assert.match(negHtml, /budget left <b>-1 XLM<\/b>/);
  assert.match(negHtml, /width:0%/);
  assert.match(negHtml, /lint clean/);
  // Huge-but-honest i128-max spent: exact amount, percent label
  // capped, bar clamped to 100 — not malformed, not Infinity%.
  const huge = vault((v) => { v.state.window.effective_spent = I128_MAX; });
  assert.equal(stateMalformed(huge), false);
  const hugeHtml = renderFleetPage(fleetOf(huge));
  assert.match(hugeHtml, />1000000%/);
  assert.match(hugeHtml, /width:100%/);
  assert.doesNotMatch(hugeHtml, /Infinity/);
  // Deliberate clamp kept past the render bound too: a giant
  // bigint effective_spent is not malformed state — percent label
  // caps and the bar clamps (amt() labels the amount itself).
  const giant = vault((v) => { v.state.window.effective_spent = 10n ** 400n; });
  assert.equal(stateMalformed(giant), false);
  const giantHtml = renderFleetPage(fleetOf(giant));
  assert.match(giantHtml, /\(>1000000%\)/);
  assert.match(giantHtml, /width:100%/);
});
