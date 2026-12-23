import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { getPending } from "../src/vault.js";
import { fetchVaultState } from "../src/indexer.js";

// get_pending returns Vec<PendingRequest> (id u64, to Address,
// amount i128, requested/expires u32), so scValToNative maps an
// honest queue to bigint/string/bigint/number/number. A malformed
// or compromised RPC can return type-confused XDR instead, and the
// bare Number()/BigInt() in getPending/fetchVaultState silently
// reinterpreted it into a real approval request: amount hex-string
// "0xe4e1c0" as 15000000 stroops, bool true as 1, vec[u32] as the
// amount, id hex-string/bool as 42/1, an id past the safe-integer
// range rounded to a different request, expires bool/vec[] as 0,
// a negative requested ledger, a bool/symbol payee — all flowing
// into notify/report/dashboard as fact, pendingError null. Refuse
// named instead: getPending throws, fetchVaultState rides the
// existing pendingError partial-coverage path.

const MERCHANT = StellarSdk.Keypair.random().publicKey();
const AGENT = StellarSdk.Keypair.random().publicKey();
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const u64 = (n) => StellarSdk.nativeToScVal(n, { type: "u64" });
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const entry = (over = {}) => {
  const f = { id: u64(1n), to: StellarSdk.Address.fromString(MERCHANT).toScVal(),
    amount: i128(20000000n), requested_ledger: u32(10),
    expires_ledger: u32(99), ...over };
  return StellarSdk.xdr.ScVal.scvMap(Object.entries(f).map(([k, v]) =>
    new StellarSdk.xdr.ScMapEntry({ key: sym(k), val: v })));
};
const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o)
  .map(([k, v]) => new StellarSdk.xdr.ScMapEntry(
    { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
const scI128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const scU32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const scBool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const rpcFor = (pendingVal) => ({
  getAccount: async (a) => new StellarSdk.Account(a, "0"),
  sendTransaction: async () => ({}), getTransaction: async () => ({}),
  simulateTransaction: async (tx) => {
    const fn = Buffer.from(
      tx.operations[0].func.invokeContract.functionName.bytes).toString();
    const ok = (v) => ({ result: { retval: v } });
    if (fn === "get_pending") return ok(pendingVal);
    if (fn === "get_policy") return ok(scMap({ per_tx_cap: scI128(10n), window_limit: scI128(100n), window_ledgers: scU32(100), approval_threshold: scI128(0n), revoked: scBool(false) }));
    if (fn === "window_state") return ok(scMap({ spent: scI128(0n), effective_spent: scI128(0n), tx_count: scU32(0) }));
    if (fn === "get_allowlist") return ok(StellarSdk.nativeToScVal([]));
    return ok(i128(0n)); // vault_balance: honest i128 bigint
  },
});
const pending = (v) => getPending(
  { contractId: CONTRACT, sourceAccount: AGENT, rpcImpl: rpcFor(v) });
const state = (v) => fetchVaultState(
  { contractId: CONTRACT, agent: AGENT, rpcImpl: rpcFor(v) });

const BAD = [
  vec([entry({ amount: str("0xe4e1c0") })]),
  vec([entry({ amount: str("20000000") })]),
  vec([entry({ amount: bool(true) })]),
  vec([entry({ amount: vec([u32(20000000)]) })]),
  vec([entry({ amount: u32(20000000) })]), // number, not i128 bigint
  vec([entry({ amount: i128(-5n) })]), // negative queued spend
  vec([entry({ amount: StellarSdk.nativeToScVal(1n << 127n, { type: "u128" }) })]),
  vec([entry({ id: str("0x2a") })]),
  vec([entry({ id: bool(true) })]),
  vec([entry({ id: u32(1) })]),
  vec([entry({ id: u64((1n << 60n) + 1n) })]), // Number() would round it
  vec([entry({ expires_ledger: bool(false) })]),
  vec([entry({ expires_ledger: str("0x63") })]),
  vec([entry({ expires_ledger: vec([]) })]),
  vec([entry({ expires_ledger: i128(99999999999999999999n) })]),
  vec([entry({ requested_ledger: StellarSdk.nativeToScVal(-5, { type: "i32" }) })]),
  vec([entry({ requested_ledger: bool(true) })]),
  vec([entry({ to: bool(true) })]),
  vec([entry({ to: sym("notanaddress") })]),
  vec([entry({ to: str("notanaddress") })]),
  entry(), // top level is a map, not a vec
  vec([bool(true)]), // entry is not a struct map
  vec([StellarSdk.xdr.ScVal.scvMap(
    [new StellarSdk.xdr.ScMapEntry({ key: sym("id"), val: u64(1n) })])]),
];

test("getPending refuses type-confused pending shapes named", async () => {
  for (const bad of BAD)
    await assert.rejects(() => pending(bad), /malformed pending/);
});

test("fetchVaultState names malformed pending in pendingError, never reinterprets", async () => {
  for (const bad of BAD) {
    const s = await state(bad);
    assert.deepEqual(s.pending, []);
    assert.match(s.pendingError, /malformed pending/);
  }
});

test("honest pending edges stay exact on both paths", async () => {
  const edge = vec([entry({
    id: u64(BigInt(Number.MAX_SAFE_INTEGER)), amount: i128(0n),
    requested_ledger: u32(4294967295), expires_ledger: u32(4294967295),
  }), entry({ id: u64(2n), amount: i128((1n << 127n) - 1n) })]);
  const [a, b] = await pending(edge);
  assert.equal(a.id, Number.MAX_SAFE_INTEGER);
  assert.equal(a.amountStroops, 0n);
  assert.equal(a.amountXlm, "0");
  assert.equal(a.requestedLedger, 4294967295);
  assert.equal(a.expiresLedger, 4294967295);
  assert.equal(a.to, MERCHANT);
  assert.equal(b.amountStroops, (1n << 127n) - 1n);
  const s = await state(edge);
  assert.equal(s.pendingError, null);
  assert.equal(s.pending[0].id, Number.MAX_SAFE_INTEGER);
  assert.equal(s.pending[0].amount, 0n);
  assert.equal(s.pending[1].amount, (1n << 127n) - 1n);
  assert.deepEqual(await pending(vec([])), []);
});
