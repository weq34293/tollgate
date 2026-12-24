// TTL direct-feed trust: checkVaultTtl/maintainVaultTtl options
// (merchants/token/includeTokenBalance/signer/sleep/rpc) and
// extendDueEntries/restoreArchivedEntries hand-built reports are
// snapshot+validated at the boundary. Before: the SDK echoed a seed/
// credentialed-URL/huge contractId/merchant/token whole, a G... or
// muxed id silently tracked the wrong entry, includeTokenBalance:0
// (or a seed token beside include:false) suppressed the policy
// discovery problem into healthy, a typo'd option was ignored, a
// fake signer/sleep passed a healthy pass and crashed unnamed only
// when a tx was due, report holes/unknown statuses silently dropped
// due entries, duplicate entries double-counted one footprint key,
// seed/URL/ANSI/huge labels rode tx results raw, and RPC/getter
// throws propagated the seed itself. Honest paths byte-identical.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  checkVaultTtl, maintainVaultTtl, extendDueEntries,
  restoreArchivedEntries, validateTtlParams, ttlReportJson,
  instanceLedgerKey, merchantCapLedgerKey, merchantWindowLedgerKey,
  tokenBalanceLedgerKey, codeLedgerKey,
  DEFAULT_TTL_EXTEND_TO_LEDGERS,
} from "../src/ttl.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const LATEST = 6_300_000;
const SEED = "S" + "A".repeat(55);
const URLC = "https://user:p4ssw0rd@rpc.example/x";
const HUGE = "x".repeat(5000);
const keyId = (k) => k.toXDR("base64");
const clean = (s) => {
  assert.ok(!String(s).includes(SEED), "seed leaked");
  assert.ok(!String(s).includes("p4ssw0rd"), "url password leaked");
  assert.ok(!String(s).includes("\x1b"), "ansi leaked");
  assert.ok(!String(s).includes(HUGE), "huge leaked");
};
const getter = (obj, k) => Object.defineProperty(obj, k,
  { enumerable: true, get() { throw new Error(SEED); } });

class MockRpc {
  constructor({ merchant, dueInstance = false } = {}) {
    this.merchant = merchant;
    this.dueInstance = dueInstance;
    this.calls = 0;
    this.sent = [];
    this.wasmHash = Buffer.alloc(32, 7);
  }
  async getLedgerEntries(...keys) {
    this.calls++;
    const storage = [
      { key: StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvSymbol("Allowlist")]),
        val: StellarSdk.nativeToScVal(
          [StellarSdk.Address.fromString(this.merchant)], { type: "address" }) },
      { key: StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvSymbol("Policy")]),
        val: StellarSdk.nativeToScVal({ token: TOKEN }) },
    ];
    return { latestLedger: LATEST, entries: keys
      .filter((k) => keyId(k) !== keyId(merchantCapLedgerKey(VAULT, this.merchant)))
      .map((key) => ({
        key,
        liveUntilLedgerSeq: LATEST + (this.dueInstance
          && keyId(key) === keyId(instanceLedgerKey(VAULT)) ? 1_000 : 400_000),
        val: keyId(key) === keyId(instanceLedgerKey(VAULT))
          ? { contractData: { val: { instance: {
              executable: { type: "contractExecutableWasm", value: this.wasmHash },
              storage } } } }
          : { contractData: { val: StellarSdk.xdr.ScVal.scvVoid() } },
      })) };
  }
  async getAccount(pub) { return new StellarSdk.Account(pub, "1"); }
  async simulateTransaction(tx) {
    const fp = tx.toEnvelope().value.tx.ext.value.resources.footprint;
    return { _parsed: true, minResourceFee: "1000", result: { auth: [] },
      transactionData: new StellarSdk.SorobanDataBuilder()
        .setReadOnly(fp.readOnly).setReadWrite(fp.readWrite).setResourceFee(1000) };
  }
  async sendTransaction(tx) {
    this.sent.push(tx);
    return { status: "PENDING", hash: "0".repeat(64) };
  }
  async getTransaction() { return { status: "SUCCESS", ledger: LATEST + 1 }; }
}

