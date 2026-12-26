// jsonSafeValue exotic shapes + formatWebhookPayload json
// identity (2026-12-26 probe, residual items 1-2 of the 10:50
// round):
//  1. jsonSafeValue walked own enumerable data descriptors of ANY
//     object: Date/Map/Set/Number/Boolean/RegExp/Error/Promise/
//     ArrayBuffer rendered a misleading {} masking real content,
//     a class instance echoed its marker fields, and a String
//     object / Buffer / Uint8Array echoed a seed fragmented
//     char-by-char / byte-by-byte — reconstructable whole, past
//     the string redaction. No user code ran (prototype getters
//     and toJSON untouched, seed strings redacted), and a revoked
//     Proxy threw unnamed. Fix: only plain objects (Object or
//     null prototype) and arrays walk; every other object labels
//     "(value not echoed)".
//  2. formatWebhookPayload json returned the caller's object by
//     identity after asserting a snapshot: a flip getter or
//     own/prototype toJSON put a seed into the caller's later
//     JSON.stringify, an unknown extra field (seed, nested seed)
//     rode the payload — and deliverWebhook posted it — and a
//     vault flipping undefined->valid evaded the assert entirely.
//     Fix: json returns the validated snapshot (unknown fields
//     refuse named in assertHandBuiltNotification, a
//     tollgate.approval type without a vault refuses, generic
//     plain payloads snapshot too); honest bytes are identical,
//     identity is not — the identity pins updated with this test
//     say so. Non-object / exact builtin exotic generic payloads
//     (null, number, string, Date) keep identity: no fields to
//     validate. (Array/class generic payloads joined the deep
//     snapshot in the snapshot-semantics round.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { jsonSafeValue } from "../src/lint.js";
import { routeRequest } from "../src/dashboard.js";
import {
  buildNotification, formatWebhookPayload, deliverWebhook,
  notificationEventId,
} from "../src/notify.js";

const SEED = "S" + "A".repeat(55);
const VAULT = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const clean = (v) => !JSON.stringify(v)?.includes(SEED);
const honest = () => buildNotification({
  vault: VAULT, action: "requested", id: 7, to: G,
  amount: 20000000n, expiresLedger: 999, ledger: 100,
  txHash: "cd".repeat(32), at: null, source: "event",
});

test("jsonSafeValue: honest plain data byte-identical", () => {
  const plain = { a: 1, b: [1, "x", null, true], c: { d: "5" },
    note: "x".repeat(300), vault: VAULT };
  assert.equal(JSON.stringify(jsonSafeValue(plain)),
    JSON.stringify(plain));
  const nullProto = Object.assign(Object.create(null), { a: 1 });
  assert.deepEqual(jsonSafeValue(nullProto), { a: 1 });
  assert.deepEqual(jsonSafeValue([1, { a: 2n }, undefined]),
    [1, { a: "2" }, null]);
  assert.equal(jsonSafeValue("plain"), "plain");
  assert.equal(jsonSafeValue(null), null);
});

test("jsonSafeValue: exotic objects label, never fragment a seed", () => {
  let ran = 0;
  class Foo {
    #secret = SEED;
    constructor() { this.marker = "class-marker"; this.note = SEED; }
    get g() { ran++; return SEED; }
    toJSON() { ran++; return { x: SEED }; }
  }
  const exotics = [
    new Date("2026-12-26T00:00:00Z"), new Date(NaN),
    new Map([["k", SEED]]), new Set([SEED]), new Foo(),
    new String(SEED), Buffer.from(SEED),
    new Uint8Array(Buffer.from(SEED)), new Number(42),
    new Boolean(true), /pattern/gi,
    Object.assign(new Error(SEED), { marker: "err-marker" }),
    Promise.resolve(SEED), new ArrayBuffer(8),
    Object.assign(Object.create({ inh: "inh-marker" }), { a: 1 }),
  ];
  for (const x of exotics) {
    assert.equal(jsonSafeValue({ v: x }).v, "(value not echoed)");
    assert.equal(jsonSafeValue([x])[0], "(value not echoed)");
    assert.equal(jsonSafeValue(x), "(value not echoed)");
  }
  assert.equal(ran, 0);
  const rev = Proxy.revocable({ a: 1 }, {});
  rev.revoke();
  assert.equal(jsonSafeValue({ v: rev.proxy }).v,
    "(value not echoed)");
  // Dashboard JSON twin: a Date note labels instead of {}.
  const r = routeRequest("/api/fleet", { vaults: [{
    name: "v1", contractId: VAULT, at: new Date(0) }],
    totals: { agents: 0, spends: 0, denials: 0, revoked: 0,
      spentByAsset: {} } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).vaults[0].at,
    "(value not echoed)");
});

