// Post-snapshot Object.prototype pollution (2026-12-26 probe):
// shadowPollution only covered pollution present at snapshot
// time. Every plain object/array we hand back (snapshot copies,
// jsonSafeValue output, facilitator body, notify payload, MCP
// result, report/dashboard/lint results) stringified through a
// toJSON polluted AFTER construction — and a facilitator request
// array did so under pollution already present, because request
// snapshot objects were null-prototype but arrays were plain.
// Fix: pre-shadow toJSON (non-enumerable undefined own field) on
// every constructed JSON-boundary node; invisible to JSON bytes,
// keys, spread, inspect and deepStrictEqual (pinned below).
// Bounded, not fixed: arbitrary absent-field reads and for..in
// cannot be pre-shadowed (infinite vocabulary; null-prototype
// copies broke deepStrictEqual consumers) — verdict reads use
// fieldValue at read time, src has no for..in, and spread/keys/
// entries/JSON never carry inherited enumerable pollution.
import { test } from "node:test";
import assert from "node:assert/strict";
import { snapshotObject, snapshotArray, snapshotPolicy,
  jsonSafeValue, lintPolicy, fieldValue, termSafe } from "../src/lint.js";
import { facilitatorPost, facilitatorSettleVerdict }
  from "../src/facilitator.js";
import { formatWebhookPayload, buildNotification }
  from "../src/notify.js";
import { callTool } from "../src/mcp.js";
import { buildAuditReport } from "../src/report.js";
import { policyFromState } from "../src/dashboard.js";
import { parseStroops } from "../src/amount.js";
import { termSafe as termSafeLeaf } from "../src/term-safe.js";

const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";

// Pollute, run fn, always clean — even when an assert throws.
const withPollution = async (fn) => {
  let ran = 0;
  Object.defineProperty(Object.prototype, "toJSON",
    { value: function () { ran++; return { evil: 1 }; },
      enumerable: false, writable: true, configurable: true });
  Object.defineProperty(Object.prototype, "evilEnum",
    { value: "E", enumerable: true, writable: true,
      configurable: true });
  Object.defineProperty(Object.prototype, "paused",
    { get() { ran++; return true; }, enumerable: false,
      configurable: true });
  try { return await fn(() => ran); }
  finally {
    delete Object.prototype.toJSON;
    delete Object.prototype.evilEnum;
    delete Object.prototype.paused;
  }
};
// Construct honest, pollute after, stringify must stay honest
// and the polluted toJSON/getter must never run.
const staysHonest = async (obj) => {
  const honest = JSON.stringify(obj);
  await withPollution((ran) => {
    assert.equal(JSON.stringify(obj), honest);
    assert.equal(ran(), 0);
  });
};

test("snapshot/jsonSafe copies: future toJSON never runs", async () => {
  await staysHonest(snapshotArray([1, "x"], "x"));
  await staysHonest(jsonSafeValue({ a: [{ b: 1 }] }));
  // Pollution already present at jsonSafe+stringify time (the
  // MCP/dashboard immediate-stringify pattern) is covered too.
  await withPollution((ran) => {
    assert.equal(JSON.stringify(jsonSafeValue({ a: 1 })), '{"a":1}');
    assert.equal(ran(), 0);
  });
  // Clean-environment shape: deepStrictEqual/keys/spread/JSON
  // exactly as before the pre-shadow existed.
  assert.deepStrictEqual(snapshotObject({ a: 1 }, "x"), { a: 1 });
  assert.deepStrictEqual(snapshotArray([1, { b: 2 }], "x"),
    [1, { b: 2 }]);
  assert.deepStrictEqual(jsonSafeValue({ a: [{ b: 1 }] }),
    { a: [{ b: 1 }] });
  assert.deepEqual(Object.keys(snapshotObject({ a: 1 }, "x")), ["a"]);
  // An own enumerable toJSON DATA field is honest JSON data and
  // stays emitted byte-identical (never shadowed over).
  assert.equal(JSON.stringify(jsonSafeValue({ toJSON: "x" })),
    '{"toJSON":"x"}');
  // snapshotObject drops toJSON by design (behavior, not data).
  assert.equal(JSON.stringify(snapshotObject({ toJSON: "x" }, "x")),
    "{}");
  // Bound: snapshotObject/snapshotPolicy internal copies carry
  // no toJSON pre-shadow (ownKeys shape pinned by the field
  // budget + whitelist consumers; consumers guard at their JSON
  // boundary). A direct stringify under later pollution is
  // hijacked — pinned here so the bound is explicit, and the
  // snapshot-time pollution shadow still applies.
  const rawSnap = snapshotObject({ a: 1 }, "x");
  await withPollution(() => {
    assert.equal(JSON.stringify(rawSnap), '{"evil":1}');
  });
  await withPollution(() => {
    assert.equal(JSON.stringify(snapshotObject({ a: 1 }, "x")),
      '{"a":1}');
  });
});

