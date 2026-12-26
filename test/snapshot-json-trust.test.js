// Snapshot / JSON-stringify trust (2026-12-26 probe): three
// residual surfaces shared one shape — a value read or serialized
// twice, or serialized bare, at a direct-feed boundary.
//  1. indexFleet's registry snapshot read raw[f] twice (presence
//     check, then store): a flip getter showed one value and
//     stored another (name silently defaulted, merchant stored
//     undefined). summarizeFleet re-read asset/events/denials/
//     coverage.complete the same way: coverage complete:false
//     flipping to "yes" read complete, an asset flipping to a
//     seed minted its bucket, events flipping in spends that
//     were never checked. A setter on a derived field threw its
//     seed raw mid-aggregation.
//  2. dashboard's json() and MCP's jsonSafe/text/errorText ran
//     bare JSON.stringify over direct-feed data (routeRequest
//     fleet/preview, injected-vault results): evil toJSON/getters
//     ran and echoed seed/credentialed-URL whole, circular/deep
//     values threw unnamed TypeError/RangeError, an unknown MCP
//     tool name echoed a seed. The HTML page and every label
//     slot were already hardened; the JSON twin was not.
//  3. facilitatorPost's body seed-scan checked string values
//     only, exempted any key named "transaction" at any depth,
//     and missed credentialed URLs and boundary-embedded seeds —
//     all transmitted. Its apiKey scrub split the stringified
//     body: a quote/backslash/lone-surrogate key survived
//     JSON-escaped, a primitive string body was never scrubbed,
//     and apiKey "true"/"1" corrupted JSON syntax into an
//     unnamed SyntaxError.
// Fixes: single-read snapshots, a descriptor-walking jsonSafeValue
// (no toJSON/getter runs, seed/URL redaction, circular/deep/
// accessor markers, BigInt -> string), a key+value body scan
// with the transaction exemption pinned to the one honest path
// (paymentPayload.payload.transaction), and structural apiKey
// redaction over the parsed body. Honest shapes byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { indexFleet, summarizeFleet } from "../src/indexer.js";
import { routeRequest } from "../src/dashboard.js";
import { callTool } from "../src/mcp.js";
import { facilitatorPost } from "../src/facilitator.js";

const SEED = "S" + "A".repeat(55);
const CRED = "https://user:p4ssw0rd@example.com/x";
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const clean = (s) => !String(s).includes(SEED)
  && !String(s).includes("p4ssw0rd");
const flip = (obj, field, vals) => {
  let i = 0, calls = 0;
  Object.defineProperty(obj, field, { enumerable: true,
    get() { calls++; return vals[Math.min(i++, vals.length - 1)]; } });
  return () => calls;
};

async function indexed(entry) {
  let seen;
  const r = await indexFleet([entry], {
    fetchState: async (e) => { seen = { ...e }; return null; },
    fetchEvents: async () => [],
    fetchDenialsImpl: async () => ({ denials: [],
      coverage: { complete: true } }),
  });
  return { vault: r.vaults[0], seen };
}

test("indexFleet snapshot reads each registry field once", async () => {
  // Honest entry: every field preserved byte-identical.
  const honest = await indexed({ name: "alpha", contractId: CID,
    agent: G, asset: "USDC", merchant: G, owner: G,
    network: "testnet" });
  assert.equal(honest.vault.name, "alpha");
  assert.equal(honest.vault.asset, "USDC");
  assert.equal(honest.seen.merchant, G);
  assert.equal(honest.seen.network, "testnet");
  // Flip getters: the first (only) read is what is stored and
  // validated — never a second, different value.
  const e1 = { contractId: CID, agent: G };
  const c1 = flip(e1, "name", ["realname", undefined]);
  assert.equal((await indexed(e1)).vault.name, "realname");
  assert.equal(c1(), 1);
  const e2 = { contractId: CID, agent: G };
  const c2 = flip(e2, "merchant", [G, undefined]);
  assert.equal((await indexed(e2)).seen.merchant, G);
  assert.equal(c2(), 1);
  const e3 = { agent: G };
  flip(e3, "contractId", [SEED, CID]);
  await assert.rejects(indexed(e3),
    (e) => clean(e.message) && /contractId/.test(e.message));
});

