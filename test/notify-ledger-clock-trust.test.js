// Ledger-clock / cursor-advance shape trust (2026-12-24 probe):
// fetchLatestLedger's sequence fed the expiry comparison unchecked
// beyond integer>=0 — a >u32 value marked every pending request
// "expired" (approve hint dropped), junk values and thrown errors
// echoed raw (seed-shaped strings, ANSI) into the warning log, and
// event ledgers rode Math.max coercion into cursorLedger: strings/
// hex/bools/objects advanced it, float/Infinity/NaN/junk persisted
// as 1.5/null so the next loadState bricked the watcher forever,
// BigInt crashed unnamed after delivery (re-notify next poll).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnce, planNotifications, loadState } from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GCCL2Q5OUO3EEWLTYI3DZNJNWEFMAAGN46RPDLDVPN34Z4W2YNNTUCLC";
const SEED = "S" + "A".repeat(55);
const pend = [{ id: 1, to: MERCHANT, amountStroops: 20000000n,
  requestedLedger: 100, expiresLedger: 17380 }];

const statePath = () =>
  join(mkdtempSync(join(tmpdir(), "tollgate-clock-")), "state.json");

async function run({ latest, events = [], pending = pend, state } = {}) {
  const path = statePath();
  if (state) writeFileSync(path, JSON.stringify(state));
  const lines = [], errs = [];
  const r = await runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: async () => events,
    fetchPending: async () => pending,
    fetchLatestLedger: latest === undefined ? null
      : typeof latest === "function" ? latest : async () => latest,
    log: (l) => lines.push(JSON.parse(l)),
    errLog: (l) => errs.push(JSON.parse(l)),
  });
  return { ...r, lines, errs, path,
    saved: JSON.parse(readFileSync(path, "utf8")) };
}
const warnings = (r) => r.errs.filter((e) => e.type === "tollgate.notify.warning");

test("latest ledger >u32 or 0 never marks pending expired; honest clock unchanged", async () => {
  for (const v of [4294967296, 2 ** 53, 0]) {
    const r = await run({ latest: v });
    assert.deepEqual(r.lines.map((n) => n.event), ["requested"], String(v));
    assert.ok(r.lines[0].approveHint.includes("approve_spend"), String(v));
    assert.equal(warnings(r).length, 1, String(v));
    assert.match(warnings(r)[0].warning, /latest ledger/i);
  }
  const honest = await run({ latest: 1000 });
  assert.deepEqual(honest.lines.map((n) => n.event), ["requested"]);
  assert.equal(warnings(honest).length, 0);
  const expiring = await run({ latest: 17380 - 10,
    state: { version: 1, vaults: { [VAULT]:
      { seen: ["requested:1"], seeded: true, cursorLedger: 42 } } } });
  assert.deepEqual(expiring.lines.map((n) => n.event), ["expiring"]);
  assert.equal(expiring.lines[0].ledgersRemaining, 10);
});

test("junk latest-ledger shapes skip reminders named, value never echoed", async () => {
  const junk = [SEED, "100\x1b[2J" + SEED, "0x10", true, -5, 1.5,
    Infinity, NaN, { toString: () => SEED }, [1000], null, 1000n];
  for (const v of junk) {
    const r = await run({ latest: v });
    assert.deepEqual(r.lines.map((n) => n.event), ["requested"], String(v));
    assert.equal(warnings(r).length, 1, String(v));
    const w = warnings(r)[0].warning;
    assert.match(w, /latest ledger/i);
    assert.ok(!w.includes(SEED) && !w.includes("\x1b"), w);
  }
  const undef = await run({ latest: async () => undefined });
  assert.equal(warnings(undef).length, 1);
  const nonFn = await run({ latest: "junk" });
  assert.deepEqual(nonFn.lines.map((n) => n.event), ["requested"]);
  assert.equal(warnings(nonFn).length, 1);
  assert.ok(!warnings(nonFn)[0].warning.includes("junk"));
});

test("thrown latest-ledger error is sanitized; honest rpc text survives", async () => {
  const r = await run({ latest: async () => {
    throw new Error("\x1b[2J rpc " + SEED + " " + "x".repeat(400));
  } });
  assert.deepEqual(r.lines.map((n) => n.event), ["requested"]);
  const w = warnings(r)[0].warning;
  assert.ok(!w.includes(SEED) && !w.includes("\x1b"), w);
  assert.ok(w.length < 320, w);
  const down = await run({ latest: async () => { throw new Error("rpc down"); } });
  assert.match(warnings(down)[0].warning, /rpc down/);
});

test("junk event ledger refuses named before delivery, cursor unpoisoned", async () => {
  const junk = ["999999", "0xffffff", true, -5, 0, 1.5, Infinity, NaN,
    "junk", { valueOf: () => 999999999 }, 4294967296, 2 ** 53,
    500n, [999], SEED];
  for (const ledger of junk) {
    const r = await run({ events: [{ kind: "spend", ledger }] });
    assert.equal(r.vaultFailures, 1, String(ledger));
    assert.match(r.vaultErrors[0].error, /malformed event ledger/i);
    assert.ok(!r.vaultErrors[0].error.includes(SEED));
    assert.deepEqual(r.lines, [], String(ledger)); // nothing delivered unseen
    assert.equal(r.saved.vaults[VAULT], undefined, String(ledger));
    loadState(r.path); // state file stays loadable, watcher not bricked
  }
});

test("junk events container/element refuses named, not unnamed TypeError", async () => {
  for (const events of [null, "junk", {}, [null], ["x"], [42], [[]]]) {
    const r = await run({ events });
    assert.equal(r.vaultFailures, 1, JSON.stringify(events));
    assert.match(r.vaultErrors[0].error, /malformed events/i);
    assert.deepEqual(r.lines, []);
    loadState(r.path);
  }
});

test("honest cursor advance byte-identical; state/plan ledger bounds enforced", async () => {
  const state = { version: 1, vaults: { [VAULT]:
    { seen: [], seeded: true, cursorLedger: 42 } } };
  const r = await run({ state, pending: [],
    events: [{ kind: "spend", ledger: 500 }, { kind: "spend", ledger: 300 },
      { kind: "spend" }, { kind: "spend", ledger: null }] });
  assert.equal(r.vaultFailures, 0);
  assert.equal(r.saved.vaults[VAULT].cursorLedger, 500);
  assert.equal(loadState(r.path).vaults[VAULT].cursorLedger, 500);
  // A persisted >u32 cursor refuses at load instead of riding forever.
  const path = statePath();
  writeFileSync(path, JSON.stringify({ version: 1, vaults: { [VAULT]:
    { seen: [], seeded: true, cursorLedger: 4294967296 } } }));
  assert.throws(() => loadState(path), /unknown format/);
  // Direct planNotifications clock: >u32 and junk refuse, never echo.
  for (const v of [4294967296, 0, SEED, { toString: () => SEED }]) {
    assert.throws(() => planNotifications({ vault: VAULT, events: [],
      pending: pend, vaultState: { seen: ["requested:1"], seeded: true },
      currentLedger: v }),
      (e) => /currentLedger/.test(e.message) && !e.message.includes(SEED));
  }
  assert.throws(() => planNotifications({ vault: VAULT, events: [],
    pending: [], vaultState: {}, expiryReminderLedgers: SEED }),
    (e) => /expiryReminderLedgers/.test(e.message)
      && !e.message.includes(SEED));
});
