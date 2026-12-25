import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, callTool, TOOLS, serveStdio, vaultFromEnv } from "../src/mcp.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";

const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const body = (res) => JSON.parse(res.result.content[0].text);

test("initialize + tools/list expose the eight tollgate tools", async () => {
  const init = await handleMessage(rpc("initialize", { protocolVersion: "2024-11-05" }));
  assert.equal(init.result.serverInfo.name, "tollgate");
  assert.equal(init.result.protocolVersion, "2024-11-05");
  const list = await handleMessage(rpc("tools/list"));
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["tollgate_simulate", "tollgate_check_spend", "tollgate_spend",
     "tollgate_request_spend", "tollgate_pending", "tollgate_recommend",
     "tollgate_lint", "tollgate_diff"]);
  for (const t of TOOLS) assert.equal(t.inputSchema.type, "object");
});

test("notifications get no reply; unknown methods get -32601", async () => {
  assert.equal(await handleMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const res = await handleMessage(rpc("nope/nope"));
  assert.equal(res.error.code, -32601);
});

test("tollgate_simulate works offline with no env config", async () => {
  const res = await handleMessage(rpc("tools/call", {
    name: "tollgate_simulate",
    arguments: {
      policy: {
        perTxCap: "1", windowLimit: "5", windowLedgers: 17280,
        allowlist: ["GMERCHANT"], agent: "GAGENT",
      },
      traffic: [
        { to: "GMERCHANT", amount: "1", ledger: 100 },
        { to: "GAGENT", amount: "1", ledger: 101 },
        { to: "GSTRANGER", amount: "1", ledger: 102 },
        ...Array.from({ length: 6 }, (_, i) =>
          ({ to: "GMERCHANT", amount: "1", ledger: 103 + i })),
      ],
    },
  }), { env: {} });
  const out = body(res);
  assert.equal(out.allowed, 5);
  assert.equal(out.byCode.SELF_DEALING, 1);
  assert.equal(out.byCode.MERCHANT_NOT_ALLOWED, 1);
  assert.equal(out.byCode.WINDOW_BUDGET_EXCEEDED, 2);
  assert.equal(out.totalSpentStroops, "50000000");
});

test("live tools route to the vault and keep typed denials", async () => {
  const fakeVault = {
    checkSpend: async () => ({ ok: false, denied: {
      errorCode: 15, code: "APPROVAL_REQUIRED",
      message: "above threshold", fix: "call requestSpend" } }),
    spend: async () => ({ ok: true, hash: "abc", ledger: 42 }),
    requestSpend: async () => ({ ok: true, hash: "def", requestId: 7 }),
    getPending: async () => [{ id: 7, to: "GM", amountStroops: 20_000_000n,
      amountXlm: "2", requestedLedger: 1, expiresLedger: 2 }],
  };
  const deps = { getVault: () => fakeVault };
  const check = body(await handleMessage(rpc("tools/call", {
    name: "tollgate_check_spend",
    arguments: { to: "GM", amountXlm: "2" } }), deps));
  assert.equal(check.denied.code, "APPROVAL_REQUIRED");
  const spent = body(await handleMessage(rpc("tools/call", {
    name: "tollgate_spend",
    arguments: { to: "GM", amountXlm: "0.2" } }), deps));
  assert.equal(spent.hash, "abc");
  const queued = body(await handleMessage(rpc("tools/call", {
    name: "tollgate_request_spend",
    arguments: { to: "GM", amountXlm: "2" } }), deps));
  assert.equal(queued.requestId, 7);
  const pending = body(await handleMessage(rpc("tools/call", {
    name: "tollgate_pending", arguments: {} }), deps));
  assert.equal(pending.pending[0].amountStroops, "20000000"); // BigInt -> string
});

test("missing env config is a tool error, not a crash", async () => {
  const res = await callTool("tollgate_spend",
    { to: "GM", amountXlm: "1" }, { env: {} });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /TOLLGATE_VAULT/);
  const unknown = await callTool("tollgate_nope", {}, { env: {} });
  assert.equal(unknown.isError, true);
});

test("read-only vault can check but not spend", async () => {
  const deps = { getVault: () => ({
    readOnly: true,
    checkSpend: async () => ({ ok: true }),
    spend: async () => { throw new Error("must not be called"); },
  }) };
  const check = await callTool("tollgate_check_spend",
    { to: "GM", amountXlm: "1" }, deps);
  assert.equal(JSON.parse(check.content[0].text).ok, true);
  const spend = await callTool("tollgate_spend",
    { to: "GM", amountXlm: "1" }, deps);
  assert.equal(spend.isError, true);
  assert.match(spend.content[0].text, /read-only/);
});