test("summarizeFleet snapshot reads each field once; setter refuses", () => {
  const vault = (over = {}) => ({ name: "v1", contractId: CID,
    asset: "XLM", events: [], denials: [],
    denialsCoverage: { complete: true }, state: null, ...over });
  // Honest totals unchanged.
  const h = summarizeFleet([vault({
    events: [{ kind: "spend", amount: 5n }] })]);
  assert.equal(h.spends, 1);
  assert.equal(h.spentByAsset.XLM, 5n);
  assert.equal(h.denialsIncomplete, 0);
  // coverage.complete false -> "yes" must stay incomplete.
  const cov = {};
  flip(cov, "complete", [false, "yes"]);
  assert.equal(summarizeFleet([vault({ denialsCoverage: cov })])
    .denialsIncomplete, 1);
  // asset XLM -> seed keeps the XLM bucket.
  const v1 = vault({ events: [{ kind: "spend", amount: 5n }] });
  flip(v1, "asset", ["XLM", SEED]);
  assert.deepEqual(Object.keys(summarizeFleet([v1]).spentByAsset),
    ["XLM"]);
  // events/denials flipping in after the array check count nothing.
  const v2 = vault();
  flip(v2, "events", [[], [{ kind: "spend", amount: 999n }]]);
  assert.equal(summarizeFleet([v2]).spends, 0);
  const v3 = vault();
  flip(v3, "denials", [[], [{ via: "spend" }]]);
  assert.equal(summarizeFleet([v3]).denials, 0);
  // A setter on a derived field refuses named, seed never thrown.
  const v4 = vault();
  Object.defineProperty(v4, "spentTotal",
    { set() { throw new Error(SEED); } });
  assert.throws(() => summarizeFleet([v4]),
    (e) => clean(e.message) && /summarizeFleet/.test(e.message));
});

test("dashboard JSON twin redacts and never runs evil values", () => {
  const totals = { agents: 1, spends: 0, denials: 0, revoked: 0,
    spentByAsset: { XLM: 0n } };
  // Honest fleet JSON byte-identical shape: BigInt -> string,
  // public C… id intact, long honest text untruncated.
  const honest = routeRequest("/api/fleet", { vaults: [{
    name: "v1", contractId: CID, asset: "XLM", note: "x".repeat(300),
  }], totals });
  assert.equal(honest.status, 200);
  const parsed = JSON.parse(honest.body);
  assert.equal(parsed.vaults[0].contractId, CID);
  assert.equal(parsed.vaults[0].note.length, 300);
  assert.equal(parsed.totals.spentByAsset.XLM, "0");
  const typo = routeRequest("/api/preview?vault=x&perTxcap=1",
    { vaults: [], totals });
  assert.match(JSON.parse(typo.body).error, /never ignored/);
  // Evil direct-feed data: no toJSON/getter runs, seed/cred never
  // echo, circular/deep label themselves instead of throwing.
  let toJsonCalls = 0, getterCalls = 0;
  const evil = { vaults: [{
    name: { toJSON() { toJsonCalls++; return SEED; } },
    contractId: CID, asset: CRED,
    get note() { getterCalls++; return SEED; },
  }], totals };
  const r = routeRequest("/api/fleet", evil);
  assert.equal(r.status, 200);
  assert.ok(clean(r.body), r.body);
  assert.equal(toJsonCalls, 0);
  assert.equal(getterCalls, 0);
  const circ = { vaults: [], totals };
  circ.self = circ;
  const rc = routeRequest("/api/fleet", circ);
  assert.equal(rc.status, 200);
  assert.match(rc.body, /circular/);
  let deep = {}, cur = deep;
  for (let i = 0; i < 6000; i++) { cur.n = {}; cur = cur.n; }
  const rd = routeRequest("/api/fleet",
    { vaults: [], totals, deep });
  assert.equal(rd.status, 200);
  assert.match(rd.body, /too deep/);
  const huge = routeRequest("/api/fleet", { vaults: [{
    name: "y".repeat(100000), contractId: CID }], totals });
  assert.ok(huge.body.length < 10000);
});

