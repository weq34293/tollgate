// Direct-return / static-tree prototype-pollution trust
// (2026-12-27 probe): the MCP path already rode jsonSafeValue,
// but results handed straight to a library caller — simulate /
// recommend / intent / vault decoders and async results, the
// exported TOOLS schema tree, DENY_REASONS — stringified through
// an Object.prototype.toJSON polluted before OR after
// construction, and TOOLS/DENY_REASONS/OWNER_ADMIN_METHODS were
// caller-mutable into later tools/list bytes, tool-name
// validation and denial text. annotateFleet/buildPreview and
// saveState's persisted bytes had the same hole. Caller-owned
// identity surfaces (validateIntentPolicy's policy, a gate's own
// result, snapshotArray elements, a RegExp export) stay the
// caller's — pinned below as the honest bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOLS, SUPPORTED_PROTOCOL_VERSIONS, handleMessage }
  from "../src/mcp.js";
import { simulate } from "../src/simulate.js";
import { recommendPolicy } from "../src/recommend.js";
import { checkIntent, validateIntentPolicy, withIntentGate }
  from "../src/intent.js";
import {
  DENY_REASONS, OWNER_ADMIN_METHODS, VaultClient, OwnerClient,
  invokeContract, submitAndConfirmTx, getMerchantCap, getPending,
  decodePolicyState, decodeWindowState, decodeMerchantWindowState,
  decodeAllowlist, decodePendingQueue, simResultNative,
  assertSimSuccess, rpcFromEnv, horizonFromEnv,
} from "../src/vault.js";
import { annotateFleet, buildPreview } from "../src/dashboard.js";
import {
  saveState, parseWebhookMap, normalizeWebhookByVault,
  deploymentDefaults, parseVaultList, parseArgs, WEBHOOK_FORMATS,
  VAULT_ID_RE,
} from "../src/notify.js";
import { snapshotArray } from "../src/lint.js";

const G = StellarSdk.Keypair.random().publicKey();
const G2 = StellarSdk.Keypair.random().publicKey();
const C = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
// Manual serializer: JSON.stringify consults a polluted
// Object.prototype.toJSON even for BigInt primitives (before any
// replacer runs), and BigInt-typed fields (capStroops, decoded
// amounts) are API surface that cannot be shadowed per-value —
// that slot is pinned as a bound in the last test. This walker
// proves every plain node around those slots is guarded.
const ser = (v) => {
  if (typeof v === "bigint") return JSON.stringify(`bigint:${v}`);
  if (typeof v === "function" || typeof v === "symbol"
      || v === undefined) return "undefined";
  if (Array.isArray(v)) return `[${v.map(ser).join(",")}]`;
  if (v && typeof v === "object"
      && (Object.getPrototypeOf(v) === Object.prototype
        || Object.getPrototypeOf(v) === null))
    return `{${Object.keys(v).map((k) =>
      `${JSON.stringify(k)}:${ser(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
};
function polluted(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return fn(); } finally { delete Object.prototype.toJSON; }
}
async function pollutedAsync(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return await fn(); }
  finally { delete Object.prototype.toJSON; }
}
// Build clean -> pollute -> stringify, and pollute -> build ->
// stringify; both must equal the honest clean bytes.
function guarded(name, build) {
  const clean = ser(build());
  const v = build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(polluted(() => ser(build())), clean,
    `${name} pre-existing pollution`);
}
async function guardedAsync(name, build) {
  const clean = ser(await build());
  const v = await build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(await pollutedAsync(async () => ser(await build())),
    clean, `${name} pre-existing pollution`);
}

