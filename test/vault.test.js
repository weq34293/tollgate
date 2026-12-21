import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { toStroops, fromStroops, DENY_REASONS, OwnerClient, VaultClient, invokeContract } from "../src/vault.js";
import { vaultFromEnv } from "../src/mcp.js";
import { parseStroops } from "../src/lint.js";
test("stroops conversion is exact", () => {
  assert.equal(toStroops("1.5"), 15000000n);
  assert.equal(toStroops(2), 20000000n);
  assert.equal(toStroops("0.0000001"), 1n);
  assert.equal(fromStroops(15000000n), "1.5");
  assert.equal(fromStroops(20000000n), "2");
});
test("rejects more than 7 decimals and junk", () => {
  assert.throws(() => toStroops("0.00000001"));
  assert.throws(() => toStroops("abc"));
  assert.throws(() => toStroops("-1"));
});
test("amount representation never changes the spend verdict (one parser everywhere)", () => {
  // The simulator/linter accept these exact forms; the live spend path
  // must too, or a policy that lints+simulates fails at spend time.
  // 1 stroop as a JS number is the sharpest case: String(0.0000001)
  // is "1e-7".
  for (const [v, stroops] of [
    [0.0000001, 1n], ["1e-7", 1n], [".5", 5_000_000n], ["1.", 10_000_000n],
    ["+1", 10_000_000n], [" 1.5 ", 15_000_000n], ["1.00000000", 10_000_000n],
    ["2.5e1", 250_000_000n], [0, 0n], ["0.0000000", 0n],
  ]) {
    assert.equal(toStroops(v), stroops, `toStroops(${JSON.stringify(v)})`);
    assert.equal(parseStroops(v), stroops, `lint parseStroops(${JSON.stringify(v)})`);
  }
  // Sub-stroop / junk / negative / non-finite still reject loud.
  for (const v of ["1e-8", "0.00000001", "-1e-7", "", "1,000", "0x10",
                   NaN, Infinity, null, undefined, true, {}, []]) {
    assert.throws(() => toStroops(v), undefined, `toStroops(${String(v)})`);
  }
  assert.throws(() => toStroops("1e-8"), /7 decimals/);
});

test("toStroops enforces the contract i128 bound instead of deferring to the SDK", () => {
  const I128_MAX = 2n ** 127n - 1n;
  assert.equal(toStroops(fromStroops(I128_MAX)), I128_MAX);
  assert.throws(() => toStroops(fromStroops(I128_MAX + 1n)), /i128/);
  assert.throws(() => toStroops("1e40"), /i128/);
});

test("every contract error code has a machine-readable reason", () => {
  for (let i = 1; i <= 20; i++) {
    assert.ok(DENY_REASONS[i].code && DENY_REASONS[i].message && DENY_REASONS[i].fix, `code ${i}`);
  }
  assert.equal(DENY_REASONS[12].code, "ALLOWLIST_TOO_LARGE");
  assert.equal(DENY_REASONS[13].code, "SELF_DEALING");
  assert.equal(DENY_REASONS[14].code, "MERCHANT_CAP_EXCEEDED");
  assert.equal(DENY_REASONS[15].code, "APPROVAL_REQUIRED");
  assert.match(DENY_REASONS[15].fix, /requestSpend/);
  assert.equal(DENY_REASONS[16].code, "PENDING_NOT_FOUND");
  assert.equal(DENY_REASONS[17].code, "PENDING_EXPIRED");
  assert.equal(DENY_REASONS[18].code, "APPROVAL_QUEUE_FULL");
  assert.equal(DENY_REASONS[19].code, "UNSUPPORTED_AUTH_CONTEXT");
  assert.equal(DENY_REASONS[20].code, "UNSUPPORTED_AGENT_KEY");
});

