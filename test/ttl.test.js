import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  assessTtl, summarizeTtl, validateTtlParams, checkVaultTtl,
  maintainVaultTtl, extendDueEntries, ttlReportJson,
  instanceLedgerKey, merchantCapLedgerKey, merchantWindowLedgerKey,
  tokenBalanceLedgerKey, codeLedgerKey,
  DEFAULT_TTL_THRESHOLD_LEDGERS, DEFAULT_TTL_EXTEND_TO_LEDGERS,
} from "../src/ttl.js";
import { OwnerClient } from "../src/vault.js";
import { parseArgs, runKeeper } from "../src/ttl-keeper.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const LATEST = 6_300_000;
const keyId = (k) => k.toXDR("base64");

// Mock Soroban RPC: ledger-entry map + simulate/send/getTransaction.
// No network, no secrets. Footprints are decoded from the real tx
// envelope, so assertions cover the actual XDR the keeper builds.
class MockRpc {
  constructor({ liveUntil = new Map(), instanceVal = null,
                failSimulate = null, onSend = null } = {}) {
    this.liveUntil = liveUntil; // keyId -> liveUntilLedgerSeq
    this.instanceVal = instanceVal;
    this.failSimulate = failSimulate; // operation type to fail simulation for
    this.onSend = onSend;
    this.simulated = [];
    this.sent = [];
    this.seq = 0;
    this.hashN = 0;
  }
  async getLedgerEntries(...keys) {
    const entries = [];
    for (const key of keys) {
      const id = keyId(key);
      if (!this.liveUntil.has(id)) continue;
      const isInstance = id === keyId(instanceLedgerKey(VAULT));
      entries.push({
        key, liveUntilLedgerSeq: this.liveUntil.get(id),
        val: isInstance && this.instanceVal
          ? { contractData: { val: { instance: this.instanceVal } } }
          : { contractData: { val: StellarSdk.xdr.ScVal.scvVoid() } },
      });
    }
    return { entries, latestLedger: LATEST };
  }
  async getAccount(pub) { return new StellarSdk.Account(pub, String(++this.seq)); }
  footprint(tx) {
    const fp = tx.toEnvelope().value.tx.ext.value.resources.footprint;
    return {
      readOnly: fp.readOnly.map(keyId), readWrite: fp.readWrite.map(keyId),
      readOnlyKeys: fp.readOnly, readWriteKeys: fp.readWrite,
    };
  }
  async simulateTransaction(tx) {
    const op = tx.operations[0];
    const fp = this.footprint(tx);
    this.simulated.push({ type: op.type, extendTo: op.extendTo, ...fp });
    if (this.failSimulate === op.type) return { error: "mock simulation failure" };
    return {
      _parsed: true, minResourceFee: "1000", result: { auth: [] },
      transactionData: new StellarSdk.SorobanDataBuilder()
        .setReadOnly(fp.readOnlyKeys).setReadWrite(fp.readWriteKeys)
        .setResourceFee(1000),
    };
  }
  async sendTransaction(tx) {
    const op = tx.operations[0];
    const fp = this.footprint(tx);
    this.sent.push({ type: op.type, extendTo: op.extendTo, ...fp,
      signatures: tx.signatures.length, source: tx.source });
    if (op.type === "extendFootprintTtl") {
      for (const id of fp.readOnly) this.liveUntil.set(id, LATEST + op.extendTo);
    }
    this.onSend?.(op.type, fp, this);
    return { status: "PENDING", hash: String(++this.hashN).padStart(64, "0") };
  }
  async getTransaction() { return { status: "SUCCESS", ledger: LATEST + 1 }; }
}

function instanceVal({ merchants, token, wasmHash }) {
  const storage = [
    { key: StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvSymbol("Allowlist")]),
      val: StellarSdk.nativeToScVal(
        merchants.map((m) => StellarSdk.Address.fromString(m)), { type: "address" }) },
    { key: StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvSymbol("Policy")]),
      val: StellarSdk.nativeToScVal({ token }) },
  ];
  return { executable: { type: "contractExecutableWasm", value: wasmHash }, storage };
}

const tokenId = () => StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));

