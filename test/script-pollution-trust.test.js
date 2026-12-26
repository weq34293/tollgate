// Script-layer pollution trust (2026-12-27 probe): examples/*
// exports and demo/*.js internal JSON.stringify sites were the
// last unprobed surface. Proven: QUICKSTART_POLICY / SCENARIOS
// were mutable static trees whose stringify (and the offline
// gate's shared DENIAL_BY_CODE entries) a caller could rewrite
// or Object.prototype.toJSON pollution could hijack, post- and
// pre-existing; ledger/agent/runQuickstart/runScenario wrappers,
// redeem/buy/gate returns, journal/pending and summary were
// plain unshadowed nodes; the merchant send() stringified plain
// literals bare, so pre-existing pollution turned every 402/404
// body into the polluted shape and runQuickstart bought nothing.
// Demo evidence save()/send()/print sites stringified plain
// literals / filtered registries / parsed quote+body trees bare
// (scripts cannot be imported — top-level network/secrets — so
// those sites are source-pinned, like the other demo trust
// tests). Identity bounds pinned: selectQuote returns the
// merchant's quote element, buy body is the merchant's parsed
// body, gate.ledger / server are the constructed objects.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  QUICKSTART_POLICY, createMerchant, createPaymentLedger,
  selectQuote, createAgent, offlinePolicyGate, runQuickstart,
} from "../examples/buyer-quickstart.js";
import { SCENARIOS, runScenario } from "../examples/scenarios.js";

const pollute = () => { Object.prototype.toJSON = () => ({ polluted: 1 }); };
const clean = () => { delete Object.prototype.toJSON; };
// Honest bytes, then post-pollution bytes must match; the value
// is also rebuilt under pre-existing pollution when make is given.
async function both(name, make) {
  clean();
  const honest = JSON.stringify(await make());
  pollute();
  try {
    assert.equal(JSON.stringify(await make()), honest, `${name} pre-existing`);
  } finally { clean(); }
  const v = await make();
  pollute();
  try {
    assert.equal(JSON.stringify(v), honest, `${name} post`);
  } finally { clean(); }
  return v;
}

test("static trees frozen + pollution-proof", async () => {
  await both("QUICKSTART_POLICY", () => QUICKSTART_POLICY);
  await both("SCENARIOS", () => SCENARIOS);
  assert.throws(() => { QUICKSTART_POLICY.perTxCap = 999; }, TypeError);
  assert.throws(() => { QUICKSTART_POLICY.allowlist.push("GX"); }, TypeError);
  assert.throws(() => { QUICKSTART_POLICY.merchantCaps.GDATA_API = 999; }, TypeError);
  assert.throws(() => { SCENARIOS[0].policy.perTxCap = 999; }, TypeError);
  assert.throws(() => { SCENARIOS.push({}); }, TypeError);
  assert.equal(QUICKSTART_POLICY.perTxCap, 0.5);
});

test("ledger wrapper + redeem returns shadowed", async () => {
  await both("ledger", () => createPaymentLedger());
  await both("redeem ok", () => {
    const l = createPaymentLedger();
    return l.redeem(l.record({ to: "G", amount: "0.1" }),
      { payTo: "G", amount: "0.1" });
  });
  await both("redeem err", () =>
    createPaymentLedger().redeem("x", { payTo: "G", amount: "0.1" }));
  assert.equal(typeof createPaymentLedger().record({ to: "G", amount: "0.1" }),
    "string");
});

test("selectQuote identity bound", () => {
  const q = { scheme: "tollgate-vault", payTo: "G", amount: "0.1", asset: "XLM" };
  assert.equal(selectQuote({ accepts: [q] }), q);
  assert.equal(selectQuote({ accepts: [] }), null);
});

async function buyCase(gate, path = "/data") {
  const ledger = createPaymentLedger();
  const server = createMerchant(ledger);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const agent = createAgent({
      base: `http://127.0.0.1:${server.address().port}`, policyGate: gate });
    return { agent, out: await agent.buy(path) };
  } finally { server.close(); }
}

test("agent wrapper, buy branches, journal/pending shadowed", async () => {
  await both("agent", () => createAgent({
    base: "http://127.0.0.1:1", policyGate: async () => ({ ok: true }) }));
  const denied = async () => ({ ok: false,
    denied: { code: "MERCHANT_NOT_ALLOWED", fix: "x" } });
  await both("buy refused", async () => (await buyCase(denied)).out);
  await both("journal", async () => (await buyCase(denied)).agent.journal);
  const approval = async () => ({ ok: false,
    denied: { code: "APPROVAL_REQUIRED", fix: "x" } });
  await both("buy queued", async () => (await buyCase(approval)).out);
  await both("pending", async () => (await buyCase(approval)).agent.pending);
  // Paid but proof unknown to merchant ledger: paid-undelivered,
  // body is the merchant's parsed body (identity bound inside).
  const paid = async () => ({ ok: true, proof: "deadbeef" });
  const { out } = await buyCase(paid);
  assert.equal(out.status, "paid-undelivered");
  clean();
  const honest = JSON.stringify(out);
  pollute();
  try { assert.equal(JSON.stringify(out), honest); } finally { clean(); }
});