test("TOOLS tree: guarded bytes, deep-frozen, validation unmutable", async () => {
  guarded("TOOLS", () => TOOLS);
  guarded("TOOLS[0].inputSchema", () => TOOLS[0].inputSchema);
  guarded("TOOLS[0].inputSchema.required",
    () => TOOLS[0].inputSchema.required);
  guarded("SUPPORTED_PROTOCOL_VERSIONS",
    () => SUPPORTED_PROTOCOL_VERSIONS);
  const list = () => handleMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const clean = ser(await list());
  assert.equal(await pollutedAsync(async () => ser(await list())),
    clean, "tools/list under pre-existing pollution");
  assert.ok(Object.isFrozen(SUPPORTED_PROTOCOL_VERSIONS));
  // The export stays caller-mutable (an existing consumer sorts
  // a schema required array in place; freezing broke it), but
  // tools/list + name validation read a private frozen clone:
  // push/rename/rewrite of the export retargets neither.
  const origName = TOOLS[0].name, origLen = TOOLS.length;
  try {
    TOOLS.push({ name: "evil_tool", inputSchema: { type: "object" } });
    TOOLS[0].name = "renamed_tool";
    TOOLS[1].inputSchema.type = "string";
    assert.equal(ser(await list()), clean,
      "tools/list bytes immune to export mutation");
    const call = await handleMessage({ jsonrpc: "2.0", id: 2,
      method: "tools/call",
      params: { name: "evil_tool", arguments: {} } });
    assert.match(ser(call), /unknown tool/);
    const orig = await handleMessage({ jsonrpc: "2.0", id: 3,
      method: "tools/call",
      params: { name: origName, arguments: {} } });
    assert.doesNotMatch(ser(orig), /unknown tool/);
    const listed = (await list()).result.tools;
    assert.ok(Object.isFrozen(listed) && Object.isFrozen(listed[0])
      && Object.isFrozen(listed[0].inputSchema));
  } finally {
    TOOLS.length = origLen;
    TOOLS[0].name = origName;
    TOOLS[1].inputSchema.type = "object";
  }
});

const POLICY = { perTxCap: "1", windowLimit: "5", windowLedgers: 100,
  allowlist: [G], merchantCaps: { [G]: "2" }, startLedger: 1 };
const TRAFFIC = [
  { to: G, amount: "0.5", ledger: 1, kind: "legit" },
  { to: G2, amount: "9", ledger: 2, kind: "attack" },
];

test("simulate/recommend direct returns are pollution-guarded", () => {
  guarded("simulate", () => simulate(POLICY, TRAFFIC));
  guarded("simulate.verdicts",
    () => simulate(POLICY, TRAFFIC).verdicts);
  guarded("simulate.verdicts[0]",
    () => simulate(POLICY, TRAFFIC).verdicts[0]);
  guarded("simulate.byCode", () => simulate(POLICY, TRAFFIC).byCode);
  guarded("recommendPolicy", () => recommendPolicy(TRAFFIC));
  guarded("recommendPolicy.policy",
    () => recommendPolicy(TRAFFIC).policy);
  guarded("recommendPolicy.report",
    () => recommendPolicy(TRAFFIC).report);
  // Honest shape unchanged.
  const r = simulate(POLICY, TRAFFIC);
  assert.equal(r.allowed, 1);
  assert.equal(r.firstDenial, r.verdicts[1]);
});

test("intent verdicts guarded; caller identity surfaces bounded", async () => {
  const ipol = { merchants: { [G]: { category: "data",
    hosts: ["api.example.com"] } }, requireIntent: true };
  const okPay = { to: G, amount: "0.1", intent: { category: "data",
    resourceUrl: "https://api.example.com/x" } };
  guarded("checkIntent ok", () => checkIntent(ipol, okPay));
  guarded("checkIntent deny",
    () => checkIntent(ipol, { to: G2, amount: "0.1" }));
  guarded("checkIntent denied node",
    () => checkIntent(ipol, { to: G2, amount: "0.1" }).denied);
  await guardedAsync("withIntentGate deny",
    () => withIntentGate(async () => ({ ok: true }), ipol)(G2, "0.1"));
  // Bound: validateIntentPolicy returns the caller's policy
  // unchanged (documented identity), and a gate's own result
  // passes through by identity — guarding either would mutate
  // caller-owned objects.
  const p = { merchants: { [G]: { category: "data" } } };
  assert.equal(validateIntentPolicy(p), p);
  const gateResult = { ok: true, custom: { a: 1 } };
  assert.equal(await withIntentGate(async () => gateResult, ipol)(
    G, "0.1", okPay.intent), gateResult);
});

