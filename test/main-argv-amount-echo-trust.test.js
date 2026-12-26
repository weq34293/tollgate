// main(argv) entry pre-read + amount echo control chars +
// facilitator deep-stringify pins (2026-12-26 probe).
//
// The four sole---help mains (lint/diff/report/deploy-vault) and
// guardNoArgs read argv.length / argv[0] BEFORE the parse snapshot
// that bounds every other argv shape: null crashed unnamed, a
// fake array-like {length:1,0:"--help"} took the help exit
// without ever passing the array-of-strings check, an accessor
// [0]/length threw its seed bare, and an element flip forged
// help. Sparse huge length was already safe (parse snapshot
// refused named; guard exited 2) — pinned. notify/ttl-keeper/
// dashboard mains go straight to their parse snapshot — pinned
// by the same named refusal.
//
// amount.js showAmount redacted seed/URL shapes and truncated,
// but echoed control characters raw: ANSI ESC, NUL/BEL, a forged
// log line after \n, CR overwrite, DEL, bidi override and
// zero-width rode parseStroops/toStroops/fromStroops (and
// fmtStroops) error text verbatim into any raw surface that
// prints it. Downstream sanitizeErrorText stripped them, the
// public API did not. Escaped now, termSafe-style; honest
// printable amounts byte-identical.
//
// facilitator deep nesting was falsified as a bare-RangeError
// surface: the body snapshot caps depth at 1000 and its own
// recursion RangeError (deep caller / small stack) is caught
// into the named refusal, so JSON.stringify only ever sees
// depth <= 999 plain data. Pinned, no code change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { main as lintMain } from "../src/lint.js";
import { main as diffMain } from "../src/diff.js";
import { main as reportMain } from "../src/report.js";
import { main as deployMain } from "../src/deploy-vault.js";
import { main as notifyMain } from "../src/notify.js";
import { main as keeperMain } from "../src/ttl-keeper.js";
import { guardNoArgs } from "../src/no-args.js";
import { parseStroops, toStroops, fromStroops } from "../src/amount.js";
import { fmtStroops } from "../src/lint.js";
import { facilitatorPost } from "../src/facilitator.js";

const SEED = "S" + "A".repeat(55);
const MAINS = [
  ["lint", lintMain, "parseLintArgs"],
  ["diff", diffMain, "parseDiffArgs"],
  ["report", reportMain, "parseReportArgs"],
  ["deploy", deployMain, "parseDeployArgs"],
];

async function captureLog(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try { return { result: await fn(), logs }; }
  finally { console.log = orig; }
}

test("sole---help mains snapshot argv before the help pre-read", async () => {
  for (const [name, main, parse] of MAINS) {
    const named = new RegExp(
      `${parse} argument argv must be an array of strings; ` +
      `value not echoed`);
    // Non-array argv refuses named, never an unnamed TypeError,
    // and a fake array-like never takes the help exit.
    await assert.rejects(main(null), named, `${name} null`);
    await assert.rejects(main({ length: 1, 0: "--help" }), named,
      `${name} fake array-like help`);
    await assert.rejects(main("--help"), named, `${name} string`);
    // Accessor [0] / length throwing a seed refuses named; the
    // seed never rides the refusal.
    const acc = ["x"];
    Object.defineProperty(acc, "0", {
      get() { throw new Error(SEED); },
    });
    await assert.rejects(main(acc), (e) =>
      named.test(e.message) && !e.message.includes(SEED),
      `${name} accessor [0]`);
    // A length get-trap never runs at all: snapshotArray reads
    // length from its descriptor, so the throwing trap is inert
    // and the honest ["--help"] shape still helps.
    let lengthReads = 0;
    const lenProxy = new Proxy(["--help"], {
      get(t, p, r) {
        if (p === "length") { lengthReads++; throw new Error(SEED); }
        return Reflect.get(t, p, r);
      },
    });
    const proxied = await captureLog(() => main(lenProxy));
    assert.equal(proxied.result, null, `${name} length proxy`);
    assert.equal(lengthReads, 0, `${name} length trap inert`);
    // Sparse huge length: bounded named refusal, no hang.
    const sparse = [];
    sparse.length = 2e8;
    await assert.rejects(main(sparse), named, `${name} sparse`);
    // Honest sole --help/-h still prints usage and returns null.
    for (const flag of ["--help", "-h"]) {
      const { result, logs } = await captureLog(() => main([flag]));
      assert.equal(result, null, `${name} ${flag}`);
      assert.match(logs.join("\n"), /usage:/i, `${name} ${flag}`);
    }
  }
  // Element flip: the snapshot value is the parsed value, read
  // exactly once — junk-first cannot become help on a second read.
  let reads = 0;
  const flip = ["x"];
  Object.defineProperty(flip, "0", {
    get() { return reads++ === 0 ? "--bogus-flag-xyz" : "--help"; },
  });
  await assert.rejects(lintMain(flip), /unknown argument/);
  assert.equal(reads, 1);
  // notify/keeper mains already went straight to the snapshot.
  await assert.rejects(notifyMain(null, {}),
    /parseArgs argument argv must be an array of strings/);
  await assert.rejects(keeperMain(null, {}),
    /parseArgs argument argv must be an array of strings/);
});

