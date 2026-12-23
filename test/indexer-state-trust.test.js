import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchVaultState, indexFleet } from "../src/indexer.js";
import { renderFleetPage } from "../src/dashboard.js";

// fetchVaultState's optional reads (approval queue, merchant caps)
// used catch-all handlers: an RPC transport failure or a non-legacy
// simulation error read exactly like a pre-approval / pre-merchant-cap
// vault — pending queue "empty", sub-budgets "none", fleet coverage
// still complete. An owner could miss a queued approval (it expires
// unseen) and the preview's current policy lost its caps, with no
// lower-bound label anywhere. Only the host's "non-existent contract
// function" report is the legacy-vault signal; everything else must
// ride along as named partial state and break coverage completeness.

const agent = StellarSdk.Keypair.random().publicKey();
const merchant = StellarSdk.Keypair.random().publicKey();
const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const ok = (v) => ({ result: { retval: StellarSdk.nativeToScVal(v) } });

const scMap = (o) => StellarSdk.xdr.ScVal.scvMap(Object.entries(o)
  .map(([k, v]) => new StellarSdk.xdr.ScMapEntry(
    { key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v })));
const scI128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const scU32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const scBool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
// fail: { [method]: "transport" | "sim-other" | "missing" }
function stubRpc(fail = {}) {
  return {
    getAccount: async (a) => new StellarSdk.Account(a, "0"),
    simulateTransaction: async (tx) => {
      const fn = Buffer.from(
        tx.operations[0].func.invokeContract.functionName.bytes).toString();
      const mode = fail[fn];
      if (mode === "transport") throw new Error("fetch failed: ECONNRESET");
      if (mode === "sim-other")
        return { error: "HostError: Error(Storage, MissingValue) entry expired" };
      if (mode === "missing")
        return { error: `HostError: trying to invoke non-existent contract function ${fn}` };
      if (fn === "get_policy") return { result: { retval: scMap({ per_tx_cap: scI128(10n), window_limit: scI128(100n), window_ledgers: scU32(100), approval_threshold: scI128(0n), revoked: scBool(false) }) } };
      if (fn === "window_state") return { result: { retval: scMap({ spent: scI128(0n), effective_spent: scI128(0n), tx_count: scU32(0) }) } };
      // Honest i128 answers decode to bigint (strict sim decoder).
      if (fn === "vault_balance")
        return { result: { retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) } };
      if (fn === "get_allowlist") return ok([merchant]);
      if (fn === "get_pending")
        // Honest contract shape: id u64 / amount i128 decode to
        // bigint, ledgers u32 to number (strict pending decoder).
        return { result: { retval: StellarSdk.xdr.ScVal.scvVec([
          StellarSdk.xdr.ScVal.scvMap([
            ["id", StellarSdk.nativeToScVal(1n, { type: "u64" })],
            ["to", StellarSdk.Address.fromString(merchant).toScVal()],
            ["amount", StellarSdk.nativeToScVal(5n, { type: "i128" })],
            ["requested_ledger", StellarSdk.nativeToScVal(10, { type: "u32" })],
            ["expires_ledger", StellarSdk.nativeToScVal(99, { type: "u32" })],
          ].map(([k, v]) => new StellarSdk.xdr.ScMapEntry({
            key: StellarSdk.nativeToScVal(k, { type: "symbol" }), val: v }))),
        ]) } };
      if (fn === "get_merchant_cap")
        return { result: { retval: StellarSdk.nativeToScVal(50n, { type: "i128" }) } };
      if (fn === "merchant_window_state") return { result: { retval: scMap({ spent: scI128(0n) }) } };
      return ok(0);
    },
  };
}
const state = (fail) => fetchVaultState({ contractId, agent, rpcImpl: stubRpc(fail) });

test("pending-queue read failure is named partial state, legacy vault is not", async () => {
  const good = await state({});
  assert.equal(good.pending.length, 1);
  assert.equal(good.pendingError, null);

  for (const mode of ["transport", "sim-other"]) {
    const s = await state({ get_pending: mode });
    assert.deepEqual(s.pending, [], mode);
    assert.match(s.pendingError, /ECONNRESET|MissingValue/, mode);
  }
  // Pre-approval vault: no get_pending method — empty queue, no error.
  const legacy = await state({ get_pending: "missing" });
  assert.deepEqual(legacy.pending, []);
  assert.equal(legacy.pendingError, null);
});

test("merchant-cap read failure is named; a window-read failure keeps the cap", async () => {
  const good = await state({});
  assert.equal(good.merchantCaps[merchant], 50n);
  assert.equal(good.merchantCapsError, null);

  const dark = await state({ get_merchant_cap: "transport" });
  assert.deepEqual(dark.merchantCaps, {});
  assert.match(dark.merchantCapsError, /ECONNRESET/);

  const legacy = await state({ get_merchant_cap: "missing" });
  assert.deepEqual(legacy.merchantCaps, {});
  assert.equal(legacy.merchantCapsError, null);

  // Cap read fine, its window read dies: the cap is real policy and
  // must not vanish with the window; the gap is named instead.
  const partial = await state({ merchant_window_state: "transport" });
  assert.equal(partial.merchantCaps[merchant], 50n);
  assert.match(partial.merchantCapsError, /ECONNRESET/);
});

test("partial optional reads break fleet coverage and show on the dashboard", async () => {
  const registry = [{ name: "v", contractId, agent, asset: "XLM" }];
  const fleet = await indexFleet(registry, {
    fetchState: () => state({ get_pending: "transport",
      get_merchant_cap: "sim-other" }),
    fetchEvents: async () => [],
    fetchDenialsImpl: async () => ({ denials: [], coverage: {
      complete: true, pagesFetched: 1, truncated: false, error: null } }),
  });
  assert.equal(fleet.coverage.complete, false);
  assert.equal(fleet.coverage.pendingUnavailable, 1);
  assert.equal(fleet.coverage.merchantCapsUnavailable, 1);
  assert.equal(fleet.totals.pendingUnavailable, 1);
  assert.equal(fleet.totals.merchantCapsUnavailable, 1);
  const html = renderFleetPage(fleet);
  assert.match(html, /approval queue unavailable/);
  assert.match(html, /merchant caps unavailable/);

  const clean = await indexFleet(registry, {
    fetchState: () => state({ get_pending: "missing",
      get_merchant_cap: "missing" }),
    fetchEvents: async () => [],
    fetchDenialsImpl: async () => ({ denials: [], coverage: {
      complete: true, pagesFetched: 1, truncated: false, error: null } }),
  });
  assert.equal(clean.coverage.complete, true);
  assert.equal(clean.coverage.pendingUnavailable, 0);
  assert.equal(clean.coverage.merchantCapsUnavailable, 0);
});