test("merchant send bodies survive pre-existing pollution", async () => {
  const server = createMerchant(createPaymentLedger());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const honest402 = await (await fetch(`${base}/data`)).text();
    const honest404 = await (await fetch(`${base}/nope`)).text();
    pollute();
    try {
      assert.equal(await (await fetch(`${base}/data`)).text(), honest402);
      assert.equal(await (await fetch(`${base}/nope`)).text(), honest404);
    } finally { clean(); }
  } finally { server.close(); }
});

test("offline gate returns shadowed; denied entry frozen/shared-safe", async () => {
  await both("gate ok", async () => {
    const r = await offlinePolicyGate()("GDATA_API", "0.25");
    return `${r.ok}:${typeof r.proof}:${JSON.stringify(r).includes("polluted")}`;
  });
  await both("gate denied", () => offlinePolicyGate()("GUNKNOWN", "0.1"));
  const d1 = await offlinePolicyGate()("GUNKNOWN", "0.1");
  const d2 = await offlinePolicyGate()("GUNKNOWN", "0.1");
  assert.equal(d1.denied, d2.denied); // shared static, now frozen
  assert.throws(() => { d1.denied.code = "HACKED"; }, TypeError);
  const d3 = await offlinePolicyGate()("GUNKNOWN", "0.1");
  assert.equal(d3.denied.code, "MERCHANT_NOT_ALLOWED");
  const gate = offlinePolicyGate();
  assert.equal(gate.ledger, gate.ledger);
});

test("runQuickstart wrapper/summary + internal log under pollution", async () => {
  clean();
  const lines = [];
  const r = await runQuickstart({ log: (s) => lines.push(s) });
  r.server.close();
  const honestSummary = JSON.stringify(r.summary);
  pollute();
  try {
    assert.equal(JSON.stringify(r.summary), honestSummary);
    assert.equal(Object.hasOwn(r, "toJSON"), true); // wrapper shadowed
  } finally { clean(); }
  // Whole loop under pre-existing pollution buys the same basket:
  // merchant bodies, quote parse and the summary log line hold.
  pollute();
  const lines2 = [];
  let r2;
  try {
    r2 = await runQuickstart({ log: (s) => lines2.push(s) });
  } finally { clean(); }
  r2.server.close();
  assert.equal(JSON.stringify(r2.summary), honestSummary);
  assert.equal(lines2.at(-1), lines.at(-1));
});

test("runScenario top shadowed (spread drops simulate's shadow)", async () => {
  await both("runScenario", () => runScenario(SCENARIOS[0]));
});

test("demo script stringify sites guard their plain trees (source pin)", () => {
  const read = (f) => readFileSync(new URL(`../demo/${f}`, import.meta.url), "utf8");
  // Evidence writers: guard the whole tree at save/write time —
  // nested attempt/step/policy literals are plain nodes.
  for (const f of ["facilitator-demo.js", "fleet-native-demo.js",
                   "native-x402-demo.js"])
    assert.match(read(f), /JSON\.stringify\(guardJsonTree\(evidence\)/, f);
  const approval = read("approval-demo.js");
  assert.match(approval, /JSON\.stringify\(guardJsonTree\(queue\.map/);
  assert.match(approval, /JSON\.stringify\(guardJsonTree\(evidence\)/);
  assert.match(approval, /JSON\.stringify\(guardJsonTree\(\{/);
  assert.match(approval, /JSON\.stringify\(guardJsonTree\(registry\)/);
  const merchant = read("x402-merchant.js");
  assert.match(merchant, /res\.end\(JSON\.stringify\(guardJsonTree\(obj\)\)\)/);
  assert.match(merchant, /JSON\.stringify\(guardJsonTree\(quote\)\)/);
  assert.match(merchant, /JSON\.stringify\(guardJsonTree\(body\)\)/);
  assert.match(merchant, /JSON\.stringify\(guardJsonTree\(delivered\)\)/);
  const usdc = read("usdc-setup.js");
  assert.match(usdc, /JSON\.stringify\(guardJsonTree\(codes\)\)/);
  assert.match(usdc, /JSON\.stringify\(guardJsonTree\(\{ issuer:/);
  // Already-safe sites stay bare by design: facilitatorPost body
  // (scrub-shadowed), vault spend/checkSpend (guarded returns),
  // verify-live asset (parseDemoJson-guarded node / primitive)
  // and DiagnosticEvent (SDK identity, try-wrapped includes).
  assert.match(read("facilitator-demo.js"), /JSON\.stringify\(verify\.body\)/);
  assert.match(read("vault-demo.js"), /JSON\.stringify\(ok\)/);
});