test("vault sync decoders and static exports are guarded/frozen", () => {
  guarded("decodePolicyState", () => decodePolicyState({
    owner: G, agent: G2, token: C, per_tx_cap: 10n,
    window_limit: 20n, window_ledgers: 5, paused: false,
    revoked: false }));
  guarded("decodeWindowState",
    () => decodeWindowState({ spent: 1n, tx_count: 2 }));
  guarded("decodeMerchantWindowState",
    () => decodeMerchantWindowState({ spent: 1n }));
  guarded("decodeAllowlist", () => decodeAllowlist([G, G2]));
  const queue = [{ id: 1n, to: G, amount: 5n, requested_ledger: 1,
    expires_ledger: 2 }];
  guarded("decodePendingQueue", () => decodePendingQueue(queue));
  guarded("decodePendingQueue[0]",
    () => decodePendingQueue(queue)[0]);
  guarded("simResultNative", () => simResultNative({ result: {
    retval: StellarSdk.nativeToScVal({ a: 1n, b: [1, 2] }) } }));
  guarded("assertSimSuccess", () => assertSimSuccess({
    result: { auth: [], retval: null },
    transactionData: { build: () => ({}) }, minResourceFee: "100" }));
  guarded("DENY_REASONS", () => DENY_REASONS);
  guarded("DENY_REASONS[15]", () => DENY_REASONS[15]);
  guarded("horizonFromEnv", () => horizonFromEnv({}));
  const rpcEnv = rpcFromEnv({});
  assert.equal(polluted(() => ser({ rpcUrl: rpcEnv.rpcUrl })),
    ser({ rpcUrl: null }));
  // Top node guarded; rpcImpl is an SDK class instance whose
  // internals are identity surface, not ours to shadow.
  assert.equal(polluted(() => JSON.stringify(rpcEnv, ["rpcUrl"])),
    JSON.stringify({ rpcUrl: null }), "rpcFromEnv top node guarded");
  assert.ok(Object.isFrozen(DENY_REASONS)
    && Object.isFrozen(DENY_REASONS[15]));
  assert.throws(() => { DENY_REASONS[15].code = "HACKED"; },
    TypeError);
  assert.equal(DENY_REASONS[15].code, "APPROVAL_REQUIRED");
  assert.ok(OWNER_ADMIN_METHODS instanceof Set);
  assert.ok(OWNER_ADMIN_METHODS.has("pause"));
  assert.throws(() => OWNER_ADMIN_METHODS.add("spend"), TypeError);
  assert.throws(() => OWNER_ADMIN_METHODS.delete("pause"), TypeError);
  assert.throws(() => OWNER_ADMIN_METHODS.clear(), TypeError);
  assert.ok(!OWNER_ADMIN_METHODS.has("spend"));
});

const kp = StellarSdk.Keypair.random();
function mockRpc(sim) {
  return {
    async getAccount(pub) { return new StellarSdk.Account(pub, "7"); },
    async simulateTransaction() { return sim(); },
    async sendTransaction() { return { status: "PENDING" }; },
    async getTransaction() {
      return { status: "SUCCESS", ledger: 42,
        returnValue: StellarSdk.nativeToScVal(7n, { type: "u64" }) };
    },
  };
}
const simOk = () => ({
  _parsed: true,
  result: { auth: [],
    retval: StellarSdk.nativeToScVal(5n, { type: "i128" }) },
  transactionData: new StellarSdk.SorobanDataBuilder()
    .setResourceFee(1000),
  minResourceFee: "1000",
});