test("assessTtl: due at threshold, ok above, missing critical vs merchant", () => {
  const entries = assessTtl([
    { kind: "instance", label: "i", liveUntilLedgerSeq: LATEST + 100 },
    { kind: "code", label: "c", liveUntilLedgerSeq: LATEST + 101 },
    { kind: "tokenBalance", label: "b", liveUntilLedgerSeq: null },
    { kind: "merchantCap", label: "cap", liveUntilLedgerSeq: null },
    { kind: "merchantWindow", label: "win", liveUntilLedgerSeq: LATEST - 5 },
  ], { latestLedger: LATEST, thresholdLedgers: 100 });
  assert.deepEqual(entries.map((e) => e.status),
    ["due", "ok", "archived-or-absent", "absent", "due"]);
  assert.equal(entries[0].remainingLedgers, 100);
  const s = summarizeTtl(entries);
  assert.equal(s.healthy, false);
  assert.equal(s.minRemainingLedgers, -5);
  assert.equal(summarizeTtl(entries.filter((e) => e.status === "ok" || e.status === "absent")).healthy, true);
});

test("validateTtlParams rejects nonsense", () => {
  assert.throws(() => validateTtlParams({ thresholdLedgers: 0, extendToLedgers: 10 }), /positive integer/);
  assert.throws(() => validateTtlParams({ thresholdLedgers: 10.5, extendToLedgers: 20 }), /positive integer/);
  assert.throws(() => validateTtlParams({ thresholdLedgers: 100, extendToLedgers: 100 }), /must exceed/);
  // Past u32max extendTo dies in the SDK's XDR encoder mid-maintain;
  // reject named up front (threshold too: it would mark all due).
  assert.throws(() => validateTtlParams(
    { thresholdLedgers: 100, extendToLedgers: 4294967296 }), /extendToLedgers must fit a u32/);
  assert.throws(() => validateTtlParams(
    { thresholdLedgers: 4294967296, extendToLedgers: 4294967297 }), /thresholdLedgers must fit a u32/);
  validateTtlParams({ thresholdLedgers: DEFAULT_TTL_THRESHOLD_LEDGERS,
    extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS });
});

test("ledger keys match the contract's storage encoding", () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const cap = merchantCapLedgerKey(VAULT, merchant).contractData;
  assert.equal(cap.durability.name, "persistent");
  assert.deepEqual(StellarSdk.scValToNative(cap.key), ["MerchantCap", merchant]);
  assert.deepEqual(
    StellarSdk.scValToNative(merchantWindowLedgerKey(VAULT, merchant).contractData.key),
    ["MerchantWindow", merchant]);
  assert.equal(instanceLedgerKey(VAULT).contractData.key.type, "scvLedgerKeyContractInstance");
  const token = tokenId();
  assert.deepEqual(
    StellarSdk.scValToNative(tokenBalanceLedgerKey(token, VAULT).contractData.key),
    ["Balance", VAULT]);
  const hash = Buffer.alloc(32, 7);
  assert.equal(keyId(codeLedgerKey(hash.toString("hex"))), keyId(codeLedgerKey(hash)));
});

test("checkVaultTtl discovers allowlist/token/code from instance storage", async () => {
  const m1 = StellarSdk.Keypair.random().publicKey();
  const m2 = StellarSdk.Keypair.random().publicKey();
  const token = tokenId();
  const wasmHash = Buffer.alloc(32, 7);
  const live = new Map([
    [keyId(instanceLedgerKey(VAULT)), LATEST + 115_000],       // due (< 7d)
    [keyId(codeLedgerKey(wasmHash)), LATEST + 115_000],        // due
    [keyId(merchantWindowLedgerKey(VAULT, m1)), LATEST + 400_000],
    // m1 cap absent (never set), m2 both absent
    [keyId(tokenBalanceLedgerKey(token, VAULT)), LATEST + 512_000],
  ]);
  const rpc = new MockRpc({ liveUntil: live,
    instanceVal: instanceVal({ merchants: [m1, m2], token, wasmHash }) });
  const r = await checkVaultTtl({ contractId: VAULT, merchants: [m1], rpcImpl: rpc });
  assert.equal(r.latestLedger, LATEST);
  assert.deepEqual(r.discovered, { merchants: [m1, m2], token, problems: [] });
  const byKind = Object.fromEntries(r.entries.map((e) => [`${e.kind}:${e.merchant ?? ""}`, e.status]));
  assert.equal(byKind["instance:"], "due");
  assert.equal(byKind["code:"], "due");
  assert.equal(byKind[`merchantWindow:${m1}`], "ok");
  assert.equal(byKind[`merchantCap:${m1}`], "absent");
  assert.equal(byKind[`merchantCap:${m2}`], "absent");
  assert.equal(byKind["tokenBalance:"], "ok");
  assert.equal(r.entries.length, 2 + 4 + 1); // explicit m1 deduped
  assert.equal(r.summary.healthy, false);
  assert.equal(r.summary.minRemainingLedgers, 115_000);
  // JSON view drops XDR keys and serializes cleanly
  const json = ttlReportJson(r);
  assert.ok(!("ledgerKey" in json.entries[0]));
  assert.doesNotThrow(() => JSON.stringify(json));
});