test("checkVaultTtl direct-feed options refuse named before any RPC, honest exact", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const muxed = new StellarSdk.MuxedAccount(
    new StellarSdk.Account(merchant, "1"), "7").accountId();
  const rpc = new MockRpc({ merchant });
  const base = () => ({ contractId: VAULT, rpcImpl: rpc });
  const bad = [
    null, SEED, getter(base(), "merchants"),
    { ...base(), merchantz: [merchant] },
    { ...base(), [SEED]: 1 },
    { ...base(), contractId: SEED }, { ...base(), contractId: URLC },
    { ...base(), contractId: HUGE }, { ...base(), contractId: merchant },
    { ...base(), contractId: muxed }, { ...base(), contractId: 42 },
    { ...base(), merchants: SEED }, { ...base(), merchants: merchant },
    { ...base(), merchants: 42 }, { ...base(), merchants: null },
    { ...base(), merchants: [,] }, { ...base(), merchants: [SEED] },
    { ...base(), merchants: [URLC] }, { ...base(), merchants: [HUGE] },
    { ...base(), merchants: [muxed] },
    { ...base(), tokenContractId: SEED }, { ...base(), tokenContractId: merchant },
    { ...base(), tokenContractId: SEED, includeTokenBalance: false },
    { ...base(), includeTokenBalance: 0 },
    { ...base(), includeTokenBalance: "false" },
    { ...base(), includeTokenBalance: "yes" },
    { ...base(), rpcImpl: null }, { ...base(), rpcImpl: SEED },
    { ...base(), rpcImpl: {} },
    { ...base(), merchants: Array.from({ length: 1025 }, (_, i) =>
        StellarSdk.StrKey.encodeEd25519PublicKey(
          Buffer.concat([Buffer.alloc(30), Buffer.from([i >> 8, i & 255])]))) },
  ];
  const a = [merchant]; getter(a, "0"); bad.push({ ...base(), merchants: a });
  for (const opts of bad) {
    await assert.rejects(() => checkVaultTtl(opts),
      (e) => (clean(e.message), /must|unknown|readable/.test(e.message)));
  }
  assert.equal(rpc.calls, 0);
  // Honest: discovered merchant/token/code, cap absent, rest ok.
  const r = await checkVaultTtl(base());
  assert.equal(r.summary.healthy, true);
  assert.deepEqual(r.discovered, { merchants: [merchant], token: TOKEN, problems: [] });
  assert.deepEqual(r.entries.map((e) => [e.kind, e.label, e.status]), [
    ["instance", "contract instance", "ok"],
    ["code", "contract code", "ok"],
    ["merchantCap", `merchant cap ${merchant}`, "absent"],
    ["merchantWindow", `merchant window ${merchant}`, "ok"],
    ["tokenBalance", "vault token balance", "ok"],
  ]);
  assert.equal(ttlReportJson(r).summary.healthy, true);
  // Explicit duplicate + contract merchant dedupe/accept as before.
  const dup = await checkVaultTtl({ ...base(), merchants: [merchant, merchant, TOKEN] });
  assert.equal(dup.entries.filter((e) => e.merchant === merchant).length, 2);
  assert.equal(dup.entries.filter((e) => e.merchant === TOKEN).length, 2);
});

test("checkVaultTtl RPC throws/getters sanitize, never the seed", async () => {
  await assert.rejects(() => checkVaultTtl({ contractId: VAULT,
    includeTokenBalance: false,
    rpcImpl: { getLedgerEntries: async () => { throw new Error(`${SEED} ${URLC}`); } } }),
    (e) => (clean(e.message), /getLedgerEntries failed/.test(e.message)));
  await assert.rejects(() => checkVaultTtl({ contractId: VAULT,
    includeTokenBalance: false,
    rpcImpl: { getLedgerEntries: async () =>
      getter({ entries: [] }, "latestLedger") } }),
    (e) => (clean(e.message), /malformed|must/.test(e.message)));
  await assert.rejects(() => checkVaultTtl({ contractId: VAULT,
    includeTokenBalance: false,
    rpcImpl: { getLedgerEntries: async () =>
      getter({ latestLedger: LATEST }, "entries") } }),
    (e) => (clean(e.message), /malformed|must/.test(e.message)));
});

