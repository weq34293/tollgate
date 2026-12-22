// Dashboard malformed-state trust: a vault whose state is present
// but malformed (untrusted RPC shape) must not 500 the whole fleet
// page, and must not read as "policy lint: 0 errors / 0 warnings".
// policyFromState already fails closed to null; the card renderer
// and the fleet totals must honour that instead of truthy-coercing
// kill-switch fields or BigInt()-ing junk amounts.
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
  indexedAt: "2026-12-23T02:50:00.000Z",
  coverage: { complete: true },
});

test("dashboard state trust: malformed kill-switch/allowlist is lint-unavailable, never clean 0/0", () => {
  for (const mut of [
    (v) => { v.state.policy.paused = "yes"; },
    (v) => { v.state.policy.revoked = "yes"; },
    (v) => { v.state.allowlist = "not-an-array"; },
    (v) => { v.state.allowlist = 42; },
  ]) {
    const data = fleetOf(vault(mut));
    assert.equal(data.vaults[0].lint, null);
    assert.equal(data.vaults[0].stateMalformed, true);
    assert.equal(data.totals.lintUnavailable, 1);
    const html = renderFleetPage(data);
    assert.match(html, /state malformed/i);
    assert.match(html, /lint unavailable/i);
    // Junk kill-switch values are not truthy-coerced into a status.
    assert.doesNotMatch(html, /PAUSED|REVOKED|ACTIVE/);
  }
});

test("dashboard state trust: junk amounts/window never throw the fleet page; clean vault still renders", () => {
  for (const mut of [
    (v) => { v.state.merchantCaps = { [M]: "zz" }; },
    (v) => { v.state.policy.per_tx_cap = "abc"; },
    (v) => { v.state.balance = "zz"; },
    (v) => { delete v.state.window; },
    (v) => { v.state.merchantCaps = { [M]: 15_000_000n };
             v.state.merchantWindows = { [M]: { effective_spent: "zz" } }; },
    (v) => { v.state.pending = [{ id: 1, amount: "zz", to: M, expiresLedger: 9 }]; },
  ]) {
    const data = fleetOf(vault(mut), vault());
    let html;
    assert.doesNotThrow(() => { html = renderFleetPage(data); });
    assert.equal(data.totals.lintUnavailable, 1);
    assert.match(html, /state malformed/i);
    assert.match(html, /policy lint/); // clean vault's lint survives
  }
});

test("dashboard state trust: dark (null) state and clean state are not malformed", () => {
  const dark = vault(); dark.state = null; dark.stateError = "RPC timeout";
  const data = fleetOf(dark, vault());
  assert.equal(data.vaults[0].stateMalformed, false);
  assert.equal(data.vaults[1].stateMalformed, false);
  assert.equal(data.totals.lintUnavailable, 0);
  const html = renderFleetPage(data);
  assert.match(html, /state unavailable/);
  assert.doesNotMatch(html, /state malformed/i);
  assert.doesNotMatch(html, /lint unavailable/i);
});

test("dashboard state trust: unannotated render (indexer path) also fails closed", () => {
  const v = vault((x) => { x.state.merchantCaps = { [M]: "zz" }; });
  const html = renderFleetPage({
    vaults: [v], indexedAt: "x",
    totals: { agents: 1, spends: 0, denials: 0, revoked: 0 },
  });
  assert.match(html, /state malformed/i);
});
