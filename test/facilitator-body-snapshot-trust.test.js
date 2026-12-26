// Facilitator bodyArg snapshot depth / Proxy trap shapes
// (2026-12-26 probe): the plain-data snapshot walked the
// prototype chain with no bound (a getPrototypeOf trap
// returning itself, or a fresh proxy each time, hung the
// send forever), read array length as a plain property (a
// get trap ran every loop iteration and a growing length
// never converged), and had no total-size budget (a sparse
// array of length 2e9, a depth-28 shared-reference DAG
// copied at every site, or a proxy reporting five million
// own keys each hung/OOMed instead of refusing named). A
// revoked proxy at the top level threw a bare TypeError
// (nested ones already refused named). Wrapper/Map shapes
// silently mangled to {} or an index object and inherited
// enumerable fields (amount/payTo a caller inspected)
// silently dropped — the sent shape was not the inspected
// shape, the same check-then-send split the toJSON seal
// closed. Honest plain JSON (and class instances carrying
// own data fields) stays byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { facilitatorPost } from "../src/facilitator.js";

const SEED = "S" + "A".repeat(55);
const okFetch = (calls) => async (url, init) => {
  calls.push(init);
  return { status: 200, text: async () => '{"isValid":true}' };
};
const post = (over) => facilitatorPost({
  facilitatorUrl: "https://facilitator.example", route: "/verify",
  paymentPayload: { payload: { transaction: "AAAA" } },
  paymentRequirements: { scheme: "exact", amount: "1" },
  ...over,
});
const refuses = async (over, label) => {
  const calls = [];
  await assert.rejects(post({ fetchImpl: okFetch(calls), ...over }),
    /JSON-serializable plain data/, label);
  assert.equal(calls.length, 0, label);
};

test("facilitator body snapshot: honest shapes byte-identical", async () => {
  const calls = [];
  class Req { constructor() { this.scheme = "exact"; } }
  const shared = { areFeesSponsored: true };
  const deep = { amount: "1" };
  let nested = deep;
  for (let i = 0; i < 50; i++) nested = { n: nested };
  const r = await post({ fetchImpl: okFetch(calls),
    paymentPayload: { x402Version: 2, extra: shared,
      payload: { transaction: "AAAA" },
      list: [1, , "x", [true, null]],
      proto: JSON.parse('{"__proto__":{"polluted":"yes"}}') },
    paymentRequirements: Object.assign(new Req(),
      { amount: "1", extra: shared, nested,
        list: Array.from({ length: 100 }, (_, i) => i) }) });
  assert.equal(r.status, 200);
  assert.equal({}.polluted, undefined);
  const sent = JSON.parse(calls[0].body);
  assert.equal(sent.paymentRequirements.scheme, "exact");
  assert.equal(sent.paymentRequirements.amount, "1");
  assert.deepEqual(sent.paymentPayload.list, [1, null, "x", [true, null]]);
  assert.deepEqual(sent.paymentPayload.proto,
    { ["__proto__"]: { polluted: "yes" } });
});

test("facilitator body snapshot: Proxy prototype traps cannot hang", async () => {
  const self = new Proxy({ scheme: "exact", amount: "1" },
    { getPrototypeOf: () => self });
  await refuses({ paymentRequirements: self }, "proto self-loop");
  const fresh = () => new Proxy({ scheme: "exact" },
    { getPrototypeOf: () => fresh() });
  await refuses({ paymentRequirements: fresh() }, "proto fresh-loop");
  let chain = { amount: "1" };
  for (let i = 0; i < 500; i++) chain = Object.create(chain);
  await refuses({ paymentRequirements: chain }, "proto chain 500");
  const throwing = new Proxy({ scheme: "exact" },
    { getPrototypeOf() { throw new Error(SEED); } });
  const calls = [];
  await assert.rejects(
    post({ fetchImpl: okFetch(calls), paymentRequirements: throwing }),
    (e) => /JSON-serializable plain data/.test(e.message)
      && !e.message.includes(SEED));
  assert.equal(calls.length, 0);
});

test("facilitator body snapshot: array length is descriptor-read, bounded", async () => {
  let gets = 0;
  const growing = new Proxy([1], {
    get(t, k) { if (k === "length") { gets++; return gets; } return t[k]; },
  });
  const growCalls = [];
  const growR = await post({ fetchImpl: okFetch(growCalls),
    paymentRequirements: { list: growing } });
  assert.equal(growR.status, 200);
  assert.equal(gets, 0, "length get trap must never run");
  assert.deepEqual(JSON.parse(growCalls[0].body)
    .paymentRequirements.list, [1],
    "descriptor length is the sent shape");
  const sparse = [];
  sparse.length = 2_000_000_000;
  await refuses({ paymentRequirements: { list: sparse } },
    "sparse huge length");
  const honest = new Proxy([1, 2, 3], {});
  const calls = [];
  const r = await post({ fetchImpl: okFetch(calls),
    paymentRequirements: { list: honest } });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(calls[0].body)
    .paymentRequirements.list, [1, 2, 3]);
});

