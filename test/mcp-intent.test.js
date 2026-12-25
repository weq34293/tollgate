// Intent binding at the MCP tool layer: the owner wires the intent
// policy via TOLLGATE_INTENT_POLICY (JSON in env, never agent-supplied
// arguments — the agent must not be able to declare its own purpose
// policy), the three spend tools accept an optional intent
// {category, resourceUrl}, and VaultClient's existing gate decides
// before any RPC. Fail-closed house style: malformed env JSON/policy
// throws named at startup, intent without a wired policy is a named
// error (never silently ignored), malformed intent shapes are named,
// unknown intent fields get the same did-you-mean rejection as every
// other MCP argument. No policy + no intent = the old behavior
// exactly, arguments passed through untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool, TOOLS, vaultFromEnv } from "../src/mcp.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { spawn } from "node:child_process";

const MERCHANT = StellarSdk.Keypair.random().publicKey();
const AGENT = StellarSdk.Keypair.random();
const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const POLICY = {
  merchants: {
    [MERCHANT]: {
      category: "data-api",
      maxAmount: "0.5",
      hosts: ["api.example.com"],
    },
  },
};
const envWithPolicy = (policy = POLICY) => ({
  TOLLGATE_VAULT: VAULT,
  TOLLGATE_AGENT_PUBLIC: AGENT.publicKey(),
  TOLLGATE_INTENT_POLICY: JSON.stringify(policy),
});
const errOf = (res) => JSON.parse(res.content[0].text).error;

test("spend tool schemas declare optional intent, closed to unknown fields", () => {
  for (const name of ["tollgate_check_spend", "tollgate_spend",
                      "tollgate_request_spend"]) {
    const tool = TOOLS.find((t) => t.name === name);
    const intent = tool.inputSchema.properties.intent;
    assert.ok(intent, `${name} must declare intent`);
    assert.equal(intent.type, "object", name);
    assert.equal(intent.additionalProperties, false, name);
    assert.deepEqual(Object.keys(intent.properties).sort(),
      ["category", "resourceUrl"], name);
    assert.ok(!tool.inputSchema.required.includes("intent"),
      `${name}: intent stays optional in the schema`);
    // The denied shape must admit off-chain INTENT_* denials, which
    // carry no contract errorCode — inventing one would be a lie a
    // strict client then validates against.
    const denied = tool.outputSchema.properties.denied;
    assert.ok(!denied.required.includes("errorCode"),
      `${name}: errorCode cannot be required (INTENT_* has none)`);
    assert.deepEqual(denied.required.sort(), ["code", "fix", "message"]);
  }
  // Non-spend tools do not grow an intent argument.
  for (const name of ["tollgate_pending", "tollgate_simulate",
                      "tollgate_lint", "tollgate_diff",
                      "tollgate_recommend"]) {
    const tool = TOOLS.find((t) => t.name === name);
    assert.equal(tool.inputSchema.properties.intent, undefined, name);
  }
});

test("vaultFromEnv parses TOLLGATE_INTENT_POLICY into the VaultClient", () => {
  const vault = vaultFromEnv(envWithPolicy());
  assert.deepEqual(vault.intentPolicy, POLICY);
  assert.equal(vault.readOnly, true);
  // Unset / empty-means-unset: no policy, old behavior.
  const { TOLLGATE_INTENT_POLICY, ...noPolicy } = envWithPolicy();
  assert.equal(vaultFromEnv(noPolicy).intentPolicy, undefined);
  assert.equal(vaultFromEnv({ ...noPolicy, TOLLGATE_INTENT_POLICY: "  " })
    .intentPolicy, undefined);
});