test("guardNoArgs snapshots argv: junk shape exits 2, seed never echoed", () => {
  const run = (argv) => {
    const out = { log: [], error: [], exit: null };
    guardNoArgs("usage: demo", argv, {
      log: (s) => out.log.push(s),
      error: (s) => out.error.push(s),
      exit: (c) => { out.exit = c; },
    });
    return out;
  };
  const acc = ["x"];
  Object.defineProperty(acc, "0", {
    get() { throw new Error(SEED); },
  });
  const sparse = [];
  sparse.length = 2e8;
  for (const [label, argv] of [
    ["null", null],
    ["fake help", { length: 1, 0: "--help" }],
    ["fake junk", { length: 2, 0: "junk" }],
    ["accessor throws", acc],
    ["sparse huge", sparse],
    ["string", "--help"],
    ["non-string element", [123]],
  ]) {
    const r = run(argv);
    assert.equal(r.exit, 2, label);
    assert.equal(r.log.length, 0, label);
    assert.match(r.error.join("\n"), /unknown argument/, label);
    assert.ok(!r.error.join("\n").includes(SEED), label);
  }
  // Honest shapes byte-identical.
  assert.deepEqual(run([]), { log: [], error: [], exit: null });
  const help = run(["--help"]);
  assert.equal(help.exit, 0);
  assert.match(help.log.join("\n"), /usage: demo/);
  const dry = run(["--dry-run"]);
  assert.equal(dry.exit, 2);
  assert.match(dry.error.join("\n"), /unknown argument: --dry-run/);
});

test("amount echoes escape control/bidi/zero-width, honest text unchanged", () => {
  const ctrl = "1\x1b[31mRED\x00\x07\nFAKE LOG\rOVER\x7f\u202eBIDI\u200bZW";
  const rawCtrl = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
  for (const [label, fn] of [
    ["parseStroops", () => parseStroops(ctrl)],
    ["toStroops", () => toStroops(ctrl)],
    ["fromStroops", () => fromStroops(ctrl)],
    ["fmtStroops", () => fmtStroops(ctrl)],
  ]) {
    assert.throws(fn, (e) => {
      assert.ok(!rawCtrl.test(e.message),
        `${label} raw control in ${JSON.stringify(e.message)}`);
      assert.ok(e.message.includes("\\x1b"), `${label} escaped ESC`);
      assert.ok(e.message.includes("\\x0a"), `${label} escaped LF`);
      return true;
    }, label);
  }
  // Control-heavy long input stays bounded after escaping.
  assert.throws(() => parseStroops("\x1b".repeat(500) + "x"), (e) =>
    e.message.length < 120 && /\(501 chars\)/.test(e.message));
  // Honest printable junk byte-identical.
  assert.throws(() => parseStroops("abc"),
    { message: "amount abc is not a valid XLM amount" });
  assert.throws(() => fromStroops("abc"),
    { message: "stroops abc is not an integer" });
  assert.equal(parseStroops("1.5"), 15000000n);
  assert.equal(fromStroops(15000000n), "1.5");
});

test("facilitator deep payload/response refuse named, never bare RangeError", async () => {
  const deep = (d) => {
    let o = { x: 1 };
    for (let i = 0; i < d; i++) o = { a: o };
    return o;
  };
  let fetched = 0;
  const fetchOk = async () => {
    fetched++;
    return { status: 200, text: async () => '{"isValid":true}' };
  };
  const post = (paymentPayload) => facilitatorPost({
    route: "/verify", facilitatorUrl: "https://fac.example.com",
    paymentPayload, paymentRequirements: { a: 1 },
    fetchImpl: fetchOk,
  });
  // Depth inside the snapshot cap stringifies and sends.
  assert.equal((await post(deep(999))).status, 200);
  assert.equal(fetched, 1);
  // Past the cap: named refusal before any fetch.
  await assert.rejects(post(deep(5000)), (e) =>
    !(e instanceof RangeError) &&
    /JSON-serializable plain data/.test(e.message));
  assert.equal(fetched, 1);
  // Deep response body with an apiKey: scrub caps depth with a
  // label instead of RangeErroring unnamed.
  const text = '{"a":'.repeat(10000) + "1" + "}".repeat(10000);
  const r = await facilitatorPost({
    route: "/supported", facilitatorUrl: "https://fac.example.com",
    apiKey: "k".repeat(16),
    fetchImpl: async () => ({ status: 200, text: async () => text }),
  });
  assert.equal(r.status, 200);
  assert.ok(JSON.stringify(r.body).includes("nested too deep"));
});
