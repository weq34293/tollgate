// OwnerClient checkTtl/maintainTtl option trust (2026-12-25 probe):
// the trailing {...opts} spread let a hand-built options object
// silently replace the client's identity — checkTtl({contractId})
// reported on a different vault, maintainTtl({contractId,
// signerKeypair}) fee-paid maintenance for that vault with another
// key, rpcImpl:undefined discarded the client's configured RPC for
// the public default, null/array options silently meant defaults,
// and a throwing option getter threw the seed itself. Identity is
// the constructor's; per-call options tune the pass only. An
// explicit rpcImpl override stays (existing delegate semantics).
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { OwnerClient } from "../src/vault.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const OTHER = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const SEED = "S" + "A".repeat(55);

function mockRpc() {
  const rpc = {
    calls: 0, accounts: [],
    async getLedgerEntries() {
      rpc.calls++;
      return { entries: [], latestLedger: 6_300_000 };
    },
    async getAccount(pub) {
      rpc.accounts.push(pub);
      return new StellarSdk.Account(pub, "1");
    },
    async simulateTransaction() { return { error: "mock sim fail" }; },
    async sendTransaction() {
      return { status: "PENDING", hash: "0".repeat(64) };
    },
    async getTransaction() { return { status: "SUCCESS", ledger: 6_300_001 }; },
  };
  return rpc;
}

function client(rpc) {
  return new OwnerClient({ contractId: VAULT,
    ownerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc });
}

test("checkTtl refuses contractId/signerKeypair overrides before any RPC", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  await assert.rejects(() => c.checkTtl({ contractId: OTHER }),
    /checkTtl option contractId.*constructor/);
  // Even the same id: identity is not a per-call option at all.
  await assert.rejects(() => c.checkTtl({ contractId: VAULT }),
    /checkTtl option contractId/);
  await assert.rejects(
    () => c.checkTtl({ signerKeypair: StellarSdk.Keypair.random() }),
    /checkTtl option signerKeypair/);
  assert.equal(rpc.calls, 0);
});

test("maintainTtl refuses contractId/signerKeypair overrides before any RPC", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  await assert.rejects(() => c.maintainTtl({ contractId: OTHER }),
    /maintainTtl option contractId.*constructor/);
  await assert.rejects(
    () => c.maintainTtl({ signerKeypair: StellarSdk.Keypair.random() }),
    /maintainTtl option signerKeypair.*owner/);
  assert.equal(rpc.calls, 0);
  assert.deepEqual(rpc.accounts, []);
});

test("checkTtl/maintainTtl refuse non-object options named, no silent defaults", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  for (const bad of [null, "x", [], 42]) {
    await assert.rejects(() => c.checkTtl(bad),
      /checkTtl options must be an object/);
    await assert.rejects(() => c.maintainTtl(bad),
      /maintainTtl options must be an object/);
  }
  assert.equal(rpc.calls, 0);
});

test("checkTtl/maintainTtl snapshot options: throwing getters and unknown keys never echo", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  const getter = { get merchants() { throw new Error(SEED); } };
  await assert.rejects(() => c.checkTtl(getter), (e) => {
    assert.match(e.message, /checkTtl option merchants must be readable/);
    assert.ok(!e.message.includes(SEED));
    return true;
  });
  await assert.rejects(() => c.maintainTtl({ merchantz: [] }),
    /unknown maintainTtl option merchantz/);
  await assert.rejects(() => c.checkTtl({ [SEED]: 1 }), (e) => {
    assert.match(e.message, /unknown checkTtl option/);
    assert.ok(!e.message.includes(SEED));
    return true;
  });
  assert.equal(rpc.calls, 0);
});

test("rpcImpl:undefined keeps the client RPC; explicit rpcImpl still overrides", async () => {
  const rpc = mockRpc();
  const c = client(rpc);
  const r = await c.checkTtl({ rpcImpl: undefined, includeTokenBalance: false });
  assert.equal(r.contractId, VAULT);
  assert.equal(rpc.calls, 2); // discovery + tracked, via the client RPC
  const other = mockRpc();
  const r2 = await c.checkTtl({ rpcImpl: other, includeTokenBalance: false });
  assert.equal(r2.contractId, VAULT);
  assert.equal(other.calls, 2);
  assert.equal(rpc.calls, 2);
});