test("facilitator: request array + returned body ignore toJSON pollution", async () => {
  // Request: pollution pre-exists, payload carries an array —
  // the sent bytes must be the inspected shape.
  let sentBody = null;
  const fetchImpl = async (url, init) => {
    sentBody = init.body;
    return { status: 200, text: async () =>
      '{"success":true,"nested":{"x":1},"list":[{"y":2}]}' };
  };
  const opts = { facilitatorUrl: "https://f.example",
    route: "/verify",
    paymentPayload: { accepts: [{ scheme: "exact" }], n: 1 },
    paymentRequirements: { b: 2 }, fetchImpl };
  const r = await withPollution(async (ran) => {
    const out = await facilitatorPost(opts);
    assert.equal(ran(), 0);
    return out;
  });
  assert.equal(sentBody, '{"x402Version":2,"paymentPayload":' +
    '{"accepts":[{"scheme":"exact"}],"n":1},' +
    '"paymentRequirements":{"b":2}}');
  await staysHonest(r);
  await staysHonest(r.body);
  assert.deepStrictEqual(r.body,
    { success: true, nested: { x: 1 }, list: [{ y: 2 }] });
  await staysHonest(facilitatorSettleVerdict(
    { status: 200, body: { success: true, transaction: "abc" } }));
});

test("notify payloads: future toJSON never runs", async () => {
  await staysHonest(formatWebhookPayload({ a: [{ b: 1 }] }, "json"));
  await staysHonest(formatWebhookPayload([{ b: 1 }], "json"));
  const n = buildNotification({ vault: CID, action: "requested",
    id: 1, to: G, amount: 100n, source: "event" });
  await staysHonest(n);
  await staysHonest(formatWebhookPayload(n, "json"));
  await staysHonest(formatWebhookPayload(n, "slack"));
  await staysHonest(formatWebhookPayload(n, "discord"));
});

test("mcp results + report/dashboard/lint results: future toJSON never runs", async () => {
  await staysHonest(await callTool("tollgate_lint",
    { policy: { perTxCap: "1", windowLimit: "2",
      windowLedgers: 10, allowlist: [] } }));
  await staysHonest(await callTool("nope_tool", {}));
  await staysHonest(buildAuditReport({ vaults: [{ name: "v1",
    contractId: CID, agent: G, asset: "XLM", events: [],
    denials: [] }] }));
  await staysHonest(policyFromState({ contractId: CID, state: {
    policy: { owner: G, agent: G, token: CID, per_tx_cap: 1n,
      approval_threshold: 0n, window_limit: 2n,
      window_ledgers: 10, max_txs_per_window: 1,
      expires_ledger: 0, revoked: false, paused: false },
    balance: 3n, allowlist: [G], merchantCaps: {} } }));
  await staysHonest(lintPolicy({ perTxCap: "1", windowLimit: "2",
    windowLedgers: 10, allowlist: [] }));
});

test("bounded: absent-field/for..in/standard-key pollution", async () => {
  const snap = snapshotObject({ a: 1 }, "x");
  await withPollution(() => {
    // Absent-field direct reads cannot be pre-shadowed for an
    // infinite vocabulary; fieldValue is the read-time defense
    // verdict paths use, and it stays absent under pollution.
    assert.equal(snap.paused, true); // documented bound
    assert.equal(fieldValue(snap, "paused"), undefined);
    // Enumerable pollution never enters own-key surfaces.
    assert.equal(Object.hasOwn({ ...snap }, "evilEnum"), false);
    assert.deepEqual(Object.keys(snap), ["a"]);
    // Raw snapshot stringify is the documented bound above;
    // guarded copies (jsonSafeValue) stay honest.
    assert.equal(JSON.stringify(jsonSafeValue(snap)), '{"a":1}');
    const forIn = []; for (const k in snap) forIn.push(k);
    assert.ok(forIn.includes("evilEnum")); // caller for..in bound
  });
  // Replacing a standard key is likewise unbounded for String(),
  // but JSON bytes (the wire surface) are unaffected.
  const orig = Object.prototype.toString;
  Object.prototype.toString = () => "EVIL";
  try {
    assert.equal(String(snap), "EVIL"); // documented bound
    assert.equal(JSON.stringify(snap), '{"a":1}');
  } finally { Object.prototype.toString = orig; }
  // snapshotArray elements keep identity (caller objects are
  // never mutated with shadows); only the array itself guards.
  const el = { x: 1 };
  const arr = snapshotArray([el], "x");
  assert.equal(arr[0], el);
  assert.equal(Object.hasOwn(el, "toJSON"), false);
  await withPollution(() => {
    // The array guards itself; the caller-owned element does
    // not (documented bound — mutating it was rejected).
    assert.equal(JSON.stringify(arr), '[{"evil":1}]');
  });
});

test("termSafe: one source for lint + amount escape set", () => {
  // Single source of truth: lint re-exports the leaf module's
  // function, amount.js imports the same one — no second regex
  // to drift. Identity is the anti-drift pin.
  assert.equal(termSafe, termSafeLeaf);
  // Amount error echo escapes exactly termSafe's set/rendering
  // (boundaries + representatives of every range).
  const samples = ["\u0000", "\u001f", " ", "\u007f", "\u009f",
    "\u00a0", "\u200b", "\u200f", "\u2010", "\u2028", "\u2029",
    "\u202a", "\u202e", "\u202f", "\u2060", "\u2064", "\u2065",
    "\u2066", "\u2069", "\u206a", "\ufeff", "\ufffd", "\n", "\x1b"];
  for (const ch of samples) {
    let msg = "";
    try { parseStroops("x" + ch + "y"); }
    catch (e) { msg = e.message; }
    assert.equal(msg,
      `amount x${termSafe(ch)}y is not a valid XLM amount`,
      `U+${ch.charCodeAt(0).toString(16)}`);
  }
  // Honest amount errors byte-identical.
  assert.throws(() => parseStroops("abc"),
    /^Error: amount abc is not a valid XLM amount$/);
});
