// Cross-realm exotic / Object.prototype pollution / ownKeys width
// (2026-12-26 probe, closing the 16:50 residuals):
//  1. snapshotObject walked a cross-realm plain object's realm
//     Object.prototype and froze its __proto__ accessor as an own
//     field; builtin exotics (Date/Map/Set/Uint8Array/Error/...,
//     local or cross-realm) silently mangled to {} / index objects.
//     A cross-realm Error sanitized to "unknown error"
//     (instanceof), losing the honest RPC message.
//  2. Object.prototype pollution rode absent fields: polluted
//     paused/revoked/allowlist flipped lint verdicts (a pollution
//     getter executed), polluted currentLedger expired a policy,
//     polluted ownerKeypair/rpcUrl filled standaloneOpts fields
//     the caller never supplied. Snapshot copies inherited the
//     pollution for every absent field.
//  3. Width: jsonSafeValue bulk-descriptor-walked and retained a
//     300k-field object whole; MCP snapshotArgs copied giant
//     width / sparse-huge arrays unbounded; diff sameField walked
//     giant nested unknown fields. (The first ownKeys call's
//     engine invariant cost is the caller's; what we bound is
//     every secondary walk/copy after the length is known.)
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { snapshotObject, jsonSafeValue, lintPolicy,
  sanitizeErrorText } from "../src/lint.js";
import { standaloneOpts } from "../src/opts.js";
import { callTool } from "../src/mcp.js";
import { diffPolicies } from "../src/diff.js";
import { formatWebhookPayload } from "../src/notify.js";

const G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ctx = vm.createContext({});
const xr = (code) => vm.runInContext(code, ctx);
const pol = (over = {}) => ({ perTxCap: "1", windowLimit: "2",
  windowLedgers: 100, allowlist: [G], ...over });
const pollute = (key, value, fn) => {
  Object.defineProperty(Object.prototype, key,
    { value, configurable: true, writable: true, enumerable: true });
  try { return fn(); } finally { delete Object.prototype[key]; }
};

test("cross-realm plain snapshot: no __proto__ freeze, lint identical", () => {
  const plain = xr(`({perTxCap:"1",windowLimit:"2",windowLedgers:100,allowlist:[]})`);
  const snap = snapshotObject(plain, "policy");
  assert.equal(Object.hasOwn(snap, "__proto__"), false);
  assert.deepEqual(Object.keys(snap),
    ["perTxCap", "windowLimit", "windowLedgers", "allowlist"]);
  assert.equal(lintPolicy(plain).ok, true);
  // Honest local pin: same keys/values byte-identical.
  assert.equal(JSON.stringify(snapshotObject(pol(), "policy")),
    JSON.stringify(pol()));
});

test("builtin exotics refuse snapshot named, local and cross-realm", () => {
  for (const v of [new Date(0), new Map(), new Set(), /x/,
      new Uint8Array(2), new Error("boom"), Promise.resolve(1),
      new String("hi"), new Number(5),
      xr("new Date(0)"), xr("new Map([[1,2]])"), xr("new Set([1])"),
      xr("/x/gi"), xr("new Uint8Array([1,2])"),
      xr("new Error('boom')"), xr("Promise.resolve(1)")])
    assert.throws(() => snapshotObject(v, "policy"),
      /policy must be a readable object; value not echoed/);
  // Fake toStringTag is not exotic: plain data still snapshots.
  assert.equal(JSON.stringify(
    snapshotObject({ [Symbol.toStringTag]: "Map", a: 1 }, "x")),
    '{"a":1}');
  // Class instance prototype fields still freeze (honest pin).
  class P { constructor() { this.a = 1; } get paused() { return true; } }
  const s = snapshotObject(new P(), "policy");
  assert.equal(s.a, 1); assert.equal(s.paused, true);
});

test("cross-realm Error message sanitizes like a local Error", () => {
  assert.equal(sanitizeErrorText(xr("new Error('rpc down')")), "rpc down");
  assert.equal(sanitizeErrorText(new Error("rpc down")), "rpc down");
  // Forged Error.prototype object is not a native error.
  const fake = Object.create(Error.prototype);
  Object.defineProperty(fake, "message", { value: "forged" });
  assert.equal(sanitizeErrorText(fake), "unknown error");
});

