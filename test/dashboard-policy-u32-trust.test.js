// Dashboard policy u32 trust: policyFromState ran bare Number() on
// the chain u32 fields (window_ledgers / max_txs_per_window /
// expires_ledger), so malformed indexer/RPC shape was silently
// reinterpreted as a real policy — "0x4380"/"1.728e4"/[17280]/
// {valueOf:()=>17280} became window 17280, true became window 1,
// false/""/[]/null became maxTxs 0 (unlimited) or expires 0 (never)
// — and linted clean / previewed "unchanged, safe without review".
// stateMalformed only type-checked max_txs_per_window, and
// buildPreview never consulted it. Chain u32s are numbers: anything
// else (or out of range, or window 0/missing) is state-unavailable,
// never a reinterpreted guard. Honest edges (window 1 / u32 max,
// maxTxs/expires 0 / u32 max, absent maxTxs/expires = 0) stay.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  policyFromState, stateMalformed, annotateFleet, buildPreview,
} from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";

function vault(policyOver = {}) {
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
        revoked: false, paused: false, ...policyOver,
      },
      window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
      balance: 200_000_000n, allowlist: [M],
      merchantCaps: { [M]: 15_000_000n }, merchantWindows: {},
      pending: [],
    },
  };
}

test("dashboard: malformed policy u32s are state-unavailable, never Number()-reinterpreted", () => {
  const bad = [
    // window_ledgers: hex/scientific/padded/array/object/bool/string
    // reinterpreted to a valid window; missing/0/negative/fractional/
    // beyond-u32/BigInt are not chain u32s either.
    ...["0x4380", "1.728e4", " 17280 ", "17280", [17280], true, "",
        null, undefined, 0, -5, 1.5, 4294967296, 17280n, NaN, Infinity,
        { valueOf: () => 17280 }, Symbol("x")]
      .map((v) => ({ window_ledgers: v })),
    // max_txs_per_window: false/""/[]/null silently removed the
    // velocity guard (0 = unlimited); hex/array/BigInt posed as 20.
    ...["0x14", "20", false, "", [], null, [20], 20n, -1, 2.5,
        4294967296, { valueOf: () => 20 }]
      .map((v) => ({ max_txs_per_window: v })),
    // expires_ledger: false/""/[]/null silently removed expiry
    // (0 = never); hex/string/array/BigInt posed as a real expiry.
    ...["0x0", "999999999", false, "", [], null, [999999999],
        999999999n, -1, 1.5, 4294967296, { valueOf: () => 0 }]
      .map((v) => ({ expires_ledger: v })),
  ];
  for (const over of bad) {
    const label = `${Object.keys(over)[0]}=${String(Object.values(over)[0])}`;
    assert.equal(policyFromState(vault(over)), null, label);
    assert.equal(stateMalformed(vault(over)), true, label);
    assert.equal(buildPreview(vault(over), {}), null, label);
  }
  // Fleet totals count it lint-unavailable, never lint-clean.
  const data = annotateFleet({
    vaults: [vault({ expires_ledger: false })],
    totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
      approvalsApproved: 0, pending: 0 },
    indexedAt: "2026-12-23T19:50:00.000Z",
  });
  assert.equal(data.vaults[0].lint, null);
  assert.equal(data.totals.lintUnavailable, 1);
  assert.equal(data.totals.lintErrors, 0);
});

test("dashboard: honest policy u32 edges map exactly", () => {
  const p = policyFromState(vault());
  assert.deepEqual(
    [p.windowLedgers, p.maxTxsPerWindow, p.expiresLedger],
    [17280, 20, 0]);
  for (const [over, want] of [
    [{ window_ledgers: 1 }, [1, 20, 0]],
    [{ window_ledgers: 4294967295 }, [4294967295, 20, 0]],
    [{ max_txs_per_window: 0 }, [17280, 0, 0]],
    [{ max_txs_per_window: 4294967295 }, [17280, 4294967295, 0]],
    [{ expires_ledger: 4294967295 }, [17280, 20, 4294967295]],
    // Absent optional guards still default to 0 (no guard), as before.
    [{ max_txs_per_window: undefined, expires_ledger: undefined },
     [17280, 0, 0]],
  ]) {
    const q = policyFromState(vault(over));
    assert.deepEqual(
      [q.windowLedgers, q.maxTxsPerWindow, q.expiresLedger], want);
    assert.equal(stateMalformed(vault(over)), false);
    assert.equal(buildPreview(vault(over), {}).diff.verdict.level,
      "unchanged");
  }
});