test("checkVaultTtl on archived instance still tracks explicit entries", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const token = tokenId();
  const rpc = new MockRpc({ liveUntil: new Map([
    [keyId(merchantWindowLedgerKey(VAULT, merchant)), LATEST + 400_000],
  ]) });
  const r = await checkVaultTtl({ contractId: VAULT, merchants: [merchant],
    tokenContractId: token, rpcImpl: rpc });
  assert.deepEqual(r.discovered, { merchants: [], token: null, problems: [] });
  const status = Object.fromEntries(r.entries.map((e) => [e.kind, e.status]));
  assert.equal(status.instance, "archived-or-absent");
  assert.equal(status.tokenBalance, "archived-or-absent");
  assert.equal(status.merchantWindow, "ok");
  assert.equal(status.merchantCap, "absent");
  await assert.rejects(() => checkVaultTtl({ contractId: "nope", rpcImpl: rpc }));
});

test("maintainVaultTtl extends only due entries, signed, then healthy", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const token = tokenId();
  const wasmHash = Buffer.alloc(32, 7);
  const live = new Map([
    [keyId(instanceLedgerKey(VAULT)), LATEST + 1_000],
    [keyId(codeLedgerKey(wasmHash)), LATEST + 400_000],
    [keyId(merchantWindowLedgerKey(VAULT, merchant)), LATEST + 2_000],
    [keyId(tokenBalanceLedgerKey(token, VAULT)), LATEST + 400_000],
  ]);
  const rpc = new MockRpc({ liveUntil: live,
    instanceVal: instanceVal({ merchants: [merchant], token, wasmHash }) });
  const owner = StellarSdk.Keypair.random();
  const r = await maintainVaultTtl({ contractId: VAULT, signerKeypair: owner,
    rpcImpl: rpc, sleepImpl: async () => {} });
  assert.equal(r.healthy, true);
  assert.equal(r.extended.length, 1);
  assert.equal(r.restored.length, 0);
  assert.equal(rpc.sent.length, 1);
  assert.equal(rpc.sent[0].type, "extendFootprintTtl");
  assert.equal(rpc.sent[0].extendTo, DEFAULT_TTL_EXTEND_TO_LEDGERS);
  assert.equal(rpc.sent[0].source, owner.publicKey());
  assert.equal(rpc.sent[0].signatures, 1);
  assert.deepEqual(new Set(rpc.sent[0].readOnly), new Set([
    keyId(instanceLedgerKey(VAULT)),
    keyId(merchantWindowLedgerKey(VAULT, merchant)),
  ]));
  assert.deepEqual(rpc.sent[0].readWrite, []);
  assert.ok(r.after.summary.minRemainingLedgers > DEFAULT_TTL_THRESHOLD_LEDGERS);
});