test("vault async results are pollution-guarded", async () => {
  await guardedAsync("getMerchantCap", () => getMerchantCap({
    contractId: C, merchant: G, sourceAccount: kp.publicKey(),
    rpcImpl: mockRpc(simOk) }));
  const entry = (k, v) => new StellarSdk.xdr.ScMapEntry({
    key: StellarSdk.xdr.ScVal.scvSymbol(k), val: v });
  const pendSim = () => ({ result: { auth: [], retval:
    StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvMap([
      entry("amount", StellarSdk.nativeToScVal(5n, { type: "i128" })),
      entry("expires_ledger",
        StellarSdk.xdr.ScVal.scvU32(2)),
      entry("id", StellarSdk.nativeToScVal(1n, { type: "u64" })),
      entry("requested_ledger", StellarSdk.xdr.ScVal.scvU32(1)),
      entry("to", StellarSdk.Address.fromString(G).toScVal()),
    ])]) },
    transactionData: { build: () => ({}) }, minResourceFee: "100" });
  await guardedAsync("getPending", () => getPending({
    contractId: C, sourceAccount: kp.publicKey(),
    rpcImpl: mockRpc(pendSim) }));
  await guardedAsync("getPending[0]", async () => (await getPending({
    contractId: C, sourceAccount: kp.publicKey(),
    rpcImpl: mockRpc(pendSim) }))[0]);
  const spendArgs = [StellarSdk.Address.fromString(G).toScVal(),
    StellarSdk.nativeToScVal(1n, { type: "i128" })];
  await guardedAsync("invokeContract denied", () => invokeContract({
    contractId: C, method: "spend", args: spendArgs, signer: kp,
    rpcImpl: mockRpc(() => ({ error: "Error(Contract, #15)" })) }));
  // Success result: post-pollution guarded. Building it under
  // pre-existing pollution dies inside SDK assembleTransaction
  // (it reads polluted fields off plain objects) — realm
  // pollution breaking SDK internals is the bound, not the
  // result shape.
  const invokeOk = () => invokeContract({
    contractId: C, method: "spend", args: spendArgs, signer: kp,
    rpcImpl: mockRpc(simOk), sleepImpl: async () => {},
    pollAttempts: 2, pollIntervalMs: 0 });
  const invokeClean = ser(await invokeOk());
  const invokeResult = await invokeOk();
  assert.equal(polluted(() => ser(invokeResult)), invokeClean,
    "invokeContract success post-pollution");
  const acct = new StellarSdk.Account(kp.publicKey(), "7");
  const tx = new StellarSdk.TransactionBuilder(acct,
    { fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(StellarSdk.Operation.payment(
      { destination: G, asset: StellarSdk.Asset.native(),
        amount: "1" }))
    .setTimeout(60).build();
  await guardedAsync("submitAndConfirmTx",
    () => submitAndConfirmTx(tx, { signer: kp,
      rpcImpl: mockRpc(simOk), sleepImpl: async () => {} }));
  const voidSim = () => ({ result: { auth: [],
    retval: StellarSdk.xdr.ScVal.scvVoid() } });
  await guardedAsync("VaultClient.checkSpend ok",
    () => new VaultClient({ contractId: C, agentKeypair: kp,
      rpcImpl: mockRpc(voidSim) })
      .checkSpend({ to: G, amountXlm: "0.1" }));
  await guardedAsync("VaultClient.checkSpend denied",
    () => new VaultClient({ contractId: C, agentKeypair: kp,
      rpcImpl: mockRpc(() => ({ error: "Error(Contract, #6)" })) })
      .checkSpend({ to: G, amountXlm: "0.1" }));
  const ipol = { merchants: { [G]: { category: "data" } },
    requireIntent: true };
  await guardedAsync("VaultClient.spend intent-deny",
    () => new VaultClient({ contractId: C, agentKeypair: kp,
      rpcImpl: mockRpc(simOk), intentPolicy: ipol })
      .spend({ to: G2, amountXlm: "0.1" }));
  await guardedAsync("OwnerClient result",
    () => new OwnerClient({ contractId: C, ownerKeypair: kp,
      invokeImpl: async () => ({ ok: true, hash: "ab", ledger: 1,
        denied: { code: "X" } }) }).pause());
});

