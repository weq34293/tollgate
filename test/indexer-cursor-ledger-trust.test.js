// fetchVaultEvents cursor/ledger shape trust: the RPC page envelope
// (latest.sequence, res.events, res.cursor, ev.ledger) rode raw into
// paging decisions — a junk sequence silently scanned nothing (or
// looped forever at Infinity), type-confused/ANSI/overlong cursors
// were echoed verbatim into the next request, distinct junk cursors
// burned 500 pages duplicating events and still read complete, a
// scientific-notation cursor truncated the scan silently, envelope
// ledger junk bypassed the segment filter while a data ledger of
// u32max exported as audit fact (poisoning the notify cursor), and
// malformed elements crashed unnamed or vanished silently. Strict
// shapes now refuse named (value never echoed), salvaging partial
// events as incomplete coverage; honest pages are byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchVaultEvents, cursorLedger, decodeEvent } from "../src/indexer.js";

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const spend = (ledger, dataLedger = ledger, hash = "ab".repeat(32)) => ({
  contractId: VAULT,
  topic: [StellarSdk.nativeToScVal("spend", { type: "symbol" }),
    StellarSdk.Address.fromString(MERCHANT).toScVal()].map((v) => v.toXDR("base64")),
  value: StellarSdk.nativeToScVal([15000000n, 15000000n, dataLedger],
    { type: ["i128", "i128", "u32"] }).toXDR("base64"),
  ledger, txHash: hash, ledgerClosedAt: "2026-12-13T00:00:00Z",
});
const toid = (ledger, low = 0) =>
  String(BigInt(ledger) * 4294967296n + BigInt(low)).padStart(19, "0") + "-" + low;
// One segment [9900, 10000] unless lookback says otherwise.
const run = (pages, opts = {}) => {
  const seq = "seq" in opts ? opts.seq : 10000;
  const lookbackLedgers = opts.lookbackLedgers ?? 100;
  const reqs = [];
  let i = 0;
  const rpcImpl = {
    getLatestLedger: async () => (seq === null ? null : { sequence: seq }),
    getEvents: async (req) => {
      reqs.push(req);
      return typeof pages === "function" ? pages(req, reqs.length)
        : pages[Math.min(i++, pages.length - 1)];
    },
  };
  return { reqs, promise: fetchVaultEvents([VAULT], { lookbackLedgers, rpcImpl }) };
};

test("honest pagination is byte-identical", async () => {
  const { reqs, promise } = run([
    { events: [spend(9950)], cursor: toid(9950) },
    { events: [spend(9960, 9960, "cd".repeat(32))], cursor: toid(10000) },
  ]);
  const events = await promise;
  assert.deepEqual(events.map((e) => [e.kind, e.ledger, e.amount]),
    [["spend", 9950, 15000000n], ["spend", 9960, 15000000n]]);
  assert.equal(reqs.length, 2);
  assert.deepEqual(
    { startLedger: reqs[0].startLedger, endLedger: reqs[0].endLedger, limit: reqs[0].limit },
    { startLedger: 9900, endLedger: 10000, limit: 1000 });
  assert.equal(reqs[1].cursor, toid(9950));
  assert.equal(cursorLedger("0027092408890032127-4294967295"), 6307942);
  assert.equal(cursorLedger(null), null);
  // Null/absent cursor is the honest end-of-pages shape.
  assert.deepEqual(await run([{ events: [], cursor: null }]).promise, []);
  assert.deepEqual(await run([{ events: [] }]).promise, []);
});

test("junk latest.sequence refuses named instead of scanning nothing", async () => {
  for (const seq of [undefined, "junk", "10000", -5, 0, 1.5, NaN, Infinity,
    4294967296, null]) {
    const { reqs, promise } = run([{ events: [], cursor: null }], { seq });
    await assert.rejects(promise,
      /malformed getLatestLedger response: sequence has the wrong shape/,
      String(seq));
    assert.equal(reqs.length, 0, String(seq));
  }
  for (const lookbackLedgers of [NaN, -1, 1.5, "100", Infinity]) {
    const { reqs, promise } = run([{ events: [], cursor: null }],
      { lookbackLedgers });
    await assert.rejects(promise, /lookbackLedgers/, String(lookbackLedgers));
    assert.equal(reqs.length, 0);
  }
});

