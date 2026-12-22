// Operate-tool file trust (2026-12-22 probe): the demo surface was
// migrated to shared validators, but src/ operate tools still read
// registry/state/deployment files bare — report.js bare-parsed its
// registry (malformed/non-array died unnamed, an empty registry
// exported a zero-row audit report exit 0, missing fields surfaced
// as unnamed SDK errors inside stateError), ttl-keeper swallowed
// every registry error into a misleading "no vault: pass --vault"
// and silently dropped entries without contractId (that vault is
// then never maintained, healthy possible), notify silently fell
// back past a malformed approval-deployment.json to watch a
// different vault and accepted an account as the vault id, its
// loadState accepted vaults:[] (dedupe state silently lost on
// save -> backlog re-notified every poll) and seen-as-string
// (char-wise Set -> dedupe broken), and dashboard loadRegistry
// accepted merchant-as-contract, junk owner, network:"mainnet"
// and duplicate entry names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as reportMain } from "../src/report.js";
import { fleetVaults } from "../src/ttl-keeper.js";
import { deploymentDefaults, loadState } from "../src/notify.js";
import { loadRegistry } from "../src/dashboard.js";

const C = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const C2 = "CBGOAOMEJTL3VTGIY7QHDHHNH3JWLEQVWW4X5ZOIWVUVRYAVDQZCWPZ4";
const G = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const dir = mkdtempSync(join(tmpdir(), "tollgate-operate-trust-"));
const write = (name, value) => {
  const p = join(dir, name);
  writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value));
  return p;
};
const deadEnv = { TOLLGATE_RPC_URL: "http://127.0.0.1:9" };

test("report refuses a malformed/non-array/empty/wrong-kind registry named, before indexing", async () => {
  await assert.rejects(
    reportMain(["--registry", write("bad.json", "{nope")], deadEnv),
    /registry .*bad\.json is not valid JSON/);
  await assert.rejects(
    reportMain(["--registry", write("obj.json", { contractId: C })], deadEnv),
    /must be a JSON array/);
  await assert.rejects(
    reportMain(["--registry", write("empty.json", [])], deadEnv),
    /names no vaults/);
  await assert.rejects(
    reportMain(["--registry", write("nofields.json", [{ name: "a" }])], deadEnv),
    /contractId must be a valid/);
  await assert.rejects(
    reportMain(["--registry", write("acct.json", [{ contractId: G, agent: G }])], deadEnv),
    /contractId must be a valid C/);
  const src = readFileSync(new URL("../src/report.js", import.meta.url), "utf8");
  assert.ok(!src.includes("JSON.parse(readFileSync"),
    "report.js must not bare-parse the registry");
});

test("ttl-keeper fleet registry errors are named, entries never silently dropped", () => {
  assert.throws(() => fleetVaults(write("ttl-bad.json", "{nope")),
    /ttl-bad\.json is not valid JSON/);
  assert.throws(() => fleetVaults(write("ttl-obj.json", { x: 1 })),
    /must be a JSON array/);
  assert.throws(() => fleetVaults(write("ttl-empty.json", [])),
    /names no vaults/);
  assert.throws(
    () => fleetVaults(write("ttl-missing.json",
      [{ name: "a" }, { name: "b", contractId: C2 }])),
    /entry 1.*contractId/);
  assert.throws(
    () => fleetVaults(write("ttl-acct.json", [{ contractId: G }])),
    /contractId must be a valid C/);
  assert.deepEqual(
    fleetVaults(write("ttl-ok.json", [{ contractId: C }, { contractId: C }])),
    [C], "duplicates collapse to one maintained vault");
});

test("notify deployment defaults: present-but-broken is named, never a silent fallback", () => {
  const d1 = mkdtempSync(join(tmpdir(), "tollgate-notify-def-"));
  assert.deepEqual(deploymentDefaults(d1),
    { vault: null, sourceAccount: null }, "both absent stays absent");
  writeFileSync(join(d1, "vault-deployment.json"),
    JSON.stringify({ contractId: C2, owner: G }));
  writeFileSync(join(d1, "approval-deployment.json"), "{nope");
  assert.throws(() => deploymentDefaults(d1),
    /approval-deployment\.json is not valid JSON/);
  writeFileSync(join(d1, "approval-deployment.json"),
    JSON.stringify({ contractId: G, owner: "junk" }));
  assert.throws(() => deploymentDefaults(d1),
    /approval-deployment\.json.*contractId must be a valid contract/);
  writeFileSync(join(d1, "approval-deployment.json"),
    JSON.stringify({ contractId: C, owner: G, network: "mainnet" }));
  assert.throws(() => deploymentDefaults(d1), /network must be "testnet"/);
  writeFileSync(join(d1, "approval-deployment.json"),
    JSON.stringify({ contractId: C, owner: G }));
  assert.deepEqual(deploymentDefaults(d1),
    { vault: C, sourceAccount: G });
});

test("notify loadState rejects shapes that silently lose dedupe state", () => {
  const bad = [
    ["array-vaults", { version: 1, vaults: [] }],
    ["seen-string", { version: 1, vaults: { [C]: { seen: "requested:5", seeded: true } } }],
    ["seen-junk", { version: 1, vaults: { [C]: { seen: [1], seeded: true } } }],
    ["seeded-junk", { version: 1, vaults: { [C]: { seen: [], seeded: "yes" } } }],
    ["cursor-junk", { version: 1, vaults: { [C]: { seen: [], seeded: true, cursorLedger: "x" } } }],
    ["vault-null", { version: 1, vaults: { [C]: null } }],
  ];
  for (const [name, value] of bad)
    assert.throws(() => loadState(write(`${name}.json`, value)),
      /unknown format|fix or delete/, name);
  const ok = { version: 1, vaults: { [C]: {
    seen: ["requested:5"], seeded: true, cursorLedger: 42,
    updatedAt: "2026-12-22T00:00:00.000Z" } } };
  assert.deepEqual(loadState(write("state-ok.json", ok)), ok);
});

test("dashboard loadRegistry kind-checks optional fields and duplicate names", () => {
  assert.throws(
    () => loadRegistry(write("dash-merchant.json",
      [{ contractId: C, agent: G, merchant: C2 }])),
    /merchant must be a valid G/);
  assert.throws(
    () => loadRegistry(write("dash-owner.json",
      [{ contractId: C, agent: G, owner: "junk" }])),
    /owner must be a valid G/);
  assert.throws(
    () => loadRegistry(write("dash-net.json",
      [{ contractId: C, agent: G, network: "mainnet" }])),
    /network must be "testnet"/);
  assert.throws(
    () => loadRegistry(write("dash-dup.json",
      [{ contractId: C, agent: G, name: "a" },
       { contractId: C2, agent: G, name: "a" }])),
    /duplicate.*name/);
});