test("tools declare outputSchema + annotations; results are structured", async () => {
  for (const t of TOOLS) {
    assert.equal(t.outputSchema.type, "object", t.name);
    assert.equal(typeof t.annotations.readOnlyHint, "boolean", t.name);
  }
  const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
  assert.equal(byName.tollgate_simulate.annotations.readOnlyHint, true);
  assert.equal(byName.tollgate_recommend.annotations.readOnlyHint, true);
  assert.equal(byName.tollgate_spend.annotations.destructiveHint, true);
  const deps = { getVault: () => ({
    checkSpend: async () => ({ ok: false, denied: {
      errorCode: 14, code: "MERCHANT_CAP_EXCEEDED",
      message: "sub-budget exceeded", fix: "pay a different merchant" } }),
    spend: async () => ({ ok: true, hash: "abc", ledger: 1 }),
  }) };
  const denied = await callTool("tollgate_check_spend",
    { to: "GM", amountXlm: "1" }, deps);
  assert.equal(denied.isError, true); // business error, agent self-corrects
  assert.equal(denied.structuredContent.denied.code, "MERCHANT_CAP_EXCEEDED");
  assert.deepEqual(JSON.parse(denied.content[0].text), denied.structuredContent);
  const ok = await callTool("tollgate_spend", { to: "GM", amountXlm: "1" }, deps);
  assert.equal(ok.isError, undefined);
  assert.equal(ok.structuredContent.hash, "abc");
});

const labelledTraffic = [
  ...Array.from({ length: 8 }, (_, i) =>
    ({ to: "GAPI", amount: "0.5", ledger: 1000 + i * 100, kind: "legit" })),
  ...Array.from({ length: 4 }, (_, i) =>
    ({ to: "GDATA", amount: "0.25", ledger: 1050 + i * 200, kind: "legit" })),
  ...Array.from({ length: 3 }, (_, i) =>
    ({ to: "GATTACKER", amount: "2", ledger: 1100 + i * 100, kind: "attack" })),
  { to: "GAPI", amount: "50", ledger: 1200, kind: "attack", label: "drain" },
];

test("tollgate_recommend derives a policy from labelled traffic, no env", async () => {
  // No vault env and getVault must never be touched: fully offline.
  const deps = { env: {}, getVault: () => { throw new Error("no vault"); } };
  const res = await handleMessage(rpc("tools/call", {
    name: "tollgate_recommend",
    arguments: { traffic: labelledTraffic, options: { maxAttackLoss: "0" } },
  }), deps);
  assert.equal(res.result.isError, undefined);
  const out = res.result.structuredContent;
  assert.deepEqual(body(res), out); // text block carries the same JSON
  // structuredContent matches the declared outputSchema shape
  const tool = TOOLS.find((t) => t.name === "tollgate_recommend");
  for (const k of tool.outputSchema.required) assert.ok(k in out, k);
  for (const k of tool.outputSchema.properties.policy.required)
    assert.ok(k in out.policy, `policy.${k}`);
  for (const k of tool.outputSchema.properties.report.required)
    assert.ok(k in out.report, `report.${k}`);
  assert.equal(out.report.legitAllowed, 12);
  assert.equal(out.report.legitTotal, 12);
  assert.equal(out.report.legitPassRate, 1);
  assert.equal(out.report.attackAllowed, 0);
  assert.equal(out.report.attackAllowedAmount, 0);
  assert.equal(out.report.maxAttackLoss, 0);
  assert.deepEqual(out.policy.allowlist, ["GAPI", "GDATA"]);
  assert.ok(!out.policy.allowlist.includes("GATTACKER"));
  assert.deepEqual(out.report.attackOnlyMerchants, ["GATTACKER"]);
  assert.equal(out.report.lockdown, false);
  assert.ok(out.report.candidatesEvaluated > 1);
  // the recommended policy feeds tollgate_simulate directly
  // (simulate wants non-decreasing ledgers; recommend sorts internally)
  const chronological = [...labelledTraffic].sort((a, b) => a.ledger - b.ledger);
  const sim = body(await handleMessage(rpc("tools/call", {
    name: "tollgate_simulate",
    arguments: { policy: out.policy, traffic: chronological },
  }), deps));
  assert.equal(sim.allowed, 12);
});