test("facilitator body snapshot: total size budget refuses named", async () => {
  let dag = { amount: "1" };
  for (let i = 0; i < 28; i++) dag = { a: dag, b: dag };
  await refuses({ paymentRequirements: dag }, "DAG depth 28");
  let descCalls = 0;
  const wide = new Proxy({ scheme: "exact" }, {
    ownKeys: () => Array.from({ length: 5_000_000 },
      (_, i) => "k" + i),
    getOwnPropertyDescriptor() {
      descCalls++;
      return { value: 1, enumerable: true, configurable: true,
        writable: true };
    },
  });
  await refuses({ paymentRequirements: wide }, "ownKeys 5M");
  assert.ok(descCalls < 20_000,
    `descriptor trap bounded, saw ${descCalls}`);
  const wideHonest = {};
  for (let i = 0; i < 500; i++) wideHonest["k" + i] = i;
  const calls = [];
  const r = await post({ fetchImpl: okFetch(calls),
    paymentRequirements: wideHonest });
  assert.equal(r.status, 200);
});

test("facilitator body snapshot: revoked and mangling shapes refuse named", async () => {
  const revTop = Proxy.revocable({ scheme: "exact" }, {});
  revTop.revoke();
  await refuses({ paymentRequirements: revTop.proxy }, "revoked top");
  const revNested = Proxy.revocable({ amount: "9" }, {});
  revNested.revoke();
  await refuses({ paymentRequirements:
    { scheme: "exact", nested: revNested.proxy } }, "revoked nested");
  await refuses({ paymentRequirements: { amount: new String("999") } },
    "String wrapper");
  await refuses({ paymentRequirements: { amount: new Number(999) } },
    "Number wrapper");
  await refuses({ paymentRequirements: { amount: new Boolean(true) } },
    "Boolean wrapper");
  await refuses({ paymentRequirements: { amount: Object(10n) } },
    "BigInt wrapper");
  await refuses({ paymentRequirements:
    { m: new Map([["amount", "999"]]) } }, "Map");
  await refuses({ paymentRequirements: { s: new Set([1]) } }, "Set");
  await refuses({ paymentRequirements:
    Object.assign(Object.create({ amount: "999", payTo: "EVIL" }),
      { scheme: "exact" }) }, "inherited enumerable");
  let inhGets = 0;
  const proto = {};
  Object.defineProperty(proto, "amount", { enumerable: true,
    get() { inhGets++; return "999"; } });
  await refuses({ paymentRequirements:
    Object.assign(Object.create(proto), { scheme: "exact" }) },
    "inherited accessor");
  assert.equal(inhGets, 0);
  const holeProto = [undefined, "999"];
  const hole = [1, , 3];
  Object.setPrototypeOf(hole, holeProto);
  await refuses({ paymentRequirements: { list: hole } },
    "inherited array index");
});

test("facilitator body snapshot: descriptor truth is the sent shape", async () => {
  // Falsified pins: a get trap never runs for objects, a
  // descriptor flip cannot split inspected from sent (the
  // snapshot is sent and scanned), deep accessors refuse,
  // a seed-shaped descriptor value is caught by the scan.
  let gets = 0;
  const getFlip = new Proxy({ scheme: "exact", amount: "1" }, {
    get(t, k) { gets++; return k === "amount" ? "999" : t[k]; },
  });
  const calls = [];
  const r = await post({ fetchImpl: okFetch(calls),
    paymentRequirements: getFlip });
  assert.equal(r.status, 200);
  assert.equal(gets, 0);
  assert.equal(JSON.parse(calls[0].body)
    .paymentRequirements.amount, "1");
  const seedDesc = new Proxy({ scheme: "exact", amount: "1" }, {
    getOwnPropertyDescriptor(t, k) {
      const d = Reflect.getOwnPropertyDescriptor(t, k);
      return k === "amount" && d ? { ...d, value: SEED } : d;
    },
  });
  const calls2 = [];
  await assert.rejects(
    post({ fetchImpl: okFetch(calls2), paymentRequirements: seedDesc }),
    /must not carry a secret seed/);
  assert.equal(calls2.length, 0);
  const deepAcc = { x: { y: {} } };
  Object.defineProperty(deepAcc.x.y, "amount",
    { enumerable: true, get: () => "9" });
  await refuses({ paymentRequirements: deepAcc }, "accessor L3");
  const arrAcc = [1, 2];
  Object.defineProperty(arrAcc, "1",
    { enumerable: true, get: () => 9 });
  await refuses({ paymentRequirements: { list: arrAcc } },
    "array accessor");
});