test("OwnerClient maps every owner method to its contract call", async () => {
  const calls = [];
  const owner = StellarSdk.Keypair.random();
  const client = new OwnerClient({
    contractId: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
    ownerKeypair: owner,
    invokeImpl: async (c) => { calls.push(c); return { ok: true, hash: "h" }; },
  });
  const merchant = StellarSdk.Keypair.random().publicKey();
  await client.deposit("10"); await client.withdraw("1");
  await client.setAllowlist([merchant]);
  await client.addMerchant(merchant); await client.removeMerchant(merchant);
  await client.updateLimits({ perTxCapXlm: "2", windowLimitXlm: "5",
    maxTxsPerWindow: 20, expiresLedger: 999999, approvalThresholdXlm: "1" });
  await client.pause(); await client.unpause(); await client.revoke();
  await client.rotateAgent(StellarSdk.Keypair.random().publicKey());
  await client.setMerchantCap(merchant, "1.5");
  await client.approveSpend(3); await client.rejectSpend(4);
  assert.deepEqual(calls.map((c) => c.method), [
    "deposit", "withdraw", "set_allowlist", "add_merchant",
    "remove_merchant", "update_limits", "pause", "unpause", "revoke",
    "rotate_agent", "set_merchant_cap", "approve_spend", "reject_spend"]);
  assert.ok(calls.every((c) => c.signer === owner));
  // amounts are exact stroops i128, ids u64, limits u32 in place
  assert.equal(StellarSdk.scValToNative(calls[0].args[0]), 100000000n);
  assert.equal(StellarSdk.scValToNative(calls[5].args[2]), 20);
  assert.equal(StellarSdk.scValToNative(calls[11].args[0]), 3n);
  assert.throws(() => client.setAllowlist("nope"), /array/);
  await assert.rejects(async () => client.deposit("1.00000001"), /7 decimals/);
});

test("OwnerClient.updateLimits refuses a dead approval tier before sending", async () => {
  // The contract accepts approval_threshold >= per_tx_cap silently
  // (update_limits only rejects cap<=0 / window<cap / threshold<0),
  // but validate() denies amount>cap (#5) long before the approval
  // check (#15), so no spend ever queues: the owner believes large
  // spends need approval and they do not. Lint warns
  // (APPROVAL_TIER_DEAD) and the recommender never emits it; the
  // owner write path must not put it on-chain either.
  const calls = [];
  const client = new OwnerClient({
    contractId: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
    ownerKeypair: StellarSdk.Keypair.random(),
    invokeImpl: async (c) => { calls.push(c); return { ok: true, hash: "h" }; },
  });
  const base = { perTxCapXlm: "2", windowLimitXlm: "5",
    maxTxsPerWindow: 20, expiresLedger: 999999 };
  for (const approvalThresholdXlm of ["2", "3", "2.0000001"]) {
    await assert.rejects(
      async () => client.updateLimits({ ...base, approvalThresholdXlm }),
      /approvalThresholdXlm.*never|dead/i,
      `threshold ${approvalThresholdXlm} >= cap 2 must refuse`);
  }
  assert.equal(calls.length, 0, "nothing was sent");
  // A live tier (below cap) and an explicitly disabled tier ("0")
  // still go through unchanged.
  await client.updateLimits({ ...base, approvalThresholdXlm: "1.9999999" });
  await client.updateLimits({ ...base, approvalThresholdXlm: "0" });
  assert.equal(calls.length, 2);
  assert.equal(StellarSdk.scValToNative(calls[0].args[4]), 19999999n);
  assert.equal(StellarSdk.scValToNative(calls[1].args[4]), 0n);
});

test("OwnerClient.updateLimits mirrors the #10 rules client-side with named errors", async () => {
  const calls = [];
  const client = new OwnerClient({
    contractId: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
    ownerKeypair: StellarSdk.Keypair.random(),
    invokeImpl: async (c) => { calls.push(c); return { ok: true, hash: "h" }; },
  });
  const base = { perTxCapXlm: "2", windowLimitXlm: "5", maxTxsPerWindow: 20,
    expiresLedger: 999999, approvalThresholdXlm: "1" };
  await assert.rejects(async () => client.updateLimits(
    { ...base, perTxCapXlm: "0" }), /perTxCapXlm/);
  await assert.rejects(async () => client.updateLimits(
    { ...base, windowLimitXlm: "1.9999999" }), /windowLimitXlm/);
  // u32 fields: named field errors, not raw SDK/BigInt messages.
  for (const [patch, field] of [
    [{ maxTxsPerWindow: -1 }, /maxTxsPerWindow/],
    [{ maxTxsPerWindow: 1.5 }, /maxTxsPerWindow/],
    [{ maxTxsPerWindow: 4294967296 }, /maxTxsPerWindow/],
    [{ expiresLedger: -5 }, /expiresLedger/],
    [{ expiresLedger: "soon" }, /expiresLedger/],
    [{ expiresLedger: 4294967296 }, /expiresLedger/],
  ]) {
    await assert.rejects(async () => client.updateLimits({ ...base, ...patch }),
      field, JSON.stringify(patch));
  }
  assert.equal(calls.length, 0, "nothing was sent");
  // Boundary values the contract accepts still pass: maxTxs 0 =
  // unlimited, expiresLedger 0 = never expires, u32 max.
  await client.updateLimits({ ...base, maxTxsPerWindow: 0, expiresLedger: 0 });
  await client.updateLimits({ ...base, maxTxsPerWindow: 4294967295,
    expiresLedger: 4294967295 });
  assert.equal(calls.length, 2);
});