test("tollgate_recommend malformed traffic is a typed error, not a crash", async () => {
  for (const args of [
    {},
    { traffic: "nope" },
    { traffic: [] },
    { traffic: [{ to: "GM", amount: "-1", ledger: 1 }] },
    { traffic: [{ to: "GM", amount: "1", ledger: 1, kind: "evil" }] },
    { traffic: [{ amount: "1", ledger: 1 }] },
    { traffic: labelledTraffic, options: "fast" },
    { traffic: labelledTraffic, options: { approvalFriction: 2 } },
  ]) {
    const res = await callTool("tollgate_recommend", args, { env: {} });
    assert.equal(res.isError, true, JSON.stringify(args));
    // no structuredContent: {error} would violate the outputSchema
    // required fields strict clients validate against
    assert.equal(res.structuredContent, undefined);
    assert.equal(typeof JSON.parse(res.content[0].text).error, "string");
  }
  const bad = await callTool("tollgate_recommend",
    { traffic: [{ to: "GM", amount: "1", ledger: 1, kind: "evil" }] },
    { env: {} });
  assert.match(JSON.parse(bad.content[0].text).error,
    /kind must be "legit" or "attack"/);
});

// --- protocol-consistency audit (2026-12-19): strict MCP clients
// validate structuredContent against outputSchema and match responses
// by id, so these shapes are load-bearing, not cosmetic.

test("initialize negotiates protocolVersion, never echoes unsupported", async () => {
  for (const v of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
    const res = await handleMessage(rpc("initialize", { protocolVersion: v }));
    assert.equal(res.result.protocolVersion, v);
  }
  for (const bad of ["9999-99-99", "2024-10-07", 42, null, {}]) {
    const res = await handleMessage(rpc("initialize", { protocolVersion: bad }));
    assert.equal(res.result.protocolVersion, "2025-06-18", String(bad));
  }
  const noParams = await handleMessage(rpc("initialize"));
  assert.equal(noParams.result.protocolVersion, "2025-06-18");
  assert.equal(noParams.result.capabilities.tools !== undefined, true);
  assert.equal(typeof noParams.result.serverInfo.version, "string");
});

test("id-less messages are notifications: no reply, no execution", async () => {
  let spent = false;
  const deps = { getVault: () => ({
    spend: async () => { spent = true; return { ok: true, hash: "x" }; },
  }) };
  // A notification-shaped tools/call must not move money silently.
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "tools/call",
    params: { name: "tollgate_spend", arguments: { to: "GM", amountXlm: "1" } } },
    deps), null);
  assert.equal(spent, false);
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "ping" }), null);
  assert.equal(await handleMessage(
    { jsonrpc: "2.0", method: "notifications/unknown" }), null);
  // string and numeric ids round-trip; other id shapes are -32600
  assert.equal((await handleMessage(rpc("ping", {}, "abc"))).id, "abc");
  for (const badId of [null, {}, [], true]) {
    const res = await handleMessage({ jsonrpc: "2.0", id: badId, method: "ping" });
    assert.equal(res.error.code, -32600, JSON.stringify(badId));
    assert.equal(res.id, null);
  }
  for (const bad of [42, "x", null, true,
                     { jsonrpc: "1.0", id: 1, method: "ping" },
                     { jsonrpc: "2.0", id: 1, method: 7 }]) {
    const res = await handleMessage(bad);
    assert.equal(res.error.code, -32600, JSON.stringify(bad));
  }
});

test("tools/call structural errors are -32602; domain errors stay isError", async () => {
  for (const params of [
    { name: "tollgate_nope", arguments: {} },   // unknown tool
    { arguments: {} },                          // missing name
    { name: 42, arguments: {} },                // non-string name
    { name: "tollgate_simulate", arguments: "nope" },
    { name: "tollgate_simulate", arguments: [] },
    undefined,
  ]) {
    const res = await handleMessage(rpc("tools/call", params), { env: {} });
    assert.equal(res.error?.code, -32602, JSON.stringify(params));
    assert.equal(res.id, 1);
  }
  // well-formed call, bad domain input: tool-execution error the
  // agent can read and self-correct, not a protocol error
  const domain = await handleMessage(rpc("tools/call", {
    name: "tollgate_simulate", arguments: {} }), { env: {} });
  assert.equal(domain.error, undefined);
  assert.equal(domain.result.isError, true);
  assert.match(domain.result.content[0].text, /policy is required for tollgate_simulate/);
});