test("maintainVaultTtl restores archived instance, then extends what returns", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const token = tokenId();
  const wasmHash = Buffer.alloc(32, 7);
  // Instance archived: nothing discoverable round 1. After restore it
  // returns with the minimum TTL (due), revealing code (also due),
  // merchant window + token balance (healthy).
  const live = new Map([
    [keyId(merchantWindowLedgerKey(VAULT, merchant)), LATEST + 400_000],
    [keyId(tokenBalanceLedgerKey(token, VAULT)), LATEST + 400_000],
  ]);
  const rpc = new MockRpc({ liveUntil: live,
    instanceVal: instanceVal({ merchants: [merchant], token, wasmHash }),
    onSend: (type, fp, mock) => {
      if (type !== "restoreFootprint") return;
      mock.liveUntil.set(keyId(instanceLedgerKey(VAULT)), LATEST + 4_096);
      mock.liveUntil.set(keyId(codeLedgerKey(wasmHash)), LATEST + 4_096);
    } });
  const r = await maintainVaultTtl({ contractId: VAULT,
    signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc,
    sleepImpl: async () => {} });
  assert.equal(r.healthy, true);
  assert.deepEqual(rpc.sent.map((s) => s.type), ["restoreFootprint", "extendFootprintTtl"]);
  assert.deepEqual(rpc.sent[0].readWrite, [keyId(instanceLedgerKey(VAULT))]);
  assert.deepEqual(new Set(rpc.sent[1].readOnly), new Set([
    keyId(instanceLedgerKey(VAULT)), keyId(codeLedgerKey(wasmHash))]));
  assert.equal(r.rounds, 2);
});

test("restore simulation failure is reported, not sent, and does not loop", async () => {
  const rpc = new MockRpc({ failSimulate: "restoreFootprint" });
  const r = await maintainVaultTtl({ contractId: VAULT,
    signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc,
    sleepImpl: async () => {} });
  assert.equal(r.healthy, false);
  assert.equal(r.rounds, 1);
  assert.equal(rpc.sent.length, 0);
  assert.equal(r.restoreFailures.length, 1);
  assert.match(r.restoreFailures[0].error, /simulation failed/);
  await assert.rejects(
    () => maintainVaultTtl({ contractId: VAULT, rpcImpl: rpc }), /signerKeypair/);
});

test("extendDueEntries chunks footprints at 40 keys", async () => {
  const entries = Array.from({ length: 85 }, (_, i) => ({
    kind: "merchantWindow", label: `w${i}`, status: "due",
    ledgerKey: merchantWindowLedgerKey(VAULT, StellarSdk.Keypair.random().publicKey()),
  }));
  const rpc = new MockRpc();
  const txs = await extendDueEntries(
    { entries, extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS },
    { signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc, sleepImpl: async () => {} });
  assert.deepEqual(txs.map((t) => t.entries.length), [40, 40, 5]);
  assert.ok(rpc.sent.every((s) => s.readOnly.length <= 40));
});

test("OwnerClient checkTtl/maintainTtl delegate with owner as fee payer", async () => {
  const owner = StellarSdk.Keypair.random();
  const rpc = new MockRpc({ liveUntil: new Map([
    [keyId(instanceLedgerKey(VAULT)), LATEST + 1_000],
  ]), instanceVal: instanceVal({ merchants: [], token: tokenId(), wasmHash: Buffer.alloc(32, 7) }) });
  // token balance + code absent here would be archived-or-absent;
  // seed them healthy so only the instance is due
  rpc.liveUntil.set(keyId(codeLedgerKey(Buffer.alloc(32, 7))), LATEST + 400_000);
  const client = new OwnerClient({ contractId: VAULT, ownerKeypair: owner,
    invokeImpl: async () => ({ ok: true }) });
  const check = await client.checkTtl({ rpcImpl: rpc, includeTokenBalance: false });
  assert.equal(check.summary.due, 1);
  const r = await client.maintainTtl({ rpcImpl: rpc, includeTokenBalance: false,
    sleepImpl: async () => {} });
  assert.equal(r.healthy, true);
  assert.equal(rpc.sent[0].source, owner.publicKey());
});

test("ttl-keeper parseArgs: vaults, check, thresholds, loud errors", () => {
  const o = parseArgs(["--check", "--vault", "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG,CBGOAOMEJTL3VTGIY7QHDHHNH3JWLEQVWW4X5ZOIWVUVRYAVDQZCWPZ4", "--vault=CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT",
    "--threshold-ledgers", "100", "--extend-to-ledgers", "200"], {});
  assert.deepEqual(o.vaults, ["CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG", "CBGOAOMEJTL3VTGIY7QHDHHNH3JWLEQVWW4X5ZOIWVUVRYAVDQZCWPZ4", "CBBFWADGPG76PT6NTWJJ5ZRZK5Z2Q3DHQIASX6NAGBBK7FWBCPH2C7QT"]);
  assert.equal(o.check, true);
  assert.equal(o.thresholdLedgers, 100);
  assert.throws(() => parseArgs(["--bogus"], {}), /unknown argument/);
  assert.throws(() => parseArgs(["--threshold-ledgers", "x"], {}), /positive integer/);
  assert.throws(() => parseArgs(
    ["--threshold-ledgers", "200", "--extend-to-ledgers", "100"], {}), /must exceed/);
});