test("approve/reject spend id is validated as u64 with a named error", async () => {
  const calls = [];
  const client = new OwnerClient({
    contractId: "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL",
    ownerKeypair: StellarSdk.Keypair.random(),
    invokeImpl: async (c) => { calls.push(c); return { ok: true, hash: "h" }; },
  });
  for (const id of [1.5, -1, "abc", "", null, undefined, 2n ** 64n]) {
    await assert.rejects(async () => client.approveSpend(id), /id/,
      `approveSpend(${String(id)})`);
    await assert.rejects(async () => client.rejectSpend(id), /id/,
      `rejectSpend(${String(id)})`);
  }
  assert.equal(calls.length, 0, "nothing was sent");
  await client.approveSpend(0);
  await client.rejectSpend("7");
  await client.approveSpend(2n ** 64n - 1n);
  assert.equal(calls.length, 3);
  assert.equal(StellarSdk.scValToNative(calls[2].args[0]), 2n ** 64n - 1n);
});

// ---- invokeContract submission/confirmation hardening ---------------------
// Real diagnostic event from testnet (vault CCQMGGGO… denied #14 on-chain),
// same fixture as test/indexer.test.js.
const DIAG_ERROR_14 = "AAAAAAAAAAAAAAABoMMYzgB9/T58NvllQjcXV/e5NYj8xQnM0mqmHANN7g4AAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAAAOAAAADgAAADZlc2NhbGF0aW5nIE9rKFNjRXJyb3JUeXBlOjpDb250cmFjdCkgZnJhbWUtZXhpdCB0byBFcnIAAA==";
const CAPPED = "CCQMGGGOAB672PT4G34WKQRXC5L7POJVRD6MKCOM2JVKMHADJXXA5QVD";

function mockRpc({ send, get }) {
  const calls = { get: [] };
  return {
    calls,
    async getAccount(pub) { return new StellarSdk.Account(pub, "7"); },
    async simulateTransaction() {
      return {
        _parsed: true, minResourceFee: "1000",
        result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
        transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
      };
    },
    async sendTransaction(tx) { return send(tx); },
    async getTransaction(hash) { calls.get.push(hash); return get(hash, calls.get.length); },
  };
}
const invokeSpend = (rpcImpl, extra = {}) => invokeContract({
  contractId: CAPPED, method: "spend",
  args: [StellarSdk.Address.fromString(StellarSdk.Keypair.random().publicKey()).toScVal(),
         StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
  signer: StellarSdk.Keypair.random(), rpcImpl,
  sleepImpl: async () => {}, pollAttempts: 5, pollIntervalMs: 0, ...extra,
});

test("TRY_AGAIN_LATER fails fast as retryable, never polls a tx RPC never accepted", async () => {
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "TRY_AGAIN_LATER", hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async () => ({ status: "NOT_FOUND" }),
  });
  await assert.rejects(() => invokeSpend(rpcImpl), (e) =>
    e.code === "TRY_AGAIN_LATER" && e.retryable === true && /^[0-9a-f]{64}$/.test(e.hash));
  assert.equal(rpcImpl.calls.get.length, 0);
});

test("transient getTransaction RPC errors do not lose a landed tx", async () => {
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async (_h, n) => {
      if (n < 3) throw new Error("fetch failed: socket hang up");
      return { status: "SUCCESS", ledger: 6300001, returnValue: StellarSdk.nativeToScVal(0n, { type: "i128" }) };
    },
  });
  const r = await invokeSpend(rpcImpl);
  assert.equal(r.ok, true);
  assert.equal(r.ledger, 6300001);
  assert.equal(rpcImpl.calls.get.length, 3);
});

test("on-chain FAILED (sim/exec race) returns the typed denial from diagnostics", async () => {
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async () => ({ status: "FAILED", ledger: 6300001, diagnosticEventsXdr: [DIAG_ERROR_14] }),
  });
  const r = await invokeSpend(rpcImpl);
  assert.equal(r.ok, false);
  assert.equal(r.denied.errorCode, 14);
  assert.equal(r.denied.code, "MERCHANT_CAP_EXCEEDED");
  assert.match(r.hash, /^[0-9a-f]{64}$/);
});

test("send transport error still confirms by the locally computed hash", async () => {
  const rpcImpl = mockRpc({
    send: async () => { throw new Error("fetch failed: connection reset"); },
    get: async () => ({ status: "SUCCESS", ledger: 6300002, returnValue: StellarSdk.nativeToScVal(0n, { type: "i128" }) }),
  });
  const r = await invokeSpend(rpcImpl);
  assert.equal(r.ok, true);
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.equal(rpcImpl.calls.get[0], r.hash);
});