test("malformed TOLLGATE_INTENT_POLICY throws named, never silently disables", () => {
  const base = envWithPolicy();
  assert.throws(() => vaultFromEnv(
    { ...base, TOLLGATE_INTENT_POLICY: "{not json" }),
    /TOLLGATE_INTENT_POLICY is not valid JSON/);
  assert.throws(() => vaultFromEnv(
    { ...base, TOLLGATE_INTENT_POLICY: JSON.stringify(
      { merchants: { [MERCHANT]: { categroy: "data-api" } } }) }),
    /TOLLGATE_INTENT_POLICY: .*categroy is not a known field/);
  assert.throws(() => vaultFromEnv(
    { ...base, TOLLGATE_INTENT_POLICY: JSON.stringify({ merchants: {} }) }),
    /TOLLGATE_INTENT_POLICY: .*merchants must map/);
  assert.throws(() => vaultFromEnv(
    { ...base, TOLLGATE_INTENT_POLICY: JSON.stringify(["data-api"]) }),
    /TOLLGATE_INTENT_POLICY: .*must be an object/);
  assert.throws(() => vaultFromEnv(
    { ...base, TOLLGATE_INTENT_POLICY: JSON.stringify(
      { merchants: { [MERCHANT]: { category: "data-api",
                                   maxAmount: "0" } } }) }),
    /TOLLGATE_INTENT_POLICY: .*maxAmount must be positive/);
});

test("policy wired via env: spend tools deny typed INTENT_* before any RPC", async () => {
  // Real VaultClient from env; the gate fires before RPC, so these
  // answers need no network — a missing gate would attempt a live
  // simulation against a fake vault id instead of denying typed.
  const deps = { env: envWithPolicy() };
  const missing = await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.2" }, deps);
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.ok, false);
  assert.equal(missing.structuredContent.denied.code, "INTENT_MISSING");
  assert.equal(missing.structuredContent.denied.errorCode, undefined);
  assert.equal(typeof missing.structuredContent.denied.fix, "string");

  const drift = await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.2", intent: { category: "shopping" } },
    deps);
  assert.equal(drift.structuredContent.denied.code,
    "INTENT_CATEGORY_MISMATCH");

  const lookalike = await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.2",
      intent: { category: "data-api",
                resourceUrl: "https://api.example.com.evil.com/v1" } },
    deps);
  assert.equal(lookalike.structuredContent.denied.code,
    "INTENT_HOST_MISMATCH");

  const above = await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.5000001",
      intent: { category: "data-api",
                resourceUrl: "https://api.example.com/v1" } }, deps);
  assert.equal(above.structuredContent.denied.code,
    "INTENT_AMOUNT_ABOVE_DECLARED");
});

test("intent is passed through to the vault untouched on all spend tools", async () => {
  const seen = [];
  const fakeVault = {
    intentPolicy: POLICY,
    checkSpend: async (args) => { seen.push(["check", args]);
      return { ok: true }; },
    spend: async (args) => { seen.push(["spend", args]);
      return { ok: true, hash: "abc" }; },
    requestSpend: async (args) => { seen.push(["request", args]);
      return { ok: true, hash: "def", requestId: 7 }; },
  };
  const intent = { category: "data-api",
                   resourceUrl: "https://api.example.com/v1" };
  for (const name of ["tollgate_check_spend", "tollgate_spend",
                      "tollgate_request_spend"]) {
    const res = await callTool(name,
      { to: MERCHANT, amountXlm: "0.2", intent },
      { getVault: () => fakeVault });
    assert.equal(res.isError, undefined, name);
  }
  assert.deepEqual(seen.map(([k]) => k), ["check", "spend", "request"]);
  for (const [, args] of seen)
    assert.deepEqual(args, { to: MERCHANT, amountXlm: "0.2", intent });
});

test("intent without a wired policy is a named error, vault never called", async () => {
  let called = false;
  const fakeVault = {
    checkSpend: async () => { called = true; return { ok: true }; },
    spend: async () => { called = true; return { ok: true }; },
    requestSpend: async () => { called = true; return { ok: true }; },
  };
  for (const name of ["tollgate_check_spend", "tollgate_spend",
                      "tollgate_request_spend"]) {
    const res = await callTool(name,
      { to: MERCHANT, amountXlm: "0.2", intent: { category: "data-api" } },
      { getVault: () => fakeVault });
    assert.equal(res.isError, true, name);
    assert.match(errOf(res), /TOLLGATE_INTENT_POLICY/, name);
    assert.match(errOf(res), /refusing to silently ignore/, name);
  }
  assert.equal(called, false);
});