test("maintainVaultTtl signer/sleep/maxRounds/options refuse before RPC, honest exact", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const signer = StellarSdk.Keypair.random();
  const rpc = new MockRpc({ merchant, dueInstance: true });
  const base = () => ({ contractId: VAULT, signerKeypair: signer,
    rpcImpl: rpc, sleepImpl: async () => {} });
  const bad = [
    null,
    { ...base(), signerKeypair: SEED },
    { ...base(), signerKeypair: { publicKey: "x" } },
    { ...base(), signerKeypair: { publicKey: () => SEED, signDecorated: () => {} } },
    { ...base(), signerKeypair: { publicKey: () => signer.publicKey() } },
    { ...base(), signerKeypair: getter({}, "publicKey") },
    { ...base(), sleepImpl: SEED }, { ...base(), sleepImpl: null },
    { ...base(), maxRounds: 101 }, { ...base(), maxRounds: SEED },
    { ...base(), merchantz: [merchant] },
    { ...base(), merchants: [SEED] },
    { ...base(), rpcImpl: {} },
  ];
  for (const opts of bad) {
    await assert.rejects(() => maintainVaultTtl(opts),
      (e) => (clean(e.message), /must|needs|unknown|readable/.test(e.message)));
  }
  assert.equal(rpc.calls, 0);
  assert.equal(rpc.sent.length, 0);
  const r = await maintainVaultTtl(base());
  assert.equal(r.healthy, false); // mock never actually extends on send
  assert.equal(r.rounds, 3);
  assert.equal(r.extended.length, 3);
  assert.deepEqual(r.extended[0].entries, ["contract instance"]);
  assert.equal(rpc.sent.length, r.rounds);
});

const dueEntry = (over = {}) => ({ kind: "instance", label: "contract instance",
  status: "due", ledgerKey: instanceLedgerKey(VAULT), ...over });
const archEntry = (over = {}) => ({ kind: "instance", label: "contract instance",
  status: "archived-or-absent", ledgerKey: instanceLedgerKey(VAULT), ...over });

test("extendDueEntries hand-built report refuses named before send, labels cleaned", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const signer = StellarSdk.Keypair.random();
  const rpc = new MockRpc({ merchant });
  const opts = () => ({ signerKeypair: signer, rpcImpl: rpc, sleepImpl: async () => {} });
  const rep = (entries, over = {}) =>
    ({ entries, extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS, ...over });
  const bad = [
    [null, opts()], [rep(SEED), opts()], [rep([,]), opts()],
    [rep([dueEntry({ status: "DUE" })]), opts()],
    [rep([dueEntry({ status: SEED })]), opts()],
    [rep([dueEntry({ kind: SEED })]), opts()],
    [rep([dueEntry({ kind: "instance", status: "absent" })]), opts()],
    [rep([dueEntry({ label: undefined })]), opts()],
    [rep([dueEntry({ label: 42 })]), opts()],
    [rep([dueEntry({ merchant: SEED })]), opts()],
    [rep([dueEntry(), dueEntry()]), opts()],
    [rep([dueEntry({ ledgerKey: undefined })]), opts()],
    [rep([dueEntry({ ledgerKey: SEED })]), opts()],
    [rep([dueEntry({ ledgerKey: { toXDR: () => SEED } })]), opts()],
    [rep([dueEntry()], { extendToLedgers: SEED }), opts()],
    [rep([dueEntry()], { extendToLedgers: 0 }), opts()],
    [rep([dueEntry()], { extendToLedgers: 4294967296 }), opts()],
    [{ entries: [dueEntry()] }, opts()],
    [rep([getter(dueEntry(), "status")]), opts()],
    [getter({ extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS }, "entries"), opts()],
    [rep([dueEntry()]), null],
    [rep([]), { signerKeypair: null, rpcImpl: null }],
    [rep([dueEntry()]), { ...opts(), sleepImpl: SEED }],
    [rep([dueEntry()]), { ...opts(), bogus: 1 }],
  ];
  for (const [report, o] of bad) {
    await assert.rejects(() => extendDueEntries(report, o),
      (e) => (clean(e.message), /must|needs|unknown|readable|duplicate/.test(e.message)));
  }
  assert.equal(rpc.sent.length, 0);
  // Seed/URL/ANSI/huge label: tx still sent, result label cleaned.
  const txs = await extendDueEntries(
    rep([dueEntry({ label: `${SEED} ${URLC} \x1b[31m ${HUGE}` })]), opts());
  assert.equal(txs.length, 1);
  clean(JSON.stringify(txs));
  assert.ok(txs[0].entries[0].includes("[strkey]"));
  // Honest exact.
  const honest = await extendDueEntries(rep([
    dueEntry(),
    { kind: "merchantWindow", label: `merchant window ${merchant}`,
      merchant, status: "due",
      ledgerKey: merchantWindowLedgerKey(VAULT, merchant) },
    { kind: "code", label: "contract code", status: "ok",
      ledgerKey: codeLedgerKey(Buffer.alloc(32, 7)) },
  ]), opts());
  assert.deepEqual(honest[0].entries,
    ["contract instance", `merchant window ${merchant}`]);
  assert.equal(honest[0].ledger, LATEST + 1);
});