test("DUPLICATE polls the already-submitted tx to success", async () => {
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "DUPLICATE", hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async (_h, n) => n < 2 ? { status: "NOT_FOUND" }
      : { status: "SUCCESS", ledger: 6300003, returnValue: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  });
  const r = await invokeSpend(rpcImpl);
  assert.equal(r.ok, true);
  assert.equal(r.ledger, 6300003);
});

test("unconfirmed tx throws TX_UNCONFIRMED with hash and a do-not-blind-retry warning", async () => {
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async (_h, n) => { if (n === 2) throw new Error("RPC 503"); return { status: "NOT_FOUND" }; },
  });
  await assert.rejects(() => invokeSpend(rpcImpl), (e) =>
    e.code === "TX_UNCONFIRMED" && /^[0-9a-f]{64}$/.test(e.hash)
    && /before retrying/.test(e.message) && /RPC 503/.test(e.message));
  assert.equal(rpcImpl.calls.get.length, 5);
});

test("parallel invokes from one signer serialize on sequence; another signer is not blocked", async () => {
  // Chain truth the mock encodes: the account sequence only moves
  // when a tx lands, so two invokes that both read the account
  // before either lands build txs with the SAME sequence and at
  // most one can ever land — the other dies tx_bad_seq even though
  // the policy would have allowed both (agent frameworks fire
  // parallel tool calls; the chain serializes the budget, the
  // client must serialize its own sequence).
  const signer = StellarSdk.Keypair.random();
  const other = StellarSdk.Keypair.random();
  const landed = new Map(); // pub -> landed count
  const sentSeqs = [];
  const sourceByHash = new Map();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let gated = true;
  const rpcImpl = {
    async getAccount(pub) {
      return new StellarSdk.Account(pub, String(7 + (landed.get(pub) ?? 0)));
    },
    async simulateTransaction() {
      return {
        _parsed: true, minResourceFee: "1000",
        result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
        transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
      };
    },
    async sendTransaction(tx) {
      sentSeqs.push([tx.source, tx.sequence]);
      const hash = Buffer.from(tx.hash()).toString("hex");
      sourceByHash.set(hash, tx.source);
      return { status: "PENDING", hash };
    },
    async getTransaction(hash) {
      if (gated) { gated = false; await gate; }
      const src = sourceByHash.get(hash);
      landed.set(src, (landed.get(src) ?? 0) + 1);
      return { status: "SUCCESS", ledger: 6300004,
        returnValue: StellarSdk.nativeToScVal(0n, { type: "i128" }) };
    },
  };
  const p1 = invokeSpend(rpcImpl, { signer });
  const p2 = invokeSpend(rpcImpl, { signer });
  // A different signer must not wait behind signer's gated poll.
  const rOther = await invokeSpend(rpcImpl, { signer: other });
  assert.equal(rOther.ok, true);
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const mine = sentSeqs.filter(([src]) => src === signer.publicKey())
    .map(([, seq]) => seq);
  // Serialized: the second invoke reads the account only after
  // the first landed, so it builds on the next sequence.
  assert.deepEqual(mine, ["8", "9"]);
});

test("tx_bad_seq at send is named TX_BAD_SEQ retryable, not a generic SEND_FAILED", async () => {
  // Cross-process same key (or an external tx) consumed the
  // sequence first: this envelope was never accepted and will not
  // land, so resubmitting a fresh tx is safe — the error must say
  // so instead of dumping raw result JSON as SEND_FAILED.
  const errorResult = new StellarSdk.xdr.TransactionResult({
    feeCharged: 100n,
    result: StellarSdk.xdr.TransactionResultResult.txBadSeq(),
    ext: StellarSdk.xdr.TransactionResultExt.v0(),
  });
  const rpcImpl = mockRpc({
    send: async (tx) => ({ status: "ERROR",
      hash: Buffer.from(tx.hash()).toString("hex"), errorResult }),
    get: async () => ({ status: "NOT_FOUND" }),
  });
  await assert.rejects(() => invokeSpend(rpcImpl), (e) =>
    e.code === "TX_BAD_SEQ" && e.retryable === true
    && /^[0-9a-f]{64}$/.test(e.hash) && /safe to resubmit/.test(e.message));
  assert.equal(rpcImpl.calls.get.length, 0);
});