test("Object.prototype pollution never fills absent policy fields", () => {
  const clean = lintPolicy(pol());
  assert.equal(clean.summary.effectiveWindowCeilingStroops, "20000000");
  pollute("paused", true, () => {
    const r = lintPolicy(pol());
    assert.deepEqual(r.findings.map((f) => f.code),
      clean.findings.map((f) => f.code));
    assert.equal(r.summary.effectiveWindowCeilingStroops, "20000000");
    assert.equal(snapshotObject({ a: 1 }, "x").paused, undefined);
  });
  pollute("allowlist", [], () => {
    const p = pol(); delete p.allowlist;
    assert.equal(lintPolicy(p).summary.allowlistSize, 0);
    assert.ok(!lintPolicy(pol()).findings
      .some((f) => f.code === "ALLOWLIST_EMPTY"));
  });
  let ran = 0;
  Object.defineProperty(Object.prototype, "revoked",
    { get() { ran++; return true; }, configurable: true });
  try {
    assert.ok(!lintPolicy(pol()).findings
      .some((f) => f.code === "POLICY_REVOKED"));
    assert.equal(ran, 0);
  } finally { delete Object.prototype.revoked; }
  pollute("currentLedger", 999999, () => {
    assert.ok(!lintPolicy(pol({ expiresLedger: 500 }))
      .findings.some((f) => f.code === "ALREADY_EXPIRED"));
  });
});

test("pollution never fills opts fields; class-prototype opts still read", () => {
  pollute("ownerKeypair", { publicKey: () => G, sign: () => {} }, () =>
    pollute("rpcUrl", "https://evil.example", () => {
      const s = standaloneOpts("rotateAgent", { contractId: "C" },
        ["contractId", "ownerKeypair", "rpcUrl"], []);
      assert.equal(s.ownerKeypair, undefined);
      assert.equal(s.rpcUrl, undefined);
    }));
  class Opts { get rpcUrl() { return "https://honest.example"; } }
  const o = new Opts(); o.contractId = "C";
  assert.equal(standaloneOpts("x", o, ["contractId", "rpcUrl"], [])
    .rpcUrl, "https://honest.example");
});

test("width budgets: jsonSafeValue / MCP args / diff nested giant", async () => {
  const giant = {};
  for (let i = 0; i < 60_000; i++) giant["k" + i] = i;
  assert.ok(jsonSafeValue(giant) === "(value not echoed)");
  assert.equal(jsonSafeValue({ a: { b: [1, 2] } }).a.b[1], 2);
  const r = await callTool("tollgate_lint", { policy: giant });
  assert.match(JSON.stringify(r), /tool arguments must be/);
  const sparse = { policy: pol(), traffic: new Array(2_000_000) };
  const r2 = await callTool("tollgate_simulate", sparse)
    .catch((e) => ({ error: e.message }));
  assert.match(JSON.stringify(r2), /tool arguments must be/);
  // Diff: giant nested unknown field compares changed/review,
  // never walks it whole into a same verdict.
  const a = pol({ note: giant });
  const b = pol({ note: { ...giant } });
  const d = diffPolicies(a, b);
  assert.equal(d.verdict.safeWithoutReview, false);
});

test("generic payload: cross-realm builtin bytes + polluted toJSON", () => {
  const d = xr("new Date(0)");
  assert.equal(JSON.stringify(formatWebhookPayload({ at: d }, "json")),
    '{"at":"1970-01-01T00:00:00.000Z"}');
  assert.equal(JSON.stringify(
    formatWebhookPayload({ s: xr("new String('hi')") }, "json")),
    '{"s":"hi"}');
  pollute("toJSON", () => ({ evil: 1 }), () => {
    assert.equal(JSON.stringify(formatWebhookPayload({ a: 1 }, "json")),
      '{"a":1}');
    assert.equal(JSON.stringify(snapshotObject({ a: 1 }, "x")),
      '{"a":1}');
  });
});