test("batch requests answer per-item, notifications omitted", async () => {
  const res = await handleMessage([
    rpc("ping", {}, 1),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    rpc("tools/list", {}, 2),
    rpc("nope/nope", {}, 3),
  ]);
  assert.equal(Array.isArray(res), true);
  assert.deepEqual(res.map((r) => r.id), [1, 2, 3]);
  assert.equal(res[2].error.code, -32601);
  assert.equal(await handleMessage([
    { jsonrpc: "2.0", method: "notifications/initialized" }]), null);
  const empty = await handleMessage([]);
  assert.equal(empty.error.code, -32600);
});

// Minimal outputSchema validator: required keys + declared types,
// recursive through properties/items/additionalProperties.
function assertConforms(schema, value, path = "$") {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = value === null ? "null"
    : Array.isArray(value) ? "array" : typeof value;
  if (schema.type) assert.ok(types.includes(actual),
    `${path}: ${actual} not in ${types}`);
  if (actual === "object") {
    for (const k of schema.required ?? [])
      assert.ok(k in value, `${path}.${k} required`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) assertConforms(schema.properties[k], v, `${path}.${k}`);
      else if (schema.additionalProperties?.type)
        assertConforms(schema.additionalProperties, v, `${path}.${k}`);
    }
  }
  if (actual === "array" && schema.items)
    value.forEach((v, i) => assertConforms(schema.items, v, `${path}[${i}]`));
}

test("structuredContent conforms to outputSchema on success, denial, error", async () => {
  const policy = { perTxCap: "1", windowLimit: "5", windowLedgers: 17280,
                   allowlist: ["GMERCHANT"] };
  const denied = { ok: false, denied: { errorCode: 15,
    code: "APPROVAL_REQUIRED", message: "above", fix: "queue it" } };
  const deps = { getVault: () => ({
    checkSpend: async () => denied,
    spend: async () => ({ ok: true, hash: "abc", ledger: 42 }),
    requestSpend: async () => ({ ok: true, hash: "def", requestId: 7, ledger: 43 }),
    getPending: async () => [{ id: 7, to: "GM", amountStroops: 20_000_000n,
      amountXlm: "2", requestedLedger: 1, expiresLedger: 2 }],
  }) };
  const okCalls = {
    tollgate_simulate: { policy, traffic: [{ to: "GMERCHANT", amount: "1", ledger: 1 }] },
    tollgate_check_spend: { to: "GM", amountXlm: "2" }, // typed denial
    tollgate_spend: { to: "GM", amountXlm: "0.2" },
    tollgate_request_spend: { to: "GM", amountXlm: "2" },
    tollgate_pending: {},
    tollgate_recommend: { traffic: labelledTraffic },
    tollgate_lint: { policy },
    tollgate_diff: { oldPolicy: policy, newPolicy: { ...policy, perTxCap: "2" } },
  };
  for (const tool of TOOLS) {
    const res = await callTool(tool.name, okCalls[tool.name], deps);
    assert.ok(res.structuredContent, `${tool.name} structuredContent`);
    assertConforms(tool.outputSchema, res.structuredContent, tool.name);
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent);
    // generic failure (bad args / missing config): either no
    // structuredContent, or one that still conforms — a strict
    // client must never choke validating an error answer
    const err = await callTool(tool.name, { bogus: true }, { env: {} });
    if (err.structuredContent !== undefined)
      assertConforms(tool.outputSchema, err.structuredContent, `${tool.name} err`);
    // lint/diff answer ok:false as their normal result; every other
    // tool's generic failure is an isError the agent can react to
    if (err.structuredContent !== undefined)
      assert.equal(err.structuredContent.ok, false, tool.name);
    else assert.equal(err.isError, true, `${tool.name} error isError`);
  }
  // lint/diff fail closed with ok:false that still conforms
  const lintBad = await callTool("tollgate_lint", { policy: {} }, { env: {} });
  assert.equal(lintBad.structuredContent.ok, false);
  assertConforms(TOOLS.find((t) => t.name === "tollgate_lint").outputSchema,
    lintBad.structuredContent, "lint-bad");
});

