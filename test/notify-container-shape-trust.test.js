// Notify container/element shape trust: the field faces were sealed
// (notify-field-shape-trust), but the containers carrying them were
// not. Proven consequences (2026-12-24 probe): planNotifications
// crashed unnamed (TypeError) on a string/object/number events or
// pending container and on null/undefined elements, silently dropped
// string/number/array event elements, and built 200k notifications
// from a 200k-element container; a string vaultState.seen became a
// char-wise Set so an already-notified request re-notified, a
// numeric/object seen crashed unnamed, junk seen elements (a seed
// string, BigInt, objects) rode into the persisted state file, and
// seeded:"yes" reseeded and swallowed the backlog as markSeen.
// runOnce crashed after delivery on fetchPending returning null
// (pending.length in the summary), so state never saved and the
// notice re-sent next poll; a fetchPending/fetchEvents throw echoed
// seed/ANSI/URL text raw into pendingError/vaultErrors and the error
// log; loadState accepted seed/junk/200k seen keys and re-persisted
// them. Containers/elements/vaultState now require their honest
// shapes, refuse named with the value never echoed, a malformed
// pending result degrades to the established events-only warning
// path, and fetch error text is sanitized like the clock warning.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planNotifications, runOnce, loadState } from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GCCL2Q5OUO3EEWLTYI3DZNJNWEFMAAGN46RPDLDVPN34Z4W2YNNTUCLC";
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = "\x1b[2K\rFORGED ok\nnext\x07\u202eevil";
const ev = (id = 7) => ({
  kind: "approval", action: "requested", contractId: VAULT, to: MERCHANT,
  id, amount: 20000000n, expiresLedger: 17380, ledger: 100,
  txHash: "ab".repeat(32), at: "2026-12-14T00:00:00Z",
});
const pend = (id = 7) => ({
  id, to: MERCHANT, amountStroops: 20000000n, amountXlm: "2",
  requestedLedger: 100, expiresLedger: 17380,
});
const seeded = { seen: [], seeded: true };
const plan = (over = {}) => planNotifications({
  vault: VAULT, events: [], pending: [], vaultState: seeded, ...over });
const noEcho = (fn, label) => {
  try { fn(); assert.fail(`accepted junk ${label}`); }
  catch (e) {
    assert.match(e.message, /must be/, label);
    assert.ok(!e.message.includes(SECRET), `${label} refusal echoed the seed`);
    assert.ok(!e.message.includes("FORGED"), `${label} refusal echoed ANSI junk`);
  }
};
const statePath = () =>
  join(mkdtempSync(join(tmpdir(), "tollgate-container-")), "state.json");

test("planNotifications: junk events container/elements refuse named; honest kinds exact", () => {
  for (const bad of [SECRET, EVIL, "abc", 42, true, { 0: ev(), length: 1 }])
    noEcho(() => plan({ events: bad }), "events container");
  for (const bad of [[null], [undefined], [SECRET], [42], [true], [[ev()]]])
    noEcho(() => plan({ events: bad }), "events element");
  noEcho(() => plan({
    events: Array.from({ length: 100001 }, (_, i) => ev(i + 1)) }),
    "events oversize");
  // Honest: null/undefined mean none, non-approval kinds filter out,
  // approval events notify exactly as before.
  assert.deepEqual(plan({ events: null }).notifications, []);
  assert.deepEqual(plan({ events: undefined }).notifications, []);
  const r = plan({ events: [{ kind: "spend", id: 1 }, ev(7), { kind: "denied" }] });
  assert.equal(r.notifications.length, 1);
  assert.equal(r.notifications[0].requestId, 7);
  assert.equal(r.notifications[0].message,
    `Approval needed: request #7 wants 2 XLM to ${MERCHANT} from vault ${VAULT}` +
    ` (expires at ledger 17380). Approve or reject it before it expires.`);
});

test("planNotifications: junk pending container/elements refuse named; honest queue exact", () => {
  for (const bad of [SECRET, EVIL, "abc", 42, true, { 0: pend(), length: 1 }])
    noEcho(() => plan({ pending: bad }), "pending container");
  for (const bad of [[null], [undefined], [SECRET], [42], [true], [[pend()]]])
    noEcho(() => plan({ pending: bad }), "pending element");
  noEcho(() => plan({
    pending: Array.from({ length: 100001 }, (_, i) => pend(i + 1)) }),
    "pending oversize");
  assert.deepEqual(plan({ pending: null }).notifications, []);
  const r = plan({ pending: [pend(7), pend(7)] }); // dup ids still dedupe
  assert.equal(r.notifications.length, 1);
  assert.equal(r.notifications[0].source, "pending");
});

