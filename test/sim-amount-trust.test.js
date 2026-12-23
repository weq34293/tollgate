import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { getMerchantCap } from "../src/vault.js";
import { fetchVaultState } from "../src/indexer.js";

// get_merchant_cap / vault_balance return i128 on-chain, so
// scValToNative maps an honest answer to a non-negative bigint.
// A malformed or compromised RPC can return type-confused XDR
// instead, and bare BigInt() silently reinterpreted it into a real
// cap/balance: hex/digit string, bool true (1 stroop), vec[u32]
// and u32 as 15000000; bool false / vec[] / negative i128 cap as
// 0 = "no sub-budget" with merchantCapsError null (the guard
// vanished from the preview's current policy); bool false / vec[]
// balance as 0; a past-i128 u128 as a cap/balance the contract
// cannot hold; a symbol threw an unnamed SyntaxError. Refuse
// named instead: getMerchantCap and a malformed balance throw,
// a malformed cap rides merchantCapsError partial coverage.

const MERCHANT = StellarSdk.Keypair.random().publicKey();
const AGENT = StellarSdk.Keypair.random().publicKey();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const I128_MAX = (1n << 127n) - 1n;

const BAD = [
  str("0xe4e1c0"), str("15000000"), bool(true), bool(false),
  vec([u32(15000000)]), vec([]), sym("cap"), u32(15000000),
  i128(-5n), StellarSdk.nativeToScVal(1n << 127n, { type: "u128" }),
];

const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o)
  .map(([k, v]) => new StellarSdk.xdr.ScMapEntry(
    { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
const scI128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const scU32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const scBool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const rpcFor = (capVal, balVal = i128(20000000n)) => ({
  getAccount: async (a) => new StellarSdk.Account(a, "0"),
  sendTransaction: async () => ({}), getTransaction: async () => ({}),
  simulateTransaction: async (tx) => {
    const fn = Buffer.from(
      tx.operations[0].func.invokeContract.functionName.bytes).toString();
    const ok = (v) => ({ result: { retval: v } });
    if (fn === "get_merchant_cap") return ok(capVal);
    if (fn === "vault_balance") return ok(balVal);
    if (fn === "get_policy") return ok(scMap({ per_tx_cap: scI128(10n), window_limit: scI128(100n), window_ledgers: scU32(100), approval_threshold: scI128(0n), revoked: scBool(false) }));
    if (fn === "window_state") return ok(scMap({ spent: scI128(0n), effective_spent: scI128(0n), tx_count: scU32(0) }));
    if (fn === "get_allowlist")
      return ok(StellarSdk.nativeToScVal([MERCHANT]));
    if (fn === "get_pending") return ok(vec([]));
    if (fn === "merchant_window_state") return ok(scMap({ spent: scI128(0n), effective_spent: scI128(0n) }));
    return ok(i128(0n));
  },
});
const cap = (v) => getMerchantCap(
  { contractId: CONTRACT, merchant: MERCHANT, sourceAccount: AGENT,
    rpcImpl: rpcFor(v) });
const state = (capVal, balVal) => fetchVaultState(
  { contractId: CONTRACT, agent: AGENT, rpcImpl: rpcFor(capVal, balVal) });

test("getMerchantCap refuses type-confused cap shapes named", async () => {
  for (const bad of BAD)
    await assert.rejects(() => cap(bad), /malformed simulation: merchant cap/);
});

test("fetchVaultState: malformed cap names merchantCapsError, malformed balance throws named", async () => {
  for (const bad of BAD) {
    const s = await state(bad);
    assert.deepEqual(s.merchantCaps, {});
    assert.match(s.merchantCapsError, /malformed simulation: merchant cap/);
    await assert.rejects(() => state(i128(0n), bad),
      /malformed simulation: vault balance/);
  }
});

test("honest cap/balance edges stay exact; no bare BigInt(readCall) left", async () => {
  assert.deepEqual(await cap(i128(0n)),
    { ok: true, capStroops: 0n, capXlm: "0" }); // cap 0 = no cap
  const max = await cap(i128(I128_MAX));
  assert.equal(max.capStroops, I128_MAX);
  const s = await state(i128(15000000n), i128(I128_MAX));
  assert.equal(s.merchantCaps[MERCHANT], 15000000n);
  assert.equal(s.merchantCapsError, null);
  assert.equal(s.balance, I128_MAX);
  const zero = await state(i128(0n), i128(0n));
  assert.deepEqual(zero.merchantCaps, {}); // honest no-cap, no error
  assert.equal(zero.merchantCapsError, null);
  assert.equal(zero.balance, 0n);
  // The demo/verify-live reads of the same two methods share the
  // strict decoder; a bare BigInt(await readCall(...)) anywhere in
  // src/demo reopens the reinterpretation (verify-live bool-false
  // cap read as "no sub-budget" SKIP, exit green).
  for (const f of ["src/vault.js", "src/indexer.js", "demo/verify-live.js",
                   "demo/native-x402-demo.js", "demo/fleet-native-demo.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/BigInt\(await readCall/.test(src), f);
    assert.ok(!/BigInt\(balance\)/.test(src), f);
  }
});
