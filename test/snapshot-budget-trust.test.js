// Snapshot budget trust (2026-12-26 probe, 15:50 residual
// item 1): snapshotObject charged no budget for own keys — a
// Proxy reporting millions of ownKeys drove a descriptor trap
// per key (2M calls, seconds) and a 500k-field object froze
// whole — while the inherited walk already capped at 10,000.
// snapshotArray was a bare Array.from: a sparse length-2e9
// array, an infinite custom iterator and an incrementing
// length getter all hung, a sparse 10M array densified to
// ~150 MB, and a custom iterator silently replaced the index
// shape the caller inspected. Falsified adjacent shapes:
// duplicate / non-key ownKeys (engine invariant), ownKeys /
// descriptor / getter / element / iterator seed throws and a
// forged refusal prefix all already refused named with no
// seed echo; element flip getters already froze at first read.
// Fixes: one 10,000-field budget charged before each key loop
// (own + inherited; honest policy/merchantCaps shapes are
// <=64 fields by contract), a 100,000-element budget with
// descriptor-read length and descriptor-read data elements
// (traffic backtests stay whole; allowlist findings still
// fire far below the bound), non-standard iterators refused
// named instead of run, sentinel-guarded over-limit refusals
// so a forged prefix cannot ride a seed out. Honest shapes
// byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { snapshotObject, snapshotArray, lintPolicy }
  from "../src/lint.js";
import { simulate } from "../src/simulate.js";
import { recommendPolicy } from "../src/recommend.js";

const SEED = "S" + "A".repeat(55);
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const pol = (over = {}) => ({ perTxCap: "10", windowLimit: "100",
  windowLedgers: 1000, allowlist: [G], ...over });
const throwsClean = (fn, re) => assert.throws(fn, (e) =>
  re.test(e.message) && !e.message.includes(SEED));

test("honest pins: boundary sizes and shapes unchanged", () => {
  const fields = Object.fromEntries(
    Array.from({ length: 10_000 }, (_, i) => ["k" + i, i]));
  assert.equal(Reflect.ownKeys(snapshotObject(fields, "policy"))
    .length, 10_000);
  const caps = Object.fromEntries(Array.from({ length: 64 },
    (_, i) => ["G" + i, "1"]));
  assert.deepEqual(snapshotObject(caps, "merchantCaps"), caps);
  assert.equal(snapshotArray(new Array(100_000).fill(1),
    "traffic").length, 100_000);
  // A 65..large allowlist still lints as a finding, not a throw.
  const many = lintPolicy(pol({ allowlist:
    Array.from({ length: 1000 }, (_, i) => "G" + i) }));
  assert.ok(many.findings.some((f) =>
    f.code === "ALLOWLIST_TOO_LARGE"));
  const traffic = Array.from({ length: 10_000 }, (_, i) =>
    ({ to: G, amount: "1", ledger: i }));
  assert.equal(simulate(pol(), traffic).verdicts.length, 10_000);
  class Sub extends Array {}
  assert.deepEqual(snapshotArray(Sub.from([1, 2]), "traffic"),
    [1, 2]);
  const cross = vm.runInContext("[1, 2, 3]",
    vm.createContext({}));
  assert.deepEqual(snapshotArray(cross, "traffic"), [1, 2, 3]);
  const holey = [1, , 3]; holey.extra = SEED;
  holey.toJSON = () => SEED;
  const snap = snapshotArray(holey, "traffic");
  assert.deepEqual(snap, [1, undefined, 3]);
  assert.equal(1 in snap, true);
  assert.equal("extra" in snap, false);
  assert.equal(JSON.stringify(snap), "[1,null,3]");
});

test("own keys: budget charged before the descriptor loop", () => {
  const ks = Array.from({ length: 20_000 }, (_, i) => "k" + i);
  let desc = 0;
  const p = new Proxy({}, { ownKeys: () => ks,
    getOwnPropertyDescriptor: () => { desc++;
      return { value: 1, enumerable: true, configurable: true,
        writable: true }; } });
  throwsClean(() => snapshotObject(p, "policy"),
    /policy must be a readable object of at most 10000 fields/);
  assert.equal(desc, 0);
  const big = Object.fromEntries(
    Array.from({ length: 10_001 }, (_, i) => ["k" + i, i]));
  throwsClean(() => snapshotObject(big, "policy"),
    /at most 10000 fields/);
  throwsClean(() => simulate({ ...pol(), ...big }, []),
    /policy must be a readable object of at most 10000 fields/);
  // A getter forging the refusal prefix cannot ride a seed out:
  // only the sentinel refusal itself passes the catch.
  const forged = {};
  Object.defineProperty(forged, "a", { enumerable: true,
    get: () => { throw new Error(
      "policy must be a readable object of at most 10000 " +
      "fields; " + SEED); } });
  throwsClean(() => snapshotObject(forged, "policy"),
    /^policy must be a readable object; value not echoed$/);
  const descThrow = new Proxy({ a: 1 },
    { getOwnPropertyDescriptor: () => { throw new Error(SEED); } });
  throwsClean(() => snapshotObject(descThrow, "policy"),
    /^policy must be a readable object; value not echoed$/);
  const dup = new Proxy({}, { ownKeys: () => ["a", "a"] });
  throwsClean(() => snapshotObject(dup, "policy"),
    /^policy must be a readable object; value not echoed$/);
});