test("bring your own RPC: rpcUrl/rpcImpl route every client path, junk fails named", async () => {
  // The public testnet RPC is rate-limited (indexer scans take ~1 min
  // against its getEvents limits); an adopter with their own RPC
  // provider had no way to point the spend path at it — rpcUrl was
  // silently ignored by both clients and TOLLGATE_RPC_URL by MCP, so
  // spends kept going to the public endpoint the operator thought
  // they had replaced. A silently ignored transport config is the
  // same failure class as a silently ignored guard.
  const cid = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random().publicKey();
  // Fake RPC recording which methods the client actually routed here.
  const routed = [];
  const fakeRpc = {
    async getAccount(pub) { routed.push("getAccount"); return new StellarSdk.Account(pub, "7"); },
    async simulateTransaction(tx) {
      routed.push("simulate");
      const op = tx.operations[0];
      const retval = op.func?.invokeContract?.functionName?.toString() === "get_pending"
        ? StellarSdk.xdr.ScVal.scvVec([])
        : StellarSdk.nativeToScVal(0n, { type: "i128" });
      return { _parsed: true, minResourceFee: "1000",
        result: { auth: [], retval },
        transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000) };
    },
    async sendTransaction(tx) {
      routed.push("send");
      return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
    },
    async getTransaction() { routed.push("getTx"); return { status: "SUCCESS", ledger: 42 }; },
  };
  const vault = new VaultClient({ contractId: cid, agentKeypair: agent, rpcImpl: fakeRpc });
  assert.equal((await vault.checkSpend({ to: merchant, amountXlm: "1" })).ok, true);
  assert.equal((await vault.spend({ to: merchant, amountXlm: "1" })).ok, true);
  assert.deepEqual(await vault.getPending(), []);
  assert.ok(routed.includes("send"), "spend routed through the supplied RPC");
  const owner = new OwnerClient({ contractId: cid, ownerKeypair: agent, rpcImpl: fakeRpc });
  routed.length = 0;
  assert.equal((await owner.deposit("1")).ok, true);
  assert.ok(routed.includes("send"), "owner write routed through the supplied RPC");
  // rpcUrl: https anywhere, http only loopback (local node/mock);
  // plaintext remote would let a MITM fake simulations/confirmations
  // for signed spends. Errors never echo the URL (provider keys ride
  // in the path/query).
  const https = new VaultClient({ contractId: cid, agentKeypair: agent,
    rpcUrl: "https://rpc.example.com/provider-key-123" });
  assert.equal(https.rpcUrl, "https://rpc.example.com/provider-key-123");
  const loop = new VaultClient({ contractId: cid, agentKeypair: agent,
    rpcUrl: "http://127.0.0.1:8000" });
  assert.equal(loop.rpcUrl, "http://127.0.0.1:8000");
  for (const bad of ["http://rpc.example.com/provider-key-123", "not a url",
                     "https://user:pass@rpc.example.com", "ftp://rpc.example.com", ""]) {
    assert.throws(() => new VaultClient({ contractId: cid, agentKeypair: agent, rpcUrl: bad }),
      (e) => /rpcUrl/.test(e.message) && !e.message.includes("provider-key-123"),
      `rpcUrl ${JSON.stringify(bad)} must refuse named, value not echoed`);
  }
  // Ambiguous or malformed wiring fails at construction, not mid-spend.
  assert.throws(() => new VaultClient({ contractId: cid, agentKeypair: agent,
    rpcUrl: "https://rpc.example.com", rpcImpl: fakeRpc }), /rpcUrl.*rpcImpl|both/);
  assert.throws(() => new VaultClient({ contractId: cid, agentKeypair: agent,
    rpcImpl: {} }), /rpcImpl/);
  assert.throws(() => new OwnerClient({ contractId: cid, ownerKeypair: agent,
    rpcUrl: "https://rpc.example.com",
    invokeImpl: async () => ({ ok: true }) }), /invokeImpl/);
  // MCP: TOLLGATE_RPC_URL is wired and validated eagerly, named.
  const mcpVault = vaultFromEnv({ TOLLGATE_VAULT: cid,
    TOLLGATE_AGENT_PUBLIC: agent.publicKey(),
    TOLLGATE_RPC_URL: " https://rpc.example.com/key " });
  assert.equal(mcpVault.rpcUrl, "https://rpc.example.com/key");
  assert.throws(() => vaultFromEnv({ TOLLGATE_VAULT: cid,
    TOLLGATE_AGENT_PUBLIC: agent.publicKey(),
    TOLLGATE_RPC_URL: "http://rpc.example.com/key" }),
    (e) => /TOLLGATE_RPC_URL/.test(e.message) && !e.message.includes("/key"));
});
