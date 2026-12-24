// Error-echo trust: the notify/indexer transport sanitizers were
// hardened in earlier rounds, but the remaining e.message echo
// surfaces still rode raw. Proven consequences (2026-12-24 probe,
// real submitAndConfirmTx / invokeContract / restoreArchivedEntries
// / extendDueEntries / parseInstanceEntry / runKeeper / callTool /
// indexFleet / deploymentDefaults / dashboard+report CLIs, random
// throwaway seed): an RPC throw carrying a seed/ANSI/bidi/
// credentialed URL rode verbatim into TX_UNCONFIRMED's "(last RPC
// error: …)" (vault x2, ttl x1), simulation-failed and send-ERROR
// text, ttl restore failures[], instance-storage problems, keeper
// JSON log + results, MCP tool errorText, indexFleet
// stateError/eventsError/denials coverage.error, and a seed-shaped
// registry/demo path rode dashboard/report stderr and the
// deploymentDefaults read error; a null-prototype RPC throw masked
// TX_UNCONFIRMED entirely (unnamed TypeError, hash lost), a
// throwing message getter rejected with the seed itself, and
// TOLLGATE_INTENT_POLICY's JSON parse error echoed a seed prefix
// despite "(value not echoed)". One shared sanitizeErrorText recipe
// (lint.js; notify/indexer now alias it) covers every surface,
// non-Error throws name "unknown error", and honest errors stay
// byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { invokeContract, submitAndConfirmTx } from "../src/vault.js";
import {
  extendDueEntries, parseInstanceEntry, restoreArchivedEntries,
  instanceLedgerKey,
} from "../src/ttl.js";
import { runKeeper } from "../src/ttl-keeper.js";
import { callTool, intentPolicyFromEnv } from "../src/mcp.js";
import { indexFleet } from "../src/indexer.js";
import { deploymentDefaults } from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = `\x1b[31m${SECRET}\x1b[0m \u202e https://user:hunter2pw@rpc.example/key`;
const clean = (s, label) => {
  assert.ok(!String(s).includes(SECRET), `${label}: seed echoed: ${s}`);
  assert.ok(!String(s).includes("hunter2pw"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(String(s)), `${label}: ANSI/bidi echoed`);
};
const simOk = () => ({
  _parsed: true, minResourceFee: "1000",
  result: { auth: [], retval: StellarSdk.nativeToScVal(0n, { type: "i128" }) },
  transactionData: new StellarSdk.SorobanDataBuilder().setResourceFee(1000),
});
const mockRpc = ({ send, get, sim }) => ({
  async getAccount(pub) { return new StellarSdk.Account(pub, "7"); },
  async simulateTransaction() { return sim ? sim() : simOk(); },
  async sendTransaction(tx) { return send(tx); },
  async getTransaction(hash) { return get(hash); },
});
const invokeSpend = (rpcImpl) => invokeContract({
  contractId: VAULT, method: "spend",
  args: [StellarSdk.Address.fromString(
    StellarSdk.Keypair.random().publicKey()).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" })],
  signer: StellarSdk.Keypair.random(), rpcImpl,
  sleepImpl: async () => {}, pollAttempts: 2, pollIntervalMs: 0,
});
const fakeTx = { hash: () => Buffer.alloc(32, 7) };
const HASH = "07".repeat(32);

test("vault TX_UNCONFIRMED last RPC error sanitized, hash kept, honest exact", async () => {
  for (const thrown of [new Error(EVIL), SECRET, Object.create(null),
    { get message() { throw new Error(SECRET); } }, null]) {
    await assert.rejects(() => submitAndConfirmTx(fakeTx, {
      rpcImpl: { sendTransaction: async () => ({ status: "PENDING" }),
        getTransaction: async () => { throw thrown; } },
      pollAttempts: 1, sleepImpl: async () => {},
    }), (e) => {
      assert.equal(e.code, "TX_UNCONFIRMED");
      assert.equal(e.hash, HASH);
      clean(e.message, "submitAndConfirmTx");
      return true;
    });
  }
  await assert.rejects(() => submitAndConfirmTx(fakeTx, {
    rpcImpl: { sendTransaction: async () => { throw new Error(EVIL); },
      getTransaction: async () => ({ status: "NOT_FOUND" }) },
    pollAttempts: 1, sleepImpl: async () => {},
  }), (e) => e.code === "TX_UNCONFIRMED" && (clean(e.message, "send throw"), true));
  // Honest RPC error: byte-identical to the pre-fix message.
  await assert.rejects(() => submitAndConfirmTx(fakeTx, {
    rpcImpl: { sendTransaction: async () => ({ status: "PENDING" }),
      getTransaction: async () => { throw new Error("RPC 503"); } },
    pollAttempts: 1, sleepImpl: async () => {},
  }), (e) => e.message ===
    `tx not confirmed in time: ${HASH} — check this hash on-chain ` +
    "before retrying; a blind retry can double-spend if it landed " +
    "(last RPC error: RPC 503)");
  // invokeContract's twin surface.
  await assert.rejects(() => invokeSpend(mockRpc({
    send: async (tx) => ({ status: "PENDING",
      hash: Buffer.from(tx.hash()).toString("hex") }),
    get: async () => { throw new Error(EVIL); },
  })), (e) => e.code === "TX_UNCONFIRMED"
    && (clean(e.message, "invokeContract"), true));
});

test("vault simulation/send error text sanitized, honest exact", async () => {
  await assert.rejects(() => invokeSpend(mockRpc({
    sim: () => ({ error: EVIL }),
    send: async () => ({ status: "PENDING" }),
    get: async () => ({ status: "NOT_FOUND" }),
  })), (e) => (clean(e.message, "sim.error"), true));
  await assert.rejects(() => invokeSpend(mockRpc({
    sim: () => ({ error: "resource limit exceeded" }),
    send: async () => ({ status: "PENDING" }),
    get: async () => ({ status: "NOT_FOUND" }),
  })), (e) => e.message ===
    "simulation failed: resource limit exceeded");
  await assert.rejects(() => submitAndConfirmTx(fakeTx, {
    rpcImpl: { sendTransaction: async () =>
        ({ status: "ERROR", errorResult: EVIL }),
      getTransaction: async () => ({ status: "NOT_FOUND" }) },
    pollAttempts: 1, sleepImpl: async () => {},
  }), (e) => e.code === "SEND_FAILED"
    && (clean(e.message, "send ERROR"), true));
});

test("ttl restore failures / last RPC error / storage problem sanitized", async () => {
  const signer = StellarSdk.Keypair.random();
  const archived = { status: "archived-or-absent", label: "instance",
    ledgerKey: instanceLedgerKey(VAULT) };
  const restore = (rpcImpl) => restoreArchivedEntries(
    { entries: [archived] }, { signerKeypair: signer, rpcImpl });
  for (const rpcImpl of [
    { getAccount: async () => { throw new Error(EVIL); } },
    { getAccount: async () => { throw Object.create(null); } },
    { getAccount: async (p) => new StellarSdk.Account(p, "7"),
      simulateTransaction: async () => ({ error: EVIL }) },
    { getAccount: async (p) => new StellarSdk.Account(p, "7"),
      simulateTransaction: async () => simOk(),
      sendTransaction: async () => ({ status: "ERROR", detail: EVIL }) },
  ]) {
    const r = await restore(rpcImpl);
    assert.equal(typeof r.failures[0].error, "string");
    clean(r.failures[0].error, "restore failures");
  }
  const honest = await restore({
    getAccount: async (p) => new StellarSdk.Account(p, "7"),
    simulateTransaction: async () =>
      ({ error: "HostError: Error(Contract, #14)" }) });
  assert.equal(honest.failures[0].error,
    "simulation failed: HostError: Error(Contract, #14)");
  // extendDueEntries TX_UNCONFIRMED last RPC error.
  await assert.rejects(() => extendDueEntries(
    { entries: [{ ...archived, status: "due" }], extendToLedgers: 518400 },
    { signerKeypair: signer, sleepImpl: async () => {},
      rpcImpl: mockRpc({
        send: async () => ({ status: "PENDING" }),
        get: async () => { throw new Error(EVIL); } }) }),
    (e) => e.code === "TX_UNCONFIRMED"
      && (clean(e.message, "ttl lastRpcError"), true));
  // Instance-storage decode problem text.
  const parsed = parseInstanceEntry({ val: { contractData: { val: {
    instance: {
      executable: { type: "contractExecutableWasm",
        value: new Uint8Array(32) },
      storage: [{ get key() { throw new Error(EVIL); } }] } } } } });
  clean(parsed.problems.map((p) => p.message).join(" "), "storage problem");
});

test("keeper log/results sanitized, non-Error named, honest exact", async () => {
  const logs = [];
  const r = await runKeeper({ vaults: [VAULT], check: true,
    checkImpl: async () => { throw new Error(EVIL); },
    log: (l) => logs.push(l) });
  clean(logs.join(""), "keeper log");
  clean(r.results[0].error, "keeper results");
  const logs2 = [];
  const r2 = await runKeeper({ vaults: [VAULT], check: true,
    checkImpl: async () => { throw Object.create(null); },
    log: (l) => logs2.push(l) });
  assert.equal(r2.results[0].error, "unknown error");
  assert.equal(JSON.parse(logs2[0]).error, "unknown error");
  const logs3 = [];
  await runKeeper({ vaults: [VAULT], check: true,
    checkImpl: async () => { throw new Error("rpc down"); },
    log: (l) => logs3.push(l) });
  assert.equal(logs3[0], JSON.stringify({ type: "tollgate.ttl.error",
    contractId: VAULT, error: "rpc down" }));
});

test("mcp tool error sanitized, intent policy never echoes, honest exact", async () => {
  const evil = await callTool("tollgate_pending", {}, {
    getVault: () => ({ getPending: async () => { throw new Error(EVIL); } }) });
  clean(evil.content[0].text, "mcp errorText");
  const honest = await callTool("tollgate_pending", {}, {
    getVault: () => ({ getPending: async () => {
      throw new Error("rpc down"); } }) });
  assert.equal(honest.content[0].text,
    JSON.stringify({ error: "rpc down" }, null, 2));
  assert.throws(
    () => intentPolicyFromEnv({ TOLLGATE_INTENT_POLICY: SECRET }),
    (e) => !e.message.includes(SECRET.slice(0, 10))
      && /not valid JSON/.test(e.message));
  assert.throws(() => intentPolicyFromEnv({
    TOLLGATE_INTENT_POLICY: JSON.stringify({ [SECRET]: 1 }) }),
    (e) => (clean(e.message, "intent validate"), true));
});

test("indexFleet state/events/denials errors sanitized, honest exact", async () => {
  const out = await indexFleet([{ contractId: VAULT, name: "x", agent: "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B" }], {
    fetchState: async () => { throw new Error(EVIL); },
    fetchEvents: async () => { throw new Error(EVIL); },
    fetchDenialsImpl: async () => { throw new Error(EVIL); } });
  clean(out.vaults[0].stateError, "stateError");
  clean(out.coverage.eventsError, "eventsError");
  clean(out.vaults[0].denialsCoverage.error, "denials coverage.error");
  const junk = await indexFleet([{ contractId: VAULT, name: "x", agent: "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B" }], {
    fetchState: async () => { throw Object.create(null); },
    fetchEvents: async () => { throw null; },
    fetchDenialsImpl: async () => {
      throw { get message() { throw new Error(SECRET); } }; } });
  assert.equal(junk.vaults[0].stateError, "unknown error");
  assert.equal(junk.coverage.eventsError, "unknown error");
  assert.equal(junk.vaults[0].denialsCoverage.error, "unknown error");
  const honest = await indexFleet([{ contractId: VAULT, name: "x", agent: "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B" }], {
    fetchState: async () => { throw new Error("rpc down"); },
    fetchEvents: async () => [],
    fetchDenialsImpl: async () => ({ denials: [],
      coverage: { complete: true } }) });
  assert.equal(honest.vaults[0].stateError, "rpc down");
});

test("deploymentDefaults read error and CLI stderr never echo a seed path", () => {
  const base = mkdtempSync(join(tmpdir(), "tollgate-echo-"));
  try {
    const seedDir = join(base, SECRET);
    mkdirSync(seedDir);
    writeFileSync(join(seedDir, "approval-deployment.json"), "{}");
    assert.throws(
      () => deploymentDefaults(join(seedDir, "approval-deployment.json", "sub")),
      (e) => (clean(e.message, "deploymentDefaults"), true));
    for (const file of ["dashboard.js", "report.js"]) {
      const p = spawnSync("node",
        [new URL(`../src/${file}`, import.meta.url).pathname,
          "--registry", join(base, SECRET, "vaults.json")],
        { encoding: "utf8", timeout: 15000 });
      clean(p.stderr, `${file} stderr`);
      const honest = spawnSync("node",
        [new URL(`../src/${file}`, import.meta.url).pathname,
          "--registry", join(base, "missing", "vaults.json")],
        { encoding: "utf8", timeout: 15000 });
      assert.ok(honest.stderr.includes(
        `registry not found: ${join(base, "missing", "vaults.json")}`),
        `${file} honest stderr: ${honest.stderr}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
