// Native x402 demo submission trust: demo/native-x402-demo.js used
// to poll rpc.sendTransaction's returned hash and only check for
// status ERROR. Probe (replicating its submitAndPoll lines): an RPC
// returning a FOREIGN tx hash that is SUCCESS made the demo PASS and
// write explorer evidence for a tx that was not the payment;
// TRY_AGAIN_LATER (nothing submitted) polled NOT_FOUND then threw a
// misleading "not confirmed"; an unknown getTransaction status was
// returned as-is with a junk hash; a transient poll error crashed;
// a send transport throw was hash-less (rerun = double settle).
// The demo honors TOLLGATE_RPC_URL (bring-your-own RPC), so the RPC
// is untrusted input for evidence purposes. src/vault.js
// invokeContract already had the discipline (locally computed hash,
// TRY_AGAIN_LATER/TX_UNCONFIRMED typed, transient poll tolerance);
// the live native evidence loop judges copy had not. Now both share
// submitAndConfirmTx: confirmation is only ever SUCCESS/FAILED for
// the locally computed hash of the envelope actually signed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { submitAndConfirmTx } from "../src/vault.js";

const LOCAL = "c".repeat(64);
const FOREIGN = "a".repeat(64);
const fakeTx = () => ({
  signed: false,
  sign() { this.signed = true; },
  hash: () => Buffer.from(LOCAL, "hex"),
});
const noSleep = async () => {};
const run = (rpcImpl, tx = fakeTx()) => submitAndConfirmTx(tx, {
  rpcImpl, signer: StellarSdk.Keypair.random(),
  pollAttempts: 3, pollIntervalMs: 0, sleepImpl: noSleep,
});

test("foreign sent.hash is ignored: polls and returns the local hash", async () => {
  const polled = [];
  const r = await run({
    sendTransaction: async () => ({ status: "PENDING", hash: FOREIGN }),
    getTransaction: async (h) => { polled.push(h); return { status: "SUCCESS", ledger: 7 }; },
  });
  assert.deepEqual(polled, [LOCAL]);
  assert.equal(r.hash, LOCAL);
  assert.equal(r.status, "SUCCESS");
  assert.equal(r.ledger, 7);
});

test("TRY_AGAIN_LATER throws retryable with local hash, never polls", async () => {
  let polls = 0;
  await assert.rejects(run({
    sendTransaction: async () => ({ status: "TRY_AGAIN_LATER", hash: FOREIGN }),
    getTransaction: async () => { polls++; return { status: "NOT_FOUND" }; },
  }), (e) => e.code === "TRY_AGAIN_LATER" && e.retryable === true && e.hash === LOCAL);
  assert.equal(polls, 0);
});

test("send ERROR throws named with local hash, never polls", async () => {
  let polls = 0;
  await assert.rejects(run({
    sendTransaction: async () => ({ status: "ERROR", hash: FOREIGN, errorResult: "tx_bad_auth" }),
    getTransaction: async () => { polls++; return { status: "SUCCESS" }; },
  }), (e) => e.code === "SEND_FAILED" && e.hash === LOCAL && /tx_bad_auth/.test(e.message));
  assert.equal(polls, 0);
});

test("send transport throw still confirms by local hash (no hash-less rerun)", async () => {
  const r = await run({
    sendTransaction: async () => { throw new Error("socket hang up"); },
    getTransaction: async (h) => ({ status: h === LOCAL ? "SUCCESS" : "NOT_FOUND", ledger: 9 }),
  });
  assert.equal(r.hash, LOCAL);
  assert.equal(r.status, "SUCCESS");
});

test("transient poll errors tolerated; FAILED returns with diagnostics", async () => {
  let n = 0;
  const r = await run({
    sendTransaction: async () => ({ status: "DUPLICATE", hash: FOREIGN }),
    getTransaction: async () => {
      if (++n < 2) throw new Error("ECONNRESET");
      return { status: "FAILED", ledger: 11, diagnosticEventsXdr: ["xdr"] };
    },
  });
  assert.equal(r.status, "FAILED");
  assert.equal(r.hash, LOCAL);
  assert.deepEqual(r.diagnosticEventsXdr, ["xdr"]);
});

test("unknown getTransaction status never confirms: TX_UNCONFIRMED with hash", async () => {
  await assert.rejects(run({
    sendTransaction: async () => ({ status: "PENDING", hash: "../../junk" }),
    getTransaction: async () => ({ status: "MAYBE", ledger: "x" }),
  }), (e) => e.code === "TX_UNCONFIRMED" && e.hash === LOCAL
    && /check this hash/.test(e.message));
});

test("demo uses the shared submitter, never sent.hash / raw sendTransaction", () => {
  const demo = readFileSync(new URL("../demo/native-x402-demo.js", import.meta.url), "utf8");
  assert.match(demo, /submitAndConfirmTx\(/);
  assert.doesNotMatch(demo, /sent\.hash/);
  assert.doesNotMatch(demo, /rpc\.sendTransaction/);
  assert.doesNotMatch(demo, /rpc\.getTransaction/);
});