test("stdio transport: garbage line, blank line, notification, then answers", async () => {
  const proc = spawn(process.execPath, ["src/mcp.js"],
    { env: { ...process.env, TOLLGATE_VAULT: "", TOLLGATE_AGENT_SECRET: "",
             TOLLGATE_AGENT_PUBLIC: "" } });
  let out = "";
  proc.stdout.on("data", (d) => { out += d; });
  const lines = [
    "this is not json",
    "",
    JSON.stringify({ jsonrpc: "2.0", method: "tools/call",
      params: { name: "tollgate_spend", arguments: { to: "GM", amountXlm: "1" } } }),
    JSON.stringify(rpc("initialize", { protocolVersion: "9999-99-99" }, 1)),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify(rpc("tools/call", { name: "tollgate_lint", arguments: {
      policy: { perTxCap: "1", windowLimit: "5", windowLedgers: 17280,
                allowlist: ["GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK"] } } }, 2)),
    JSON.stringify(rpc("ping", {}, 3)),
  ];
  proc.stdin.end(lines.join("\n") + "\n");
  await new Promise((resolve, reject) => {
    proc.on("exit", resolve); proc.on("error", reject);
    setTimeout(() => reject(new Error("mcp stdio probe timed out")), 10000);
  });
  const replies = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(replies.length, 4); // parse error + init + lint + ping
  assert.equal(replies[0].error.code, -32700);
  assert.equal(replies[0].id, null);
  assert.equal(replies[1].id, 1);
  assert.equal(replies[1].result.protocolVersion, "2025-06-18");
  assert.equal(replies[2].id, 2);
  assert.equal(replies[2].result.structuredContent.ok, true);
  assert.deepEqual(replies[3], { jsonrpc: "2.0", id: 3, result: {} });
});

test("stdio requests run in order: a slow spend cannot be overtaken", async () => {
  const order = [];
  const deps = { getVault: () => ({
    spend: async () => { await new Promise((r) => setTimeout(r, 30));
      order.push("spend"); return { ok: true, hash: "a" }; },
    checkSpend: async () => { order.push("check"); return { ok: true }; },
  }) };
  const input = new PassThrough();
  let out = "";
  const output = new PassThrough();
  output.on("data", (d) => { out += d; });
  serveStdio(deps, input, output);
  input.end([
    JSON.stringify(rpc("tools/call", { name: "tollgate_spend",
      arguments: { to: "GM", amountXlm: "1" } }, 1)),
    JSON.stringify(rpc("tools/call", { name: "tollgate_check_spend",
      arguments: { to: "GM", amountXlm: "1" } }, 2)),
  ].join("\n") + "\n");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(order, ["spend", "check"]);
  assert.deepEqual(out.trim().split("\n").map((l) => JSON.parse(l).id), [1, 2]);
});

test("vaultFromEnv: mismatched secret+public refuses instead of silently flipping read-only to write", () => {
  const a = StellarSdk.Keypair.random();
  const b = StellarSdk.Keypair.random();
  const vault = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  // Both set, different agents: the secret used to win silently.
  assert.throws(() => vaultFromEnv({
    TOLLGATE_VAULT: vault,
    TOLLGATE_AGENT_SECRET: a.secret(),
    TOLLGATE_AGENT_PUBLIC: b.publicKey(),
  }), /TOLLGATE_AGENT_PUBLIC does not match TOLLGATE_AGENT_SECRET/);
  // Matching pair = write mode; public-only = read-only.
  assert.equal(vaultFromEnv({
    TOLLGATE_VAULT: vault,
    TOLLGATE_AGENT_SECRET: a.secret(),
    TOLLGATE_AGENT_PUBLIC: a.publicKey(),
  }).readOnly, false);
  assert.equal(vaultFromEnv({
    TOLLGATE_VAULT: ` ${vault} `,
    TOLLGATE_AGENT_PUBLIC: a.publicKey(),
  }).readOnly, true);
  // Malformed vault ids fail named at startup, not deep in the SDK
  // on the first tool call (comma lists are notify/ttl syntax).
  for (const bad of [",", `${vault},${vault}`, "not-a-vault"]) {
    assert.throws(() => vaultFromEnv({
      TOLLGATE_VAULT: bad, TOLLGATE_AGENT_PUBLIC: a.publicKey(),
    }), /TOLLGATE_VAULT must be one C… contract id/, bad);
  }
  // Bad keys are named, values never echoed.
  assert.throws(() => vaultFromEnv({
    TOLLGATE_VAULT: vault, TOLLGATE_AGENT_SECRET: "  junk  ",
  }), /TOLLGATE_AGENT_SECRET is not a valid Stellar secret key/);
  assert.throws(() => vaultFromEnv({
    TOLLGATE_VAULT: vault, TOLLGATE_AGENT_PUBLIC: "junk",
  }), /TOLLGATE_AGENT_PUBLIC is not a valid Stellar public key/);
});