test("restoreArchivedEntries hand-built report refuses named before send, honest exact", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const signer = StellarSdk.Keypair.random();
  const rpc = new MockRpc({ merchant });
  const opts = () => ({ signerKeypair: signer, rpcImpl: rpc, sleepImpl: async () => {} });
  const bad = [
    { entries: [{ kind: "merchantCap", label: "cap",
        status: "archived-or-absent",
        ledgerKey: merchantCapLedgerKey(VAULT, merchant) }] },
    { entries: [archEntry({ status: "absent" })] },
    { entries: [archEntry(), archEntry()] },
    { entries: [,] },
    { entries: [archEntry({ label: undefined })] },
    { entries: [archEntry({ ledgerKey: SEED })] },
  ];
  for (const report of bad) {
    await assert.rejects(() => restoreArchivedEntries(report, opts()),
      (e) => (clean(e.message), /must|unknown|duplicate/.test(e.message)));
  }
  assert.equal(rpc.sent.length, 0);
  const ok = await restoreArchivedEntries({ entries: [archEntry()] }, opts());
  assert.deepEqual(ok.txs[0].entries, ["contract instance"]);
  assert.deepEqual(ok.failures, []);
  // Failure labels cleaned too.
  const failRpc = new MockRpc({ merchant });
  failRpc.simulateTransaction = async () => ({ error: "nope" });
  const failed = await restoreArchivedEntries(
    { entries: [archEntry({ label: SEED })] },
    { signerKeypair: signer, rpcImpl: failRpc, sleepImpl: async () => {} });
  clean(JSON.stringify(failed));
  assert.deepEqual(failed.failures[0].entries, ["[strkey]"]);
});

test("extend submit RPC throws sanitize; sleep throw keeps TX_UNCONFIRMED hash", async () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  const signer = StellarSdk.Keypair.random();
  const rep = { entries: [dueEntry()],
    extendToLedgers: DEFAULT_TTL_EXTEND_TO_LEDGERS };
  for (const method of ["getAccount", "simulateTransaction"]) {
    const rpc = new MockRpc({ merchant });
    rpc[method] = async () => { throw new Error(`${SEED} ${URLC}`); };
    await assert.rejects(() => extendDueEntries(rep,
      { signerKeypair: signer, rpcImpl: rpc, sleepImpl: async () => {} }),
      (e) => (clean(e.message), /failed/.test(e.message)));
  }
  const rpc = new MockRpc({ merchant });
  rpc.getTransaction = async () => ({ status: "NOT_FOUND" });
  await assert.rejects(() => extendDueEntries(rep,
    { signerKeypair: signer, rpcImpl: rpc,
      sleepImpl: async () => { throw new Error(SEED); } }),
    (e) => (clean(e.message), e.code === "TX_UNCONFIRMED"
      && typeof e.hash === "string" && e.hash.length === 64));
});

test("ledger key builders validate kinds, honest keys exact", () => {
  const merchant = StellarSdk.Keypair.random().publicKey();
  for (const fn of [
    () => instanceLedgerKey(SEED), () => instanceLedgerKey(merchant),
    () => instanceLedgerKey(URLC), () => instanceLedgerKey(HUGE),
    () => merchantCapLedgerKey(VAULT, SEED),
    () => merchantWindowLedgerKey(merchant, merchant),
    () => tokenBalanceLedgerKey(merchant, VAULT),
    () => tokenBalanceLedgerKey(TOKEN, SEED),
    () => codeLedgerKey(SEED), () => codeLedgerKey("abcd"),
    () => codeLedgerKey(HUGE), () => codeLedgerKey(Buffer.alloc(31)),
  ]) {
    assert.throws(fn, (e) => (clean(e.message), /must/.test(e.message)));
  }
  assert.deepEqual(
    StellarSdk.scValToNative(merchantCapLedgerKey(VAULT, merchant).contractData.key),
    ["MerchantCap", merchant]);
  assert.deepEqual(
    StellarSdk.scValToNative(tokenBalanceLedgerKey(TOKEN, VAULT).contractData.key),
    ["Balance", VAULT]);
  assert.equal(keyId(codeLedgerKey(Buffer.alloc(32, 7).toString("hex"))),
    keyId(codeLedgerKey(Buffer.alloc(32, 7))));
});

test("validateTtlParams container/getter refuse named, honest exact", () => {
  for (const bad of [null, undefined, SEED, 42,
      getter({ extendToLedgers: 200 }, "thresholdLedgers")]) {
    assert.throws(() => validateTtlParams(bad),
      (e) => (clean(e.message), /must|readable/.test(e.message)));
  }
  validateTtlParams({ thresholdLedgers: 100, extendToLedgers: 200,
    vaults: [], check: true }); // keeper parseArgs shape: extras ignored
});
