// Notify/keeper direct-feed trust: the field/container faces were
// sealed, but hand-built fleet/vaultState/pending/events and keeper
// reports still had residual shape holes (2026-12-25 probe):
// throwing getters threw the seed itself out of planNotifications,
// array holes crashed pending unnamed / silently vanished from
// events+seen, an unknown event kind was silently dropped (a typo'd
// approval kind never notified), notifyHistory:"yes" replayed the
// backlog, duplicate pending ids silently kept the first amount,
// saveState persisted a seed key/seen verbatim, runOnce passed a
// seed sourceAccount/lookbackLedgers to its fetchers and crashed
// unnamed on a string vaults, runKeeper maintained a duplicate
// vault twice (double fee), read summary.healthy:"yes" as healthy
// and let a hand-built report override the JSON line's type/mode
// with a seed, ttlReportJson spread every report/entry field raw
// (seed/credentialed URL/ANSI) and recursed forever on a cycle, and
// assessTtl/summarizeTtl echoed a seed kind/label/status in errors
// and summarized a string remainingLedgers as healthy. Entry
// snapshot + the existing echoArg/sanitizeErrorText/checkStrKey
// recipes now seal both boundaries; honest paths byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  planNotifications, buildNotification, formatWebhookPayload,
  runOnce, saveState, loadState,
} from "../src/notify.js";
import { runKeeper } from "../src/ttl-keeper.js";
import { assessTtl, summarizeTtl, ttlReportJson } from "../src/ttl.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = "\x1b[2K\rFORGED ok\nnext\x07\u202eevil";
const CRED = "https://user:p4ssw0rd@example.test/x";
const ev = (over = {}) => ({
  kind: "approval", action: "requested", contractId: VAULT, to: MERCHANT,
  id: 7, amount: 20000000n, expiresLedger: 17380, ledger: 100,
  txHash: "ab".repeat(32), at: "2026-12-14T00:00:00Z", ...over,
});
const pend = (over = {}) => ({
  id: 7, to: MERCHANT, amountStroops: 20000000n,
  requestedLedger: 100, expiresLedger: 17380, ...over,
});
const seeded = { seen: [], seeded: true };
const plan = (over = {}) => planNotifications({
  vault: VAULT, events: [], pending: [], vaultState: seeded, ...over });
const getter = (obj, key) => {
  Object.defineProperty(obj, key, {
    enumerable: true, get() { throw new Error(SECRET); } });
  return obj;
};
const clean = (s, label) => {
  assert.ok(!String(s).includes(SECRET), `${label}: seed echoed`);
  assert.ok(!String(s).includes("p4ssw0rd"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(String(s)), `${label}: ANSI/bidi echoed`);
};
const refuses = (fn, label) => {
  try { fn(); assert.fail(`accepted junk ${label}`); }
  catch (e) { assert.match(e.message, /must be/, label); clean(e.message, label); }
};
const tmpState = () =>
  join(mkdtempSync(join(tmpdir(), "tollgate-nk-")), "state.json");

test("planNotifications: holes/unknown kind/getters/notifyHistory/dup pending refuse; honest exact", () => {
  refuses(() => planNotifications(null), "null arg");
  refuses(() => plan({ events: [,] }), "events hole");
  refuses(() => plan({ pending: [,] }), "pending hole");
  refuses(() => plan({ vaultState: { seen: [,], seeded: true } }), "seen hole");
  refuses(() => plan({ events: [ev({ kind: SECRET })] }), "seed kind");
  refuses(() => plan({ events: [ev({ kind: "mint" })] }), "unknown kind");
  refuses(() => plan({ events: [getter(ev(), "kind")] }), "kind getter");
  refuses(() => plan({ events: [getter(ev(), "amount")] }), "amount getter");
  refuses(() => plan({ pending: [getter(pend(), "id")] }), "pending getter");
  refuses(() => plan({ vaultState: getter({ seeded: true }, "seen") }),
    "vaultState getter");
  refuses(() => plan({ events: [ev()], vaultState: { seen: [], seeded: false },
    notifyHistory: "yes" }), "notifyHistory yes");
  refuses(() => plan({ pending: [pend(), pend({ amountStroops: 999n })] }),
    "duplicate pending id");
  // Honest: non-approval indexer kinds are context, approval notifies,
  // seeding markSeen is deduped.
  const r = plan({ events: [{ kind: "spend" }, { kind: "owner" },
    { kind: "denied" }, { kind: "revoked" }, ev()] });
  assert.equal(r.notifications.length, 1);
  assert.equal(r.notifications[0].amountStroops, "20000000");
  const s = plan({ events: [ev(), ev()],
    vaultState: { seen: [], seeded: false } });
  assert.deepEqual(s.markSeen, ["requested:7"]);
  assert.equal(plan({ pending: [pend()] }).notifications.length, 1);
});

test("build/format: null and vaultless non-JSON refuse named; generic JSON unchanged", () => {
  refuses(() => buildNotification(null), "build null");
  refuses(() => formatWebhookPayload(null, "slack"), "format null slack");
  refuses(() => formatWebhookPayload(
    { message: SECRET, event: "requested", requestId: 1 }, "slack"),
    "vaultless slack");
  refuses(() => formatWebhookPayload(
    { message: EVIL, event: "requested", requestId: 1 }, "discord"),
    "vaultless discord");
  const generic = { x: 1 };
  assert.deepEqual(formatWebhookPayload(generic, "json"), generic); // snapshot, not identity (2026-12-26)
  assert.equal(JSON.stringify(formatWebhookPayload(generic, "json")), JSON.stringify(generic));
  const n = buildNotification({ vault: VAULT, action: "requested", id: 7,
    to: MERCHANT, amount: 20000000n, expiresLedger: 17380, ledger: 100,
    txHash: "ab".repeat(32), at: "2026-12-14T00:00:00Z", source: "event" });
  assert.match(formatWebhookPayload(n, "slack").text, /Approval needed/);
});

test("saveState/loadState: seed keys/seen/extra fields refuse; honest bytes exact", () => {
  const p = tmpState();
  const honest = { version: 1, vaults: { [VAULT]: {
    seeded: true, seen: ["requested:7"], cursorLedger: 100,
    updatedAt: "2026-12-14T00:00:00.000Z" } } };
  saveState(p, honest);
  assert.equal(readFileSync(p, "utf8"),
    JSON.stringify(honest, null, 2) + "\n");
  assert.deepEqual(loadState(p), honest);
  for (const bad of [
    { version: 1, vaults: { [SECRET]: { seen: [] } } },
    { version: 1, vaults: { [VAULT]: { seen: [SECRET] } } },
    { version: 1, vaults: { [VAULT]: { seen: [], note: SECRET } } },
    { version: 1, vaults: {}, note: SECRET },
    { version: 1, vaults: { [VAULT]: { seen: [,] } } },
    null, "x", { version: 2, vaults: {} },
  ]) refuses(() => saveState(tmpState(), bad), "saveState junk");
  const p2 = tmpState();
  writeFileSync(p2, JSON.stringify(
    { version: 1, vaults: { [VAULT]: { seen: [], note: SECRET } } }));
  assert.throws(() => loadState(p2),
    (e) => /unknown format/.test(e.message) && !e.message.includes(SECRET));
});

test("runOnce: junk options refuse before fetch/state; hole events isolate named", async () => {
  const base = () => ({ vaults: [VAULT], statePath: tmpState(),
    fetchEvents: async () => [], fetchPending: async () => [],
    log: () => {}, errLog: () => {} });
  for (const over of [
    { vaults: SECRET }, { vaults: [VAULT, 42] },
    { sourceAccount: SECRET }, { sourceAccount: EVIL },
    { lookbackLedgers: SECRET }, { lookbackLedgers: 0 },
    { lookbackLedgers: 1.5 }, { notifyHistory: "yes" },
    { log: SECRET }, { errLog: 42 }, { fetchEvents: SECRET },
    { fetchPending: null }, { webhookRetries: 0 },
    { webhookDelayMs: -1 }, { expiryReminderLedgers: SECRET },
    { statePath: 42 }, { statePath: "  " },
  ]) {
    const o = { ...base(), ...over };
    let fetched = false;
    if (!("fetchEvents" in over)) {
      const orig = o.fetchEvents;
      o.fetchEvents = async (...a) => { fetched = true; return orig(...a); };
    }
    await assert.rejects(() => runOnce(o),
      (e) => /must be|no state path/.test(e.message)
        && !e.message.includes(SECRET));
    assert.equal(fetched, false);
    if (typeof o.statePath === "string" && o.statePath.trim())
      assert.equal(existsSync(o.statePath), false);
  }
  // Hole in fetched events: vault-isolated named failure, no seed.
  const lines = [];
  const r = await runOnce({ ...base(),
    fetchEvents: async () => [,], errLog: (l) => lines.push(l) });
  assert.equal(r.vaultFailures, 1);
  assert.match(r.vaultErrors[0].error, /malformed events/);
  clean(lines.join(""), "hole log");
  const ok = await runOnce({ ...base(), sourceAccount: MERCHANT,
    notifyHistory: true, fetchEvents: async () => [ev()] });
  assert.equal(ok.notified, 1);
});

test("runKeeper: dup vault once, junk options refuse, healthy/type/mode cannot be forged", async () => {
  let calls = 0; const lines = [];
  const k = await runKeeper({ vaults: [VAULT, VAULT], check: false,
    signerKeypair: {}, thresholdLedgers: 100, extendToLedgers: 200,
    maintainImpl: async () => { calls++; return { healthy: true, entries: [] }; },
    log: (l) => lines.push(l) });
  assert.equal(calls, 1);
  assert.equal(k.healthy, true);
  assert.equal(JSON.parse(lines[0]).mode, "maintain");
  for (const over of [
    { vaults: null }, { vaults: SECRET }, { check: "yes" },
    { thresholdLedgers: SECRET }, { extendToLedgers: CRED },
    { thresholdLedgers: 200, extendToLedgers: 100 }, { log: SECRET },
  ]) {
    await assert.rejects(() => runKeeper({ vaults: [VAULT], check: true,
      thresholdLedgers: 100, extendToLedgers: 200,
      checkImpl: async () => ({ summary: { healthy: true }, entries: [] }),
      log: () => {}, ...over }),
      (e) => /must be|must exceed|no vault/.test(e.message)
        && !e.message.includes(SECRET) && !e.message.includes("p4ssw0rd"));
  }
  // summary.healthy:"yes" + forged type/mode/label: not healthy,
  // line identity is the keeper's own, nothing raw rides.
  const lines2 = [];
  const k2 = await runKeeper({ vaults: [VAULT], check: true,
    thresholdLedgers: 100, extendToLedgers: 200,
    checkImpl: async () => ({ summary: { healthy: "yes" },
      type: SECRET, mode: SECRET,
      entries: [{ kind: "instance", label: SECRET, status: "ok",
        liveUntilLedgerSeq: 1000, remainingLedgers: 900 }] }),
    log: (l) => lines2.push(l) });
  assert.equal(k2.healthy, false);
  clean(lines2.join(""), "forged report line");
  const line = JSON.parse(lines2[0]);
  assert.ok(line.type === "tollgate.ttl" || line.type === "tollgate.ttl.error");
  if (line.type === "tollgate.ttl") assert.equal(line.mode, "check");
});

test("ttlReportJson: known fields only, labels/errors sanitized, cycle/null refuse; honest exact", () => {
  refuses(() => ttlReportJson(null), "null report");
  const cyc = { entries: [] }; cyc.before = cyc;
  refuses(() => ttlReportJson(cyc), "cycle");
  const out = ttlReportJson({
    contractId: VAULT, latestLedger: 100, thresholdLedgers: 10,
    extendToLedgers: 20, note: SECRET,
    discovered: { merchants: [MERCHANT], token: null, problems: [SECRET] },
    discoveryProblems: [CRED], entryProblems: [EVIL],
    entries: [{ kind: "instance", label: `contract instance ${SECRET}`,
      liveUntilLedgerSeq: 1000, remainingLedgers: 900, status: "ok",
      ledgerKey: { x: 1 }, note: SECRET }],
    summary: { ok: 1, due: 0, absent: 0, archivedOrAbsent: 0, malformed: 0,
      minRemainingLedgers: 900, healthy: true, note: SECRET },
  });
  clean(JSON.stringify(out), "ttlReportJson");
  assert.ok(!("note" in out) && !("ledgerKey" in out.entries[0]));
  const honest = { contractId: VAULT, entries: [], summary: { healthy: true } };
  assert.deepEqual(ttlReportJson(honest), honest);
  refuses(() => ttlReportJson({ entries: [,] }), "entries hole");
  refuses(() => ttlReportJson({ entries: [{ kind: SECRET, label: "x",
    status: "ok" }] }), "entry kind seed");
  refuses(() => ttlReportJson(getter({ entries: [] }, "summary")),
    "report getter");
});

test("assessTtl/summarizeTtl: containers/kind/label/status/remaining sealed; honest exact", () => {
  const opts = { latestLedger: 100, thresholdLedgers: 10 };
  refuses(() => assessTtl(null, opts), "assess null");
  refuses(() => assessTtl([,], opts), "assess hole");
  refuses(() => assessTtl([{ kind: SECRET, label: "x",
    liveUntilLedgerSeq: null }], opts), "assess kind seed");
  refuses(() => assessTtl([{ kind: "instance", label: SECRET,
    liveUntilLedgerSeq: "x" }], opts), "assess label seed");
  refuses(() => summarizeTtl(null), "summarize null");
  refuses(() => summarizeTtl([,]), "summarize hole");
  refuses(() => summarizeTtl([{ status: SECRET, remainingLedgers: 1 }]),
    "summarize status seed");
  refuses(() => summarizeTtl([{ status: "ok", remainingLedgers: SECRET }]),
    "summarize remaining seed");
  const a = assessTtl([
    { kind: "instance", label: "contract instance",
      liveUntilLedgerSeq: 1000, note: SECRET },
    { kind: "merchantCap", label: `merchant cap ${MERCHANT}`,
      merchant: MERCHANT, liveUntilLedgerSeq: null },
  ], opts);
  clean(JSON.stringify(a), "assess honest");
  assert.deepEqual(a.map((e) => e.status), ["ok", "absent"]);
  const s = summarizeTtl(a);
  assert.equal(s.healthy, true);
  assert.equal(s.minRemainingLedgers, 900);
});