test("formatWebhookPayload json: honest bytes identical, no identity", () => {
  const n = honest();
  const out = formatWebhookPayload(n, "json");
  assert.notEqual(out, n);
  assert.deepEqual(out, n);
  assert.equal(JSON.stringify(out), JSON.stringify(n));
  const generic = { x: 1, nested: { y: [1, 2] } };
  const gout = formatWebhookPayload(generic, "json");
  assert.notEqual(gout, generic);
  assert.deepEqual(gout, generic);
  assert.equal(JSON.stringify(gout), JSON.stringify(generic));
  // Non-object / exact builtin exotic generic payloads keep
  // identity + bytes. An array payload snapshots like the
  // object shapes (2026-12-26 probe: an array toJSON/flip
  // element rode identity into stringify/POST); bytes identical.
  for (const v of [null, 42, "hi", new Date(0)]) {
    assert.equal(formatWebhookPayload(v, "json"), v);
  }
  const arr = [1, 2];
  assert.notEqual(formatWebhookPayload(arr, "json"), arr);
  assert.equal(JSON.stringify(formatWebhookPayload(arr, "json")),
    "[1,2]");
});

test("formatWebhookPayload json: flip/toJSON/extra cannot ride stringify", async () => {
  const n = honest();
  // Flip getter: assert-time value is what stringifies.
  const flipN = { ...n };
  let i = 0;
  Object.defineProperty(flipN, "message", { enumerable: true,
    get() { return i++ === 0 ? n.message : SEED; } });
  assert.ok(clean(formatWebhookPayload(flipN, "json")));
  // Own and prototype toJSON never run into the caller's stringify.
  let tj = 0;
  const tjN = { ...n, toJSON() { tj++; return { message: SEED }; } };
  assert.equal(JSON.stringify(formatWebhookPayload(tjN, "json")),
    JSON.stringify(n));
  assert.equal(tj, 0);
  class Notif {
    constructor() { Object.assign(this, n); }
    toJSON() { tj++; return { message: SEED }; }
  }
  assert.equal(JSON.stringify(formatWebhookPayload(new Notif(), "json")),
    JSON.stringify(n));
  assert.equal(tj, 0);
  // Unknown extra fields refuse named in every format, the event
  // id mint, and delivery (no POST) — seed never echoed.
  for (const over of [{ extra: SEED }, { meta: { note: SEED } },
      { [SEED]: 1 }, { extra: "innocent" }]) {
    for (const fmt of ["json", "slack", "discord"])
      assert.throws(() => formatWebhookPayload({ ...n, ...over }, fmt),
        (e) => clean(e.message) && /notification/.test(e.message));
    assert.throws(() => notificationEventId({ ...n, ...over }),
      (e) => clean(e.message));
    let posts = 0;
    await assert.rejects(deliverWebhook("https://example.com/hook",
      { ...n, ...over },
      { fetchFn: async () => { posts++;
          return { ok: true, status: 200, text: async () => "" }; } }),
      (e) => clean(e.message));
    assert.equal(posts, 0);
  }
  // Vault flipping undefined->valid cannot evade: the snapshot
  // still claims tollgate.approval without a vault.
  const evade = { ...n, message: SEED };
  let j = 0;
  Object.defineProperty(evade, "vault", { enumerable: true,
    get() { return j++ === 0 ? undefined : VAULT; } });
  assert.throws(() => formatWebhookPayload(evade, "json"),
    (e) => clean(e.message) && /vault/.test(e.message));
  assert.throws(() => formatWebhookPayload(
    { type: "tollgate.approval", message: SEED }, "json"),
    (e) => clean(e.message));
  // An array carrying vault fields is not a notification object.
  assert.throws(() => formatWebhookPayload(
    Object.assign([], n), "json"), (e) => clean(e.message));
});

test("formatWebhookPayload json: generic plain payload snapshots", () => {
  let i = 0;
  const gen = { hello: "world" };
  Object.defineProperty(gen, "note", { enumerable: true,
    get() { return i++ === 0 ? "ok" : SEED; } });
  const out = formatWebhookPayload(gen, "json");
  assert.equal(JSON.stringify(out), '{"hello":"world","note":"ok"}');
  assert.ok(clean(out));
  let tj = 0;
  const genTj = { x: 1, toJSON() { tj++; return { note: SEED }; } };
  assert.equal(JSON.stringify(formatWebhookPayload(genTj, "json")),
    '{"x":1}');
  assert.equal(tj, 0);
});
