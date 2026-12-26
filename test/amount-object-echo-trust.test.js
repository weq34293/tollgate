// Amount object-echo trust (2026-12-26 probe): fromStroops' error
// echo ran String(object) — an evil amount's toString/valueOf/
// Symbol.toPrimitive/toString-getter executed and its seed-shaped
// return rode the error as a 32-char prefix, at every ungated
// caller (fmtStroops, buildNotification amount, dashboard
// stroopsValue window/budget/merchant-window/pending amounts and
// amt() history rows; only policyFromState was gated). Symbol
// descriptions and function source echoed too, and a seed-shaped
// *string* amount echoed its 32-char prefix on raw surfaces
// (notify/fmtStroops/public API) that never pass sanitizeErrorText.
// parseStroops/toStroops already type-gate objects named with no
// echo, and lint/diff/simulate/intent/recommend/report amount
// gates were probed clean — the fix is at the amount.js root so
// every caller inherits it. Honest primitive echoes stay
// byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromStroops, parseStroops, toStroops } from "../src/amount.js";
import { fmtStroops } from "../src/lint.js";
import { buildNotification } from "../src/notify.js";
import { stateMalformed, annotateFleet, renderFleetPage }
  from "../src/dashboard.js";

const SEED = "S" + "A".repeat(55); // synthetic seed shape only
const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";

let ran = 0;
const evil = () => ({
  toString() { ran++; return SEED; },
  valueOf() { ran++; return SEED; },
  [Symbol.toPrimitive]() { ran++; return SEED; },
});
const errOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };

test("amount echo trust: honest values and primitive echoes byte-identical", () => {
  assert.deepEqual(
    [0n, -1n, 1n, 15_000_000n, -15_000_000n, "0", "-0", "000123",
      " 42 ", 42, -42].map((x) => fromStroops(x)),
    ["0", "-0.0000001", "0.0000001", "1.5", "-1.5", "0", "0",
      "0.0000123", "0.0000042", "0.0000042", "-0.0000042"]);
  assert.equal(parseStroops("1.5"), 15_000_000n);
  assert.equal(parseStroops(0.0000001), 1n);
  assert.equal(toStroops("2"), 20_000_000n);
  for (const [fn, msg] of [
    [() => fromStroops("abc"), "stroops abc is not an integer"],
    [() => fromStroops(1.5), "stroops 1.5 is not an integer"],
    [() => fromStroops(true), "stroops true is not an integer"],
    [() => fromStroops(null), "stroops null is not an integer"],
    [() => fromStroops(undefined), "stroops undefined is not an integer"],
    [() => fromStroops("9".repeat(200)),
      `stroops ${"9".repeat(32)}…(200 chars) is out of range`],
    [() => parseStroops("abc"),
      "amount abc is not a valid XLM amount"],
    [() => parseStroops(evil()),
      "amount must be a number or decimal string"],
    [() => toStroops("-5"),
      "amount -5 is not a valid XLM amount (must not be negative)"],
  ]) assert.equal(errOf(fn)?.message, msg);
});

test("amount echo trust: object amounts run no user code, echo nothing", () => {
  const getterEvil = {};
  Object.defineProperty(getterEvil, "toString",
    { get() { ran++; return () => SEED; } });
  for (const bad of [evil(), getterEvil, [evil()], new String(SEED),
    new Number(5), Symbol(SEED), function f() {}, new Date(0)]) {
    ran = 0;
    const e = errOf(() => fromStroops(bad));
    assert.equal(ran, 0, typeof bad);
    assert.equal(e?.message,
      "stroops (value not echoed) is not an integer");
    assert.equal(errOf(() => fmtStroops(bad))?.message, e.message);
    assert.equal(ran, 0, typeof bad);
  }
});

test("amount echo trust: seed-shaped string amounts redact at the root", () => {
  for (const [fn, msg] of [
    [() => fromStroops(SEED),
      "stroops [strkey]…(56 chars) is not an integer"],
    [() => parseStroops(SEED),
      "amount [strkey]…(56 chars) is not a valid XLM amount"],
    [() => fromStroops("S" + "A".repeat(39)),
      "stroops [strkey] is not an integer"],
  ]) {
    const e = errOf(fn);
    assert.equal(e?.message, msg);
    assert.ok(!e.message.includes(SEED.slice(0, 32)));
  }
});

test("amount echo trust: notify/dashboard object amounts run no user code", () => {
  ran = 0;
  const e = errOf(() => buildNotification({
    vault: VAULT, action: "requested", id: 7, to: M,
    amount: evil(), source: "pending" }));
  assert.equal(ran, 0);
  assert.equal(e?.message,
    "stroops (value not echoed) is not an integer");

  const vault = (mut = () => {}) => {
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
  };
  for (const mut of [
    (v) => { v.state.window.effective_spent = evil(); },
    (v) => { v.budgetRemaining = evil(); },
    (v) => { v.state.merchantWindows = { [M]: { effective_spent: evil() } }; },
    (v) => { v.state.pending = [{ amount: evil(), to: M, id: 1, expiresLedger: 9 }]; },
  ]) {
    ran = 0;
    assert.equal(stateMalformed(vault(mut)), true);
    assert.equal(ran, 0);
  }
  ran = 0;
  const v = vault();
  v.events = [{ kind: "spend", ledger: 1, amount: evil(), to: M,
    via: "spend", txHash: "abc" }];
  v.spentTotal = evil();
  const html = renderFleetPage(annotateFleet({
    vaults: [v],
    totals: { agents: 1, spends: 1, denials: 0, revoked: 0,
      approvalsApproved: 0, pending: 0 },
    indexedAt: "2026-12-26T00:00:00.000Z",
    coverage: { complete: true },
  }));
  assert.equal(ran, 0);
  assert.ok(html.includes("amount malformed"));
  assert.ok(!html.includes(SEED.slice(0, 32)));
});