test("inherited keys share the same budget, charged up front", () => {
  const ks = Array.from({ length: 20_000 }, (_, i) => "k" + i);
  let desc = 0;
  const proto = new Proxy({}, { ownKeys: () => ks,
    getOwnPropertyDescriptor: () => { desc++;
      return { value: 1, enumerable: true, configurable: true,
        writable: true }; } });
  throwsClean(() => snapshotObject(Object.create(proto), "policy"),
    /at most 10000 fields/);
  assert.equal(desc, 0);
  const own = Object.fromEntries(
    Array.from({ length: 6_000 }, (_, i) => ["o" + i, i]));
  const inherited = Object.fromEntries(
    Array.from({ length: 6_000 }, (_, i) => ["p" + i, i]));
  throwsClean(
    () => snapshotObject(Object.assign(Object.create(inherited),
      own), "policy"), /at most 10000 fields/);
  // Class guard fields on the prototype still freeze (15:50 pin).
  class P { get paused() { return true; } }
  const inst = Object.assign(new P(), pol());
  assert.equal(snapshotObject(inst, "policy").paused, true);
});

test("array elements: descriptor shape, getters freeze once", () => {
  let reads = 0;
  const flip = [];
  Object.defineProperty(flip, "0", { enumerable: true,
    get: () => (++reads === 1 ? "first" : SEED) });
  flip.length = 1;
  assert.deepEqual(snapshotArray(flip, "traffic"), ["first"]);
  assert.equal(reads, 1);
  const throwing = [1];
  Object.defineProperty(throwing, "0", { enumerable: true,
    get: () => { throw new Error(SEED); } });
  throwsClean(() => snapshotArray(throwing, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
  const holey = new Array(2);
  Object.setPrototypeOf(holey, { 0: "proto0", 1: "proto1" });
  assert.deepEqual(snapshotArray(holey, "traffic"),
    ["proto0", "proto1"]);
  const nonEnum = [1, 2];
  Object.defineProperty(nonEnum, "0",
    { value: 7, enumerable: false });
  assert.deepEqual(snapshotArray(nonEnum, "traffic"), [7, 2]);
  // Data elements come from descriptors: a Proxy get trap does
  // not run per element, and length is never get-read.
  let gets = 0;
  const p = new Proxy([10, 20, 30], { get: (t, k) => {
    gets++; return Reflect.get(t, k); } });
  assert.deepEqual(snapshotArray(p, "traffic"), [10, 20, 30]);
  assert.equal(gets, 0);
  const { proxy, revoke } = Proxy.revocable([1], {});
  revoke();
  throwsClean(() => snapshotArray(proxy, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
  // A custom iterator is refused named, never run: its shape
  // is not the index shape downstream checks.
  const custom = [1, 2, 3];
  custom[Symbol.iterator] = function* () { yield 9; yield 9; };
  throwsClean(() => snapshotArray(custom, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
  const accessorIter = [1];
  Object.defineProperty(accessorIter, Symbol.iterator,
    { get: () => { throw new Error(SEED); } });
  throwsClean(() => snapshotArray(accessorIter, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
});

test("array length: budget and descriptor single read", () => {
  throwsClean(() => snapshotArray(new Array(100_001), "traffic"),
    /traffic must be a readable array of at most 100000 elements/);
  throwsClean(
    () => lintPolicy(pol({ allowlist: new Array(100_001) })),
    /policy\.allowlist must be a readable array of at most 100000 elements/);
  // Incrementing length getter: the descriptor length is the
  // snapshot length, the get trap never runs.
  let len = 3, lenReads = 0;
  const flipLen = new Proxy([1, 2, 3], { get: (t, k) =>
    k === "length" ? (lenReads++, len++) : Reflect.get(t, k) });
  assert.deepEqual(snapshotArray(flipLen, "traffic"), [1, 2, 3]);
  assert.equal(lenReads, 0);
  // Accessor length descriptor shape refuses named.
  const accLen = new Proxy([1], { getOwnPropertyDescriptor:
    (t, k) => k === "length"
      ? { get: () => { throw new Error(SEED); },
          enumerable: false, configurable: false }
      : Reflect.getOwnPropertyDescriptor(t, k) });
  throwsClean(() => snapshotArray(accLen, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
  const forged = [1];
  Object.defineProperty(forged, "0", { enumerable: true,
    get: () => { throw new Error(
      "traffic must be a readable array of at most 100000 " +
      "elements; " + SEED); } });
  throwsClean(() => snapshotArray(forged, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
});

test("hang shapes refuse named instead of running", () => {
  throwsClean(
    () => snapshotArray(new Array(2_000_000_000), "traffic"),
    /at most 100000 elements/);
  // A get-trap iterator is never consulted: the descriptor
  // shape is the snapshot, and the snapshot is what downstream
  // checks (the lying-Proxy residual facilitator already
  // documents), so this returns the index shape, no hang.
  const item = { to: G, amount: "1", ledger: 1 };
  const getTrapIter = new Proxy([item], { get: (t, k) =>
    k === Symbol.iterator
      ? function* () { let i = 0; while (true) yield i++; }
      : Reflect.get(t, k) });
  assert.deepEqual(snapshotArray(getTrapIter, "traffic"), [item]);
  const infinite = [{ ...item }];
  infinite[Symbol.iterator] = function* () {
    let i = 0; while (true) yield i++; };
  throwsClean(() => snapshotArray(infinite, "traffic"),
    /^traffic must be a readable array; value not echoed$/);
  throwsClean(() => simulate(pol(), new Array(2_000_000_000)),
    /traffic must be a readable array of at most 100000 elements/);
  throwsClean(() => recommendPolicy(infinite),
    /traffic must be a readable array; value not echoed/);
});
