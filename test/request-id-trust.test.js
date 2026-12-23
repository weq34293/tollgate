import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient } from "../src/vault.js";

// request_spend returns u64 on-chain (ids start at 1 and only
// increase), so scValToNative maps an honest confirmed return
// value to a bigint >= 1. A malformed or compromised RPC can
// answer getTransaction SUCCESS with type-confused XDR instead,
// and bare Number(scValToNative(...)) silently reinterpreted it
// into a real approval request id: hex/digit string, bool true,
// vec[u32] and u32 as id 7/1, bool false / vec[] / void / u64 0
// as id 0 (never issued), a negative i128 as id -5, a symbol as
// NaN, an id past the safe-integer range rounded onto a
// DIFFERENT request's id — flowing to the agent/MCP caller as
// the id to approve/reject, with ok:true. A missing returnValue
// threw an unnamed TypeError. Refuse named instead, carrying
// the confirmed tx hash: the request may already be queued
// on-chain, so the caller must check getPending() before any
// retry (a blind retry queues a duplicate). A wider-integer
// bigint in range stays accepted (value-exact, same convention
// as decodeSimAmount / decodePendingQueue).

const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const MERCHANT = StellarSdk.Keypair.random().publicKey();
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const u64 = (n) => StellarSdk.nativeToScVal(n, { type: "u64" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const BAD = [
  str("0x7"), str("7"), bool(true), bool(false),
  vec([u32(7)]), vec([]), u32(7), sym("id"),
  StellarSdk.xdr.ScVal.scvVoid(),
  i128(-5n), u64(0n), u64(MAX_SAFE + 2n), u64(2n ** 64n - 1n),
  undefined,
];

const rpcFor = (returnValue) => ({
  async getAccount(pub) { return new StellarSdk.Account(pub, "7"); },
  async simulateTransaction() {
    return {
      _parsed: true, minResourceFee: "1000",
      result: { auth: [], retval: u64(7n) },
      transactionData: new StellarSdk.SorobanDataBuilder()
        .setResourceFee(1000),
    };
  },
  async sendTransaction(tx) {
    return { status: "PENDING",
      hash: Buffer.from(tx.hash()).toString("hex") };
  },
  async getTransaction() {
    return { status: "SUCCESS", ledger: 6300001, returnValue };
  },
});
const request = (returnValue) => new VaultClient({
  contractId: CONTRACT,
  agentKeypair: StellarSdk.Keypair.random(),
  rpcImpl: rpcFor(returnValue),
}).requestSpend({ to: MERCHANT, amountXlm: "2" });

test("requestSpend refuses type-confused return values named, with the confirmed hash", async () => {
  for (const bad of BAD) {
    await assert.rejects(() => request(bad), (e) => {
      assert.match(e.message,
        /malformed return value: request id has the wrong shape/);
      assert.equal(e.code, "MALFORMED_RETURN_VALUE");
      assert.match(e.hash, /^[0-9a-f]{64}$/);
      assert.match(e.message, /getPending\(\) before retrying/);
      return true;
    });
  }
});

test("honest request ids stay exact, incl. 1 and the safe-integer edge", async () => {
  for (const id of [1n, 7n, MAX_SAFE]) {
    const r = await request(u64(id));
    assert.equal(r.ok, true);
    assert.equal(r.requestId, Number(id));
    assert.match(r.hash, /^[0-9a-f]{64}$/);
  }
  // Wider-integer bigint in range: value-exact, accepted like
  // the other strict decoders accept it.
  assert.equal((await request(i128(7n))).requestId, 7);
});

test("no bare Number/BigInt(scValToNative(...)) left in src/demo/scripts/examples", () => {
  for (const dir of ["src", "demo", "scripts", "examples"]) {
    for (const f of readdirSync(new URL(`../${dir}`, import.meta.url))) {
      if (!f.endsWith(".js")) continue;
      const src = readFileSync(
        new URL(`../${dir}/${f}`, import.meta.url), "utf8");
      assert.ok(!/(?:Number|BigInt)\(\s*StellarSdk\.scValToNative/.test(src),
        `${dir}/${f}`);
    }
  }
});