test("unknown intent fields rejected named with did-you-mean", async () => {
  let called = false;
  const deps = { getVault: () => ({
    intentPolicy: POLICY,
    spend: async () => { called = true; return { ok: true }; },
  }) };
  const res = await callTool("tollgate_spend",
    { to: MERCHANT, amountXlm: "0.2", intent: { categroy: "data-api" } },
    deps);
  assert.equal(res.isError, true);
  assert.match(errOf(res),
    /unknown field "categroy" in intent.*did you mean "category"/s);
  assert.equal(called, false);
});

test("malformed intent shapes are named errors, vault never called", async () => {
  let called = false;
  const deps = { getVault: () => ({
    intentPolicy: POLICY,
    checkSpend: async () => { called = true; return { ok: true }; },
  }) };
  const cases = [
    ["data-api", /intent must be an object/],
    [["data-api"], /intent must be an object/],
    [{ category: 42 }, /intent\.category must be a string/],
    [{ category: "data-api", resourceUrl: 42 },
      /intent\.resourceUrl must be a string/],
  ];
  for (const [intent, re] of cases) {
    const res = await callTool("tollgate_check_spend",
      { to: MERCHANT, amountXlm: "0.2", intent }, deps);
    assert.equal(res.isError, true, JSON.stringify(intent));
    assert.match(errOf(res), re, JSON.stringify(intent));
  }
  assert.equal(called, false);
});

test("no policy + no intent: arguments pass through byte-for-byte as before", async () => {
  const seen = [];
  const deps = { getVault: () => ({
    checkSpend: async (args) => { seen.push(args); return { ok: true }; },
    spend: async (args) => { seen.push(args);
      return { ok: true, hash: "abc" }; },
  }) };
  await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.2" }, deps);
  await callTool("tollgate_spend", { to: MERCHANT, amountXlm: "0.2" }, deps);
  // No intent key is invented, nothing is added or renamed.
  assert.deepEqual(seen, [
    { to: MERCHANT, amountXlm: "0.2" },
    { to: MERCHANT, amountXlm: "0.2" },
  ]);
});

test("read-only mode: intent gate still applies to check, spend stays read-only", async () => {
  const deps = { env: envWithPolicy() }; // public key only
  const check = await callTool("tollgate_check_spend",
    { to: MERCHANT, amountXlm: "0.2" }, deps);
  assert.equal(check.structuredContent.denied.code, "INTENT_MISSING");
  const spend = await callTool("tollgate_spend",
    { to: MERCHANT, amountXlm: "0.2", intent: { category: "data-api" } },
    deps);
  assert.equal(spend.isError, true);
  assert.match(errOf(spend), /read-only/);
});

test("server startup refuses a malformed TOLLGATE_INTENT_POLICY, named", async () => {
  const run = (extraEnv, lines) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["src/mcp.js"], {
      env: { ...process.env, TOLLGATE_VAULT: "",
             TOLLGATE_AGENT_SECRET: "", TOLLGATE_AGENT_PUBLIC: "",
             ...extraEnv },
    });
    let out = "", err = "";
    proc.stdout.on("data", (d) => { out += d; });
    proc.stderr.on("data", (d) => { err += d; });
    proc.stdin.end(lines);
    const timer = setTimeout(() => {
      proc.kill(); reject(new Error("mcp startup probe timed out"));
    }, 10000);
    proc.on("exit", (code) => { clearTimeout(timer);
      resolve({ code, out, err }); });
    proc.on("error", reject);
  });
  const ping = JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "ping" }) + "\n";
  // Malformed policy: the guard the owner meant to wire must not
  // silently vanish — the server refuses to start, naming the var.
  const bad = await run({ TOLLGATE_INTENT_POLICY: "{not json" }, ping);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /TOLLGATE_INTENT_POLICY is not valid JSON/);
  // Well-formed policy (even before a vault is configured) starts
  // and serves; offline tools keep working.
  const good = await run(
    { TOLLGATE_INTENT_POLICY: JSON.stringify(POLICY) }, ping);
  assert.equal(good.code, 0, good.err);
  assert.deepEqual(JSON.parse(good.out.trim()),
    { jsonrpc: "2.0", id: 1, result: {} });
});