const vstate = () => ({ name: "v", contractId: C, asset: "native",
  state: { policy: { per_tx_cap: 10n, window_limit: 20n,
      window_ledgers: 5, owner: G, agent: G2, token: C },
    allowlist: [G], merchantCaps: {} } });

test("dashboard annotate/preview and notify surfaces guarded", () => {
  guarded("buildPreview", () => buildPreview(vstate(),
    new URLSearchParams({ perTxCap: "2" })));
  guarded("buildPreview.proposed", () => buildPreview(vstate(),
    new URLSearchParams({})).proposed);
  const fleet = () => ({ vaults: [vstate()], totals: {} });
  const clean = ser(annotateFleet(fleet()));
  const data = fleet();
  const out = annotateFleet(data);
  assert.equal(out, data, "annotateFleet keeps in-place identity");
  assert.equal(polluted(() => ser(out)), clean,
    "annotateFleet post-pollution");
  assert.equal(polluted(() => ser(annotateFleet(fleet()))), clean,
    "annotateFleet pre-existing pollution");
  guarded("parseWebhookMap",
    () => parseWebhookMap(`${C}=https://example.com/hook`));
  guarded("normalizeWebhookByVault",
    () => normalizeWebhookByVault({ [C]: "https://example.com/hook" }));
  guarded("parseVaultList", () => parseVaultList(C));
  guarded("parseArgs", () => parseArgs(["--once"], {}));
  guarded("WEBHOOK_FORMATS", () => WEBHOOK_FORMATS);
  assert.ok(Object.isFrozen(WEBHOOK_FORMATS));
  assert.throws(() => WEBHOOK_FORMATS.push("evil"), TypeError);
  // deploymentDefaults reads the demo dir; shape only here.
  assert.equal(typeof deploymentDefaults().vault, "string");
});

test("saveState persisted bytes survive pre-existing pollution", () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-state-"));
  const p = join(dir, "state.json");
  const state = () => ({ version: 1, vaults: { [C]: {
    seen: ["requested:1"], seeded: true, cursorLedger: 5 } } });
  saveState(p, state());
  const clean = readFileSync(p, "utf8");
  polluted(() => saveState(p, state()));
  assert.equal(readFileSync(p, "utf8"), clean);
  const caller = state();
  saveState(p, caller);
  assert.deepEqual(caller, state(), "caller state unmutated");
});

test("identity bounds pinned: snapshotArray elements, RegExp export", () => {
  const el = { a: { b: 1 } };
  const arr = snapshotArray([el], "x");
  assert.equal(arr[0], el, "element identity preserved");
  // The array itself is guarded, but its elements are
  // caller-owned identity objects: stringifying the element
  // (or the array, which reaches the element) under later
  // pollution is the documented bound — guarding it would
  // mutate the caller's object.
  assert.equal(polluted(() => JSON.stringify(el)),
    JSON.stringify({ evil: 1 }));
  // VAULT_ID_RE is a RegExp identity export; JSON is not its
  // surface and freezing would break lastIndex semantics.
  // BigInt slots: realm toJSON lookup on a primitive cannot be
  // shadowed per-value, and converting capStroops/decoded
  // amounts to strings would break the typed API. The plain
  // nodes around them are guarded (tests above); the slot
  // itself under pollution is the bound. jsonSafeValue (MCP /
  // dashboard JSON surfaces) already converts BigInt in-walk.
  assert.equal(polluted(() => JSON.stringify(5n)),
    JSON.stringify({ evil: 1 }));
  assert.ok(VAULT_ID_RE instanceof RegExp);
  assert.equal(polluted(() => JSON.stringify(VAULT_ID_RE)),
    JSON.stringify({ evil: 1 }));
});
