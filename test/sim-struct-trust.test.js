import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchVaultState, summarizeFleet } from "../src/indexer.js";

// get_policy / window_state / merchant_window_state return structs
// on-chain (i128 amounts, u32 ledgers/counts, bool kill-switches,
// Address identities), so scValToNative maps an honest answer to
// bigint / number / boolean / StrKey string. fetchVaultState used
// to pass the structs through raw, and bare BigInt()/Number() at
// the consumers silently reinterpreted type-confused RPC XDR into
// real policy/window fact: per_tx_cap hex-string as a 2 XLM cap,
// window_limit bool-false/vec[] as limit 0, approval_threshold
// hex "0x0" as no approval tier, effective_spent bool-false/hex
// as 0 spent (budgetRemaining back to the full limit), negative
// spent inflating budgetRemaining past the limit, a past-i128
// u128 window_limit as a limit the contract cannot hold, owner
// bool / token vec[] riding into preview/token filters — all with
// merchantCapsError null and dashboard stateMalformed false (fake
// green). Refuse named instead: malformed policy/window/allowlist
// throw (indexFleet stateError, coverage incomplete), a malformed
// merchant window rides merchantCapsError with the cap kept.
// Legacy structs missing newer optional fields keep their exact
// defaults (threshold/max-txs/expires 0, paused/revoked false,
// effective_spent = spent).

const MERCHANT = StellarSdk.Keypair.random().publicKey();
const AGENT = StellarSdk.Keypair.random().publicKey();
const OWNER = StellarSdk.Keypair.random().publicKey();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const map = (obj) => StellarSdk.xdr.ScVal.scvMap(Object.entries(obj)
  .map(([k, v]) => new StellarSdk.xdr.ScMapEntry({ key: sym(k), val: v })));
const I128_MAX = (1n << 127n) - 1n;
const U32_MAX = 4294967295;

const honestPolicy = () => ({
  owner: addr(OWNER), agent: addr(AGENT), token: addr(TOKEN),
  per_tx_cap: i128(20000000n), approval_threshold: i128(0n),
  window_limit: i128(100000000n), window_ledgers: u32(17280),
  max_txs_per_window: u32(20), expires_ledger: u32(0),
  revoked: bool(false), paused: bool(false),
});
const honestWindow = () => ({
  window_start_ledger: u32(100), spent: i128(10000000n),
  prev_spent: i128(0n), tx_count: u32(1), prev_tx_count: u32(0),
  effective_spent: i128(10000000n),
});
const honestMW = () => ({
  window_start_ledger: u32(100), spent: i128(5000000n),
  prev_spent: i128(0n), effective_spent: i128(5000000n),
});

const rpcFor = (mut = () => {}) => ({
  getAccount: async (a) => new StellarSdk.Account(a, "0"),
  simulateTransaction: async (tx) => {
    const fn = Buffer.from(
      tx.operations[0].func.invokeContract.functionName.bytes).toString();
    const ok = (v) => ({ result: { retval: v } });
    const p = honestPolicy(), w = honestWindow(), mw = honestMW();
    const extra = mut(p, w, mw) ?? {};
    if (fn === "get_policy") return ok(extra.policy ?? map(p));
    if (fn === "window_state") return ok(extra.window ?? map(w));
    if (fn === "vault_balance") return ok(i128(500000000n));
    if (fn === "get_allowlist")
      return ok(extra.allowlist ?? vec([addr(MERCHANT)]));
    if (fn === "get_pending") return ok(vec([]));
    if (fn === "get_merchant_cap") return ok(i128(30000000n));
    if (fn === "merchant_window_state") return ok(extra.mw ?? map(mw));
    return ok(i128(0n));
  },
});
const state = (mut) => fetchVaultState(
  { contractId: CONTRACT, agent: AGENT, rpcImpl: rpcFor(mut) });

test("fetchVaultState refuses type-confused policy/window fields named", async () => {
  const badPolicy = [
    (p) => { p.per_tx_cap = str("0x1312d00"); },
    (p) => { p.per_tx_cap = bool(true); },
    (p) => { p.per_tx_cap = i128(-5n); },
    (p) => { p.window_limit = bool(false); },
    (p) => { p.window_limit = vec([]); },
    (p) => { p.window_limit = StellarSdk.nativeToScVal(1n << 127n, { type: "u128" }); },
    (p) => { p.approval_threshold = str("0x0"); },
    (p) => { p.window_ledgers = str("0x4380"); },
    (p) => { p.window_ledgers = u32(0); },
    (p) => { p.max_txs_per_window = bool(false); },
    (p) => { p.expires_ledger = vec([u32(0)]); },
    (p) => { p.revoked = u32(0); },
    (p) => { p.paused = sym("yes"); },
    (p) => { p.owner = bool(true); },
    (p) => { p.agent = sym("agent"); },
    (p) => { p.token = vec([]); },
    (p) => { delete p.per_tx_cap; },
    (p) => { delete p.window_limit; },
  ];
  for (const mut of badPolicy)
    await assert.rejects(() => state((p) => mut(p)),
      /malformed simulation: policy/);
  await assert.rejects(() => state(() => ({ policy: sym("policy") })),
    /malformed simulation: policy/);
  const badWindow = [
    (w) => { w.effective_spent = bool(false); },
    (w) => { w.effective_spent = str("0x0"); },
    (w) => { w.spent = i128(-10000000n); },
    (w) => { w.prev_spent = vec([]); },
    (w) => { w.tx_count = str("0x1"); },
    (w) => { w.prev_tx_count = bool(false); },
    (w) => { w.window_start_ledger = str("100"); },
    (w) => { delete w.spent; },
    (w) => { delete w.tx_count; },
  ];
  for (const mut of badWindow)
    await assert.rejects(() => state((p, w) => mut(w)),
      /malformed simulation: window/);
  await assert.rejects(() => state(() => ({ window: vec([]) })),
    /malformed simulation: window/);
  // Allowlist is the same simulation surface: a string/bool entry
  // must not become a merchant (or throw unnamed from fromString).
  await assert.rejects(
    () => state(() => ({ allowlist: vec([bool(true)]) })),
    /malformed simulation: allowlist/);
  await assert.rejects(
    () => state(() => ({ allowlist: str(MERCHANT) })),
    /malformed simulation: allowlist/);
});