test("MCP JSON twin redacts injected-vault results and tool names", async () => {
  const args = { to: G, amountXlm: "0.1" };
  const via = (ret) => callTool("tollgate_check_spend", args,
    { getVault: () => ({ readOnly: false,
        checkSpend: async () => ret }) });
  // Honest result: structured + text identical, BigInt -> string.
  const honest = await via({ ok: true, amt: 5n, note: "fine" });
  assert.deepEqual(honest.structuredContent,
    { ok: true, amt: "5", note: "fine" });
  assert.equal(JSON.parse(honest.content[0].text).amt, "5");
  let toJsonCalls = 0;
  for (const ret of [{ ok: true, note: SEED },
      { ok: true, note: CRED },
      { ok: true, note: { toJSON() { toJsonCalls++; return SEED; } } },
      { ok: true, get note() { return SEED; } }]) {
    const r = await via(ret);
    assert.ok(clean(JSON.stringify(r)), JSON.stringify(r));
  }
  assert.equal(toJsonCalls, 0);
  const circ = { ok: true };
  circ.self = circ;
  const rc = await via(circ);
  assert.equal(rc.isError, undefined);
  assert.match(rc.content[0].text, /circular/);
  let deep = { ok: true }, cur = deep;
  for (let i = 0; i < 6000; i++) { cur.n = {}; cur = cur.n; }
  const rd = await via(deep);
  assert.equal(rd.isError, undefined);
  assert.match(rd.content[0].text, /too deep/);
  const pending = await callTool("tollgate_pending", {},
    { getVault: () => ({ getPending: async () => [{ note: SEED }] }) });
  assert.ok(clean(JSON.stringify(pending)));
  assert.ok(clean(JSON.stringify(await callTool(SEED, {}))));
});

test("facilitator body scan covers keys, cred URLs, embedded seeds", async () => {
  let calls = 0, sent = null;
  const fetchImpl = async (url, o) => { calls++; sent = o.body;
    return { status: 200, text: async () => '{"isValid":true}' }; };
  const post = (paymentPayload, paymentRequirements = { scheme: "exact" }) =>
    facilitatorPost({ facilitatorUrl: "https://facilitator.example",
      route: "/verify", paymentPayload, paymentRequirements,
      fetchImpl });
  // Honest payload byte-identical; the one honest transaction
  // path may carry a seed-shaped XDR substring.
  const honest = { x402Version: 2, resource: {
      url: "https://example.com/x" },
    payload: { transaction: "AAAA" + SEED + "AAAA" } };
  await post(honest);
  assert.equal(JSON.parse(sent).paymentPayload.payload.transaction,
    honest.payload.transaction);
  assert.equal(calls, 1);
  for (const [label, payload, req] of [
      ["seed key", { [SEED]: 1 }],
      ["nested transaction", { x: { transaction: SEED } }],
      ["array payload transaction", { payload: [{ transaction: SEED }] }],
      ["dot-key spoof", { "payload.transaction": SEED }],
      ["requirements transaction", { x: 1 }, { transaction: SEED }],
      ["cred URL", { note: CRED }],
      ["embedded seed", { note: "A" + SEED + "A" }],
      ["toJSON seed key", { toJSON: () => ({ [SEED]: 1 }) }],
      ["toJSON cred URL", { toJSON: () => ({ note: CRED }) }],
    ]) {
    await assert.rejects(post(payload, req),
      (e) => clean(e.message) && /facilitatorPost/.test(e.message),
      label);
  }
  assert.equal(calls, 1, "no network for scanned-out bodies");
});

test("facilitator apiKey scrub is structural, never corrupts JSON", async () => {
  const post = (apiKey, body) => facilitatorPost({
    facilitatorUrl: "https://facilitator.example",
    route: "/supported", apiKey,
    fetchImpl: async () => ({ status: 200,
      text: async () => body }) });
  // Plain key: nested/array/key echoes all redacted (as before).
  const plain = await post("sk-live-123", JSON.stringify({
    e: "echo sk-live-123", nested: [{ k: "sk-live-123" }],
    "sk-live-123": 1, isValid: true }));
  assert.ok(!JSON.stringify(plain.body).includes("sk-live-123"));
  assert.equal(plain.body.isValid, true);
  // JSON-escaped keys (quote/backslash, lone surrogate) redact too.
  for (const key of ['a"b\\c', "k\ud800x"]) {
    const r = await post(key,
      JSON.stringify({ e: "echo " + key }));
    assert.ok(!r.body.e.includes(key), JSON.stringify(r.body));
  }
  // Primitive string body is scrubbed, not returned verbatim.
  const prim = await post("sk-live-123",
    JSON.stringify("echo sk-live-123"));
  assert.ok(!String(prim.body).includes("sk-live-123"));
  // Syntax-shaped keys never corrupt booleans/numbers or throw.
  const t = await post("true", '{"isValid":true,"n":111}');
  assert.equal(t.body.isValid, true);
  const one = await post("1", '{"isValid":true,"n":111}');
  assert.equal(one.body.isValid, true);
  assert.equal(one.body.n, 111);
  const deep = await post("sk-live-123",
    '{"a":'.repeat(6000) + "1" + "}".repeat(6000));
  assert.match(JSON.stringify(deep.body), /too deep/);
});