test("planNotifications: junk vaultState/seen/seeded refuse named; honest dedupe exact", () => {
  for (const bad of [SECRET, EVIL, 42, true, []])
    noEcho(() => plan({ vaultState: bad }), "vaultState");
  for (const bad of ["requested:7", 42, true, {},
    [null], [7], [SECRET], [EVIL], [{}], [7n], ["bogus"], ["requested:"],
    ["requested:07"], ["requested:-1"], ["requested: 7"], ["requested:7x"],
    ["expiring:9007199254740993"], ["x".repeat(1000)]])
    noEcho(() => plan({ vaultState: { seen: bad, seeded: true } }), "seen");
  noEcho(() => plan({ vaultState: {
    seen: Array.from({ length: 10001 }, (_, i) => `requested:${i}`),
    seeded: true } }), "seen oversize");
  for (const bad of ["yes", 1, 0, null, []])
    noEcho(() => plan({ vaultState: { seen: [], seeded: bad } }), "seeded");
  // Honest: absent state seeds, absent seen/seeded default, a real
  // dedupe key suppresses exactly its own event and no other.
  assert.deepEqual(plan({ events: [ev(7)], vaultState: null }).markSeen,
    ["requested:7"]);
  assert.deepEqual(plan({ events: [ev(7)], vaultState: {} }).markSeen,
    ["requested:7"]);
  const r = plan({ events: [ev(7), ev(8)],
    vaultState: { seen: ["requested:7", "expiring:7"], seeded: true } });
  assert.deepEqual(r.notifications.map((n) => n.requestId), [8]);
});

test("runOnce: malformed fetchPending result degrades to events-only, state saved, no re-send", async () => {
  for (const bad of [null, SECRET, 42, { 0: pend(), length: 1 }, [null], [SECRET]]) {
    const path = statePath();
    writeFileSync(path, JSON.stringify(
      { version: 1, vaults: { [VAULT]: seeded } }));
    const lines = [], errs = [];
    const opts = {
      vault: VAULT, sourceAccount: OWNER, statePath: path,
      fetchEvents: async () => [ev(7)],
      fetchPending: async () => bad,
      log: (l) => lines.push(l), errLog: (l) => errs.push(l),
    };
    const r = await runOnce(opts);
    assert.equal(r.notified, 1, "honest event still notified");
    assert.equal(r.vaultFailures, 0);
    assert.equal(r.pending, 0);
    assert.match(r.pendingError, /must be/);
    const blob = JSON.stringify(r) + lines.join() + errs.join()
      + readFileSync(path, "utf8");
    assert.ok(!blob.includes(SECRET), "seed leaked");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).vaults[VAULT].seen,
      ["requested:7"]);
    const again = await runOnce(opts); // dedupe persisted: no duplicate
    assert.equal(again.notified, 0);
  }
});

test("runOnce: fetchPending/fetchEvents throw text sanitized in errors and log", async () => {
  const path = statePath();
  writeFileSync(path, JSON.stringify({ version: 1, vaults: { [VAULT]: seeded } }));
  const errs = [];
  const r = await runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: async () => [ev(7)],
    fetchPending: async () => {
      throw new Error(`rpc ${SECRET} ${EVIL} https://x.test/?key=abc`); },
    log: () => {}, errLog: (l) => errs.push(l),
  });
  assert.equal(r.notified, 1);
  assert.ok(!r.pendingError.includes(SECRET));
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(r.pendingError));
  assert.ok(!r.pendingError.includes("key=abc"));
  assert.ok(!errs.join().includes(SECRET));
  // Non-Error throw: still a named, sanitized pendingError, not null.
  const r2 = await runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: async () => [],
    fetchPending: async () => { throw SECRET; },
    log: () => {}, errLog: () => {},
  });
  assert.equal(typeof r2.pendingError, "string");
  assert.ok(!r2.pendingError.includes(SECRET));
  // Event fetch throw: vault isolated, error sanitized everywhere.
  const errs3 = [];
  const r3 = await runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: async () => { throw new Error(`down ${SECRET} ${EVIL}`); },
    fetchPending: async () => [],
    log: () => {}, errLog: (l) => errs3.push(l),
  });
  assert.equal(r3.vaultFailures, 1);
  assert.match(r3.vaultErrors[0].error, /down/);
  assert.ok(!r3.vaultErrors[0].error.includes(SECRET));
  assert.ok(!errs3.join().includes(SECRET));
  assert.ok(!errs3.join().includes("\u001b"));
});

test("loadState: junk seen keys refuse named without echo; honest state exact", async () => {
  for (const seen of [[SECRET], [EVIL], ["bogus"], ["requested:07"],
    ["x".repeat(100000)],
    Array.from({ length: 10001 }, (_, i) => `requested:${i}`)]) {
    const path = statePath();
    writeFileSync(path, JSON.stringify(
      { version: 1, vaults: { [VAULT]: { seen, seeded: true } } }));
    try { loadState(path); assert.fail("accepted junk seen"); }
    catch (e) {
      assert.match(e.message, /unknown format/);
      assert.ok(!e.message.includes(SECRET));
      assert.ok(!e.message.includes("FORGED"));
    }
  }
  const path = statePath();
  const honest = { version: 1, vaults: { [VAULT]: {
    seen: ["requested:7", "expiring:7", "expired:8", "approved:9",
      "rejected:10"], seeded: true, cursorLedger: 42 } } };
  writeFileSync(path, JSON.stringify(honest));
  assert.deepEqual(loadState(path), honest);
  // A seed in seen refuses before any delivery, not after.
  writeFileSync(path, JSON.stringify(
    { version: 1, vaults: { [VAULT]: { seen: [SECRET], seeded: true } } }));
  const lines = [];
  await assert.rejects(runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: async () => [ev(7)], fetchPending: async () => [],
    log: (l) => lines.push(l), errLog: () => {},
  }), /unknown format/);
  assert.deepEqual(lines, []);
});