// Unknown fields fail closed: a typo'd guard must never silently
// not apply. approvalThreshld/maxTxsPerWindo used to be dropped by
// simulate (two 9-XLM spends allowed under a policy the agent
// believed queued >1 XLM and capped velocity at 1), maxAttackLos
// dropped the recommender's hard loss cap, currentLedgr dropped
// lint's expiry checks, and pending {vault} pretended to query a
// different vault. Every rejection names the field and suggests
// the likely intended spelling.
test("unknown MCP arguments are rejected named, with did-you-mean", async () => {
  const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
  const pol = { perTxCap: "10", windowLimit: "20", windowLedgers: 17280,
    allowlist: [G] };
  const cases = [
    ["tollgate_simulate",
      { policy: { ...pol, approvalThreshld: "1" },
        traffic: [{ to: G, amount: "9", ledger: 1 }] },
      /unknown field "approvalThreshld".*did you mean "approvalThreshold"/s],
    ["tollgate_simulate",
      { policy: pol, traffic: [{ to: G, amout: "9", ledger: 1 }] },
      /unknown field "amout".*did you mean "amount"/s],
    ["tollgate_recommend",
      { traffic: [{ to: G, amount: "1", ledger: 1 }],
        options: { maxAttackLos: "0" } },
      /unknown field "maxAttackLos".*did you mean "maxAttackLoss"/s],
    ["tollgate_lint", { policy: pol, currentLedgr: 5 },
      /unknown argument "currentLedgr".*did you mean "currentLedger"/s],
    ["tollgate_pending", { vault: "CXXX" },
      /unknown argument "vault"/],
    ["tollgate_diff",
      { oldPolicy: pol, newPolicy: { ...pol, windowLimt: "99" } },
      /unknown field "windowLimt".*did you mean "windowLimit"/s],
  ];
  for (const [name, args, re] of cases) {
    const r = await callTool(name, args, { env: {} });
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(JSON.parse(r.content[0].text).error, re, name);
  }
  // The correctly-spelled pipeline still works, incl. a recommend
  // policy (carries startLedger) fed to lint and simulate.
  const rec = await callTool("tollgate_recommend",
    { traffic: [{ to: G, amount: "1", ledger: 1 }] }, { env: {} });
  assert.equal(rec.isError, undefined);
  const policy = JSON.parse(rec.content[0].text).policy;
  for (const [name, args] of [
    ["tollgate_lint", { policy }],
    ["tollgate_simulate",
      { policy, traffic: [{ to: G, amount: "1", ledger: 2 }] }],
    ["tollgate_diff", { oldPolicy: policy, newPolicy: policy }],
  ]) {
    const r = await callTool(name, args, { env: {} });
    assert.equal(r.isError, undefined, `${name}: ${r.content[0].text}`);
  }
});

// Missing spend arguments are named before env/vault config, so an
// agent with no env set learns what to fix in its call first
// instead of chasing server config for a malformed call.
test("missing spend arguments are named before vault config", async () => {
  for (const name of ["tollgate_check_spend", "tollgate_spend",
                      "tollgate_request_spend"]) {
    const r = await callTool(name, { to: "GM" }, { env: {} });
    assert.equal(r.isError, true, name);
    assert.match(JSON.parse(r.content[0].text).error,
      /amountXlm is required/, name);
  }
});

// The advertised schema is the contract agents code against: every
// input object forbids additional properties, and every field the
// implementation consumes is declared (simulate's balance/revoked/
// paused/startLedger were implemented but undiscoverable).
test("input schemas forbid unknown fields and declare consumed ones", () => {
  const walk = (schema, path) => {
    if (!schema || typeof schema !== "object") return;
    if (schema.type === "object" && schema.properties)
      assert.equal(schema.additionalProperties, false,
        `${path} must set additionalProperties:false`);
    for (const [k, v] of Object.entries(schema.properties ?? {}))
      walk(v, `${path}.${k}`);
    if (schema.items) walk(schema.items, `${path}[]`);
  };
  for (const t of TOOLS) walk(t.inputSchema, t.name);
  const sim = TOOLS.find((t) => t.name === "tollgate_simulate");
  for (const f of ["balance", "revoked", "paused", "startLedger"])
    assert.ok(sim.inputSchema.properties.policy.properties[f],
      `simulate policy must declare ${f}`);
});