test("ttl-keeper parseArgs fails closed on missing/empty vault values", () => {
  // A bare --vault used to parse to zero ids and main() silently
  // kept the demo fleet: maintain mode fee-spending on the wrong
  // vaults with a healthy exit while the intended vault archived.
  assert.throws(() => parseArgs(["--vault"], {}), /--vault needs a value/);
  assert.throws(() => parseArgs(["--check", "--vault"], {}), /--vault needs a value/);
  assert.throws(() => parseArgs(["--vault="], {}), /at least one vault/);
  assert.throws(() => parseArgs(["--vault", ","], {}), /at least one vault/);
  // A flag swallowed as the value flipped read-only into maintain.
  assert.throws(() => parseArgs(["--vault", "--check"], {}), /--vault needs a value/);
  assert.throws(() => parseArgs(["--threshold-ledgers"], {}),
    /--threshold-ledgers needs a value/);
  assert.throws(() => parseArgs(["--extend-to-ledgers", "--check"], {}),
    /--extend-to-ledgers needs a value/);
  // Env set-but-empty-of-ids is a config error, not the fleet;
  // genuinely unset/empty still means the fleet.
  assert.throws(() => parseArgs([], { TOLLGATE_VAULT: " , " }),
    /TOLLGATE_VAULT is set but names no vault/);
  assert.deepEqual(parseArgs([], { TOLLGATE_VAULT: "" }).vaults, []);
  assert.deepEqual(parseArgs([], {}).vaults, []);
  // Ledger counts are strict decimal u32, not Number() exotica.
  for (const bad of ["1e5", "0x10", "+5", "5.0", "4294967296"]) {
    assert.throws(() => parseArgs(["--threshold-ledgers", bad], {}),
      /positive integer|must fit a u32/, bad);
  }
});

test("ttl-keeper runKeeper isolates per-vault failures", async () => {
  const lines = [];
  const { healthy, results } = await runKeeper({
    vaults: ["CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG", "CBGOAOMEJTL3VTGIY7QHDHHNH3JWLEQVWW4X5ZOIWVUVRYAVDQZCWPZ4"], check: true,
    thresholdLedgers: 100, extendToLedgers: 200,
    checkImpl: async ({ contractId }) => {
      if (contractId === "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG") throw new Error("rpc down");
      return { contractId, entries: [], summary: { healthy: true } };
    },
    log: (l) => lines.push(JSON.parse(l)),
  });
  assert.equal(healthy, false);
  assert.deepEqual(results.map((r) => r.healthy), [false, true]);
  assert.equal(lines[0].type, "tollgate.ttl.error");
  await assert.rejects(() => runKeeper({
    vaults: ["CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG"], check: false, signerKeypair: null,
    thresholdLedgers: 100, extendToLedgers: 200, log: () => {},
  }), /TOLLGATE_OWNER_SECRET/);
});

test("keeper TRY_AGAIN_LATER fails fast retryable, never polls", async () => {
  const rpc = new MockRpc();
  let gets = 0;
  rpc.sendTransaction = async (tx) => ({ status: "TRY_AGAIN_LATER", hash: Buffer.from(tx.hash()).toString("hex") });
  rpc.getTransaction = async () => { gets++; return { status: "NOT_FOUND" }; };
  const entries = [{ kind: "instance", label: "i", status: "due", ledgerKey: instanceLedgerKey(VAULT) }];
  await assert.rejects(
    () => extendDueEntries({ entries, extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS },
      { signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc, sleepImpl: async () => {} }),
    (e) => e.code === "TRY_AGAIN_LATER" && e.retryable === true);
  assert.equal(gets, 0);
});