test("type-confused cursors refuse named, never echoed or re-sent", async () => {
  for (const cursor of [12345, { evil: 1 }, ["x"], true, "",
    "\x1b[2K\rFORGED", "A".repeat(5000), "1e30-0", "junk1",
    "99999999999999999999-0", toid(9950) + "-1", "12-4294967296"]) {
    const { reqs, promise } = run([
      { events: [spend(9950)], cursor },
      { events: [spend(9960)], cursor: null },
    ]);
    const err = await promise.then(() => null, (e) => e);
    assert.match(err.message,
      /malformed getEvents response: cursor has the wrong shape/,
      String(cursor).slice(0, 30));
    assert.ok(!err.message.includes("FORGED") && !err.message.includes("AAAA"));
    assert.equal(reqs.length, 1); // junk cursor never rides a request
    assert.equal(err.partialEvents.length, 1); // page salvaged, incomplete
  }
  for (const c of ["1e30-0", "0x1234-0", " 123-0", "+123-0", "123.9-0",
    "-5-0", "", "abc", 12345, {}, [], ["123-0"], "12-34-56", "1_000-0"])
    assert.equal(cursorLedger(c), null, String(c));
});

test("regressing and never-ending cursors refuse instead of reading complete", async () => {
  // Distinct junk-shaped cursors used to burn 500 pages duplicating
  // the same spend 500x and resolve as complete coverage.
  const junk = run((req, n) => ({ events: [spend(9950)], cursor: "junk" + n }));
  const junkErr = await junk.promise.then(() => null, (e) => e);
  assert.match(junkErr.message, /cursor has the wrong shape/);
  assert.equal(junk.reqs.length, 1);
  // A well-shaped cursor that goes backwards is not an end marker.
  const back = run([
    { events: [], cursor: toid(9960) },
    { events: [], cursor: toid(9950) },
  ]);
  await assert.rejects(back.promise, /cursor does not advance/);
  assert.equal(back.reqs.length, 2);
  // Advancing forever inside the segment hits the page cap named,
  // not a silent complete result.
  const endless = run((req, n) => ({ events: [], cursor: toid(9901, n) }));
  const capErr = await endless.promise.then(() => null, (e) => e);
  assert.match(capErr.message, /page limit/);
  assert.equal(endless.reqs.length, 500);
  assert.deepEqual(capErr.partialEvents, []);
});

test("envelope and data ledgers must land inside the segment", async () => {
  const missing = spend(9950); delete missing.ledger;
  for (const ev of [spend("junk", 9950), missing, spend(-1, 9950),
    spend(9950.5, 9950), spend(9950, 4294967295), spend(9950, 5),
    spend(9950, 20000)]) {
    const { promise } = run([{ events: [ev], cursor: null }]);
    const err = await promise.then(() => null, (e) => e);
    assert.match(err.message, /malformed event: ledger has the wrong shape/);
    assert.deepEqual(err.partialEvents, []);
  }
  // Valid ledgers outside the segment are the honest cursor-overshoot
  // shape: skipped, and the owning segment rescans them.
  assert.deepEqual(await run([{ events: [spend(20000)], cursor: null }]).promise, []);
  assert.deepEqual(await run([{ events: [spend(5)], cursor: null }]).promise, []);
  // The same junk-ledger event in two segments used to double-count.
  const dup = run(() => ({ events: [spend("junk", 9950)], cursor: null }),
    { lookbackLedgers: 10000 });
  const dupErr = await dup.promise.then(() => null, (e) => e);
  assert.match(dupErr.message, /malformed event: ledger/);
  assert.deepEqual(dupErr.partialEvents, []);
});

test("malformed page elements refuse named, prior events salvaged", async () => {
  const noTopic = spend(9950); delete noTopic.topic;
  const cases = [
    [null, [spend(9950), null, spend(9960, 9960, "cd".repeat(32))], 1],
    [null, ["spend"], 0],
    [null, [42], 0],
    [null, [{ ...spend(9950), topic: "spend" }], 0],
    [null, [noTopic], 0],
    [null, [{ ...spend(9950), topic: ["!!!notxdr"] }], 0],
  ];
  for (const [, events, salvaged] of cases) {
    const { promise } = run([{ events, cursor: null }]);
    const err = await promise.then(() => null, (e) => e);
    assert.match(err.message, /malformed event: (event|topic) has the wrong shape/);
    assert.equal(err.partialEvents.length, salvaged);
  }
  for (const page of [null, "junk", [], { events: "spend", cursor: null },
    { events: { 0: spend(9950) }, cursor: null }, {}]) {
    const { promise } = run([page]);
    const err = await promise.then(() => null, (e) => e);
    assert.match(err.message,
      /malformed getEvents response: events has the wrong shape/);
    assert.deepEqual(err.partialEvents, []);
  }
  // decodeEvent direct-feed agrees; unknown foreign topics stay null.
  assert.throws(() => decodeEvent(null), /malformed event: event/);
  assert.throws(() => decodeEvent("spend"), /malformed event: event/);
  assert.throws(() => decodeEvent(noTopic), /malformed event: topic/);
  const foreign = spend(9950);
  foreign.topic[0] = StellarSdk.nativeToScVal("mint", { type: "symbol" })
    .toXDR("base64");
  assert.equal(decodeEvent(foreign), null);
});