test("malformed merchant window names merchantCapsError, cap kept", async () => {
  for (const mut of [
    (mw) => { mw.effective_spent = bool(false); },
    (mw) => { mw.effective_spent = str("0x0"); },
    (mw) => { mw.spent = i128(-1n); },
    (mw) => { delete mw.spent; },
  ]) {
    const s = await state((p, w, mw) => mut(mw));
    assert.equal(s.merchantCaps[MERCHANT], 30000000n);
    assert.deepEqual(s.merchantWindows, {});
    assert.match(s.merchantCapsError, /malformed simulation: merchant window/);
  }
  const s = await state(() => ({ mw: sym("window") }));
  assert.match(s.merchantCapsError, /malformed simulation: merchant window/);
});

test("honest/legacy struct edges stay exact; no bare field conversion left", async () => {
  const s = await state();
  assert.equal(s.policy.per_tx_cap, 20000000n);
  assert.equal(s.policy.window_limit, 100000000n);
  assert.equal(s.policy.window_ledgers, 17280);
  assert.equal(s.policy.revoked, false);
  assert.equal(s.policy.owner, OWNER);
  assert.equal(s.policy.token, TOKEN);
  assert.equal(s.window.effective_spent, 10000000n);
  assert.equal(s.merchantWindows[MERCHANT].effective_spent, 5000000n);
  assert.equal(s.merchantCapsError, null);
  assert.deepEqual(s.allowlist, [MERCHANT]);
  // Legacy struct: newer optional fields absent keep exact defaults.
  const legacy = await state((p, w, mw) => {
    delete p.approval_threshold; delete p.max_txs_per_window;
    delete p.expires_ledger; delete p.paused;
    delete w.effective_spent; delete w.prev_spent;
    delete w.prev_tx_count; delete w.window_start_ledger;
    delete mw.effective_spent; delete mw.prev_spent;
  });
  assert.equal(legacy.policy.approval_threshold, 0n);
  assert.equal(legacy.policy.max_txs_per_window, 0);
  assert.equal(legacy.policy.expires_ledger, 0);
  assert.equal(legacy.policy.paused, false);
  assert.equal(legacy.window.effective_spent, legacy.window.spent);
  assert.equal(legacy.merchantWindows[MERCHANT].effective_spent, 5000000n);
  // Honest extremes exact: i128-max amounts, u32-max ledgers/counts.
  const max = await state((p, w) => {
    p.per_tx_cap = i128(I128_MAX); p.window_limit = i128(I128_MAX);
    p.window_ledgers = u32(U32_MAX); p.expires_ledger = u32(U32_MAX);
    w.spent = i128(I128_MAX); w.effective_spent = i128(I128_MAX);
    w.tx_count = u32(U32_MAX);
  });
  assert.equal(max.policy.window_limit, I128_MAX);
  assert.equal(max.policy.window_ledgers, U32_MAX);
  assert.equal(max.window.tx_count, U32_MAX);
  // summarizeFleet must not reinterpret a hand-built malformed
  // state either: budget left is null (malformed), never a number
  // minted from hex/bool fields.
  const v = { asset: "XLM", events: [], denials: [],
    state: { policy: { window_limit: "0x5f5e100", revoked: false },
      window: { effective_spent: false }, pending: [] } };
  summarizeFleet([v]);
  assert.equal(v.budgetRemaining, null);
  // Demo/verify reads of the same structs share the strict
  // decoders; a bare BigInt(policy.…)/Number(window.…) anywhere in
  // src/demo reopens the reinterpretation (verify-live bool-false
  // effective_spent read as 0 spent, isolable, exit green).
  for (const f of ["src/indexer.js", "demo/verify-live.js",
                   "demo/native-x402-demo.js", "demo/fleet-native-demo.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/BigInt\((policy|window|merchantWindow|windowBefore|windowAfter)\./.test(src), f);
    assert.ok(!/Number\((policy|window|merchantWindow|windowBefore|windowAfter)\./.test(src), f);
  }
});
