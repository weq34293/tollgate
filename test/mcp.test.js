import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, callTool, TOOLS } from "../src/mcp.js";

const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const body = (res) => JSON.parse(res.result.content[0].text);

test("initialize + tools/list expose the five tollgate tools", async () => {
  const init = await handleMessage(rpc("initialize", { protocolVersion: "2024-11-05" }));
  assert.equal(init.result.serverInfo.name, "tollgate");
  assert.equal(init.result.protocolVersion, "2024-11-05");
  const list = await handleMessage(rpc("tools/list"));
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["tollgate_simulate", "tollgate_check_spend", "tollgate_spend",
     "tollgate_request_spend", "tollgate_pending"]);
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
