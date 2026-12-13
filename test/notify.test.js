import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseArgs, buildNotification, planNotifications,
  deliverWebhook, runOnce, loadState,
} from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const OWNER = "GCCL2Q5OUO3EEWLTYI3DZNJNWEFMAAGN46RPDLDVPN34Z4W2YNNTUCLC";

const statePath = () => join(mkdtempSync(join(tmpdir(), "tollgate-notify-")), "state.json");
const requested = (id, ledger = 100 + id) => ({
  kind: "approval", action: "requested", contractId: VAULT, to: MERCHANT,
  id, amount: 20000000n, expiresLedger: ledger + 17280, ledger,
  txHash: "ab".repeat(32), at: "2026-12-14T00:00:00Z",
});
const pendingReq = (id) => ({
  id, to: MERCHANT, amountStroops: 20000000n, amountXlm: "2",
  requestedLedger: 100 + id, expiresLedger: 100 + id + 17280,
});

// Fake chain: mutable event/pending lists, counts polls.
function fakeChain(events = [], pending = []) {
  const chain = { events, pending, polls: 0 };
  chain.fetchEvents = async () => { chain.polls++; return chain.events; };
  chain.fetchPending = async () => chain.pending;
  return chain;
}
const run = (chain, path, extra = {}) => {
  const lines = [], errs = [];
  return runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: chain.fetchEvents, fetchPending: chain.fetchPending,
    log: (l) => lines.push(JSON.parse(l)),
    errLog: (l) => errs.push(JSON.parse(l)),
    ...extra,
  }).then((r) => ({ ...r, lines, errs }));
};

test("parseArgs: --once, env defaults, flags override, junk rejected", () => {
  const env = { TOLLGATE_VAULT: VAULT, TOLLGATE_NOTIFY_WEBHOOK: "https://example.test/hook" };
  const o = parseArgs(["--once", "--interval", "30"], env);
  assert.equal(o.once, true);
  assert.equal(o.intervalSec, 30);
  assert.equal(o.vault, VAULT);
  assert.equal(o.webhookUrl, "https://example.test/hook");
  assert.match(o.statePath, /\.tollgate/); // default lives outside the repo
  const o2 = parseArgs(["--vault", "CX", "--state", "/tmp/s.json", "--notify-history"], env);
  assert.equal(o2.vault, "CX");
  assert.equal(o2.statePath, "/tmp/s.json");
  assert.equal(o2.notifyHistory, true);
  assert.equal(o2.once, false);
  assert.throws(() => parseArgs(["--nope"], env), /unknown argument/);
  assert.throws(() => parseArgs(["--interval", "0"], env), /positive/);
  assert.throws(() => parseArgs(["--vault"], env), /needs a value/);
});

test("notification carries vault, id, amount, merchant, expiry, owner commands", () => {
  const n = buildNotification({
    vault: VAULT, action: "requested", id: 7, to: MERCHANT,
    amount: 20000000n, expiresLedger: 999, ledger: 100,
    txHash: "cd".repeat(32), at: null, source: "event",
  });
  assert.equal(n.vault, VAULT);
  assert.equal(n.requestId, 7);
  assert.equal(n.amountStroops, "20000000");
  assert.equal(n.amountXlm, "2");
  assert.equal(n.merchant, MERCHANT);
  assert.equal(n.expiresLedger, 999);
  assert.match(n.approveHint, /approve_spend --id 7/);
  assert.match(n.rejectHint, /reject_spend --id 7/);
  assert.match(n.approveHint, new RegExp(VAULT));
  assert.match(n.message, /Approval needed/);
  // JSON-serializable as-is (no BigInt leaks into JSON lines/webhook).
  assert.equal(JSON.parse(JSON.stringify(n)).amountXlm, "2");
});

test("first run seeds history silently but still notifies live pending", async () => {
  const path = statePath();
  const chain = fakeChain(
    [requested(1), { ...requested(1), action: "approved", expiresLedger: null }],
    [pendingReq(2)],
  );
  const r = await run(chain, path);
  assert.equal(r.seededNow, true);
  assert.equal(r.notified, 1); // only the still-pending #2
  assert.equal(r.lines[0].requestId, 2);
  assert.equal(r.lines[0].source, "pending");
  assert.equal(loadState(path).vaults[VAULT].seeded, true);
});

test("--notify-history replays the backlog on first run", async () => {
  const path = statePath();
  const chain = fakeChain([requested(1), requested(2)], []);
  const r = await run(chain, path, { notifyHistory: true });
  assert.equal(r.notified, 2);
  assert.deepEqual(r.lines.map((n) => n.requestId), [1, 2]);
});

test("dedupe: restart with same state file never re-notifies", async () => {
  const path = statePath();
  const chain = fakeChain([], []);
  await run(chain, path); // seed
  chain.events = [requested(3)];
  chain.pending = [pendingReq(3)]; // same request via both sources: once
  const first = await run(chain, path);
  assert.equal(first.notified, 1);
  assert.equal(first.lines[0].source, "event");
  const second = await run(chain, path); // "restart": fresh runOnce, same file
  assert.equal(second.notified, 0);
  assert.equal(second.lines.length, 0);
  // Resolution is a new event and notifies exactly once too.
  chain.events = [requested(3), { ...requested(3), action: "rejected", expiresLedger: null }];
  chain.pending = [];
  const third = await run(chain, path);
  assert.equal(third.notified, 1);
  assert.equal(third.lines[0].event, "rejected");
  assert.equal((await run(chain, path)).notified, 0);
});

test("--once logic: exactly one poll per runOnce call", async () => {
  const path = statePath();
  const chain = fakeChain([requested(1)], [pendingReq(1)]);
  await run(chain, path);
  assert.equal(chain.polls, 1);
});

test("webhook success: POSTs the notification JSON once", async () => {
  const path = statePath();
  const chain = fakeChain([], []);
  await run(chain, path); // seed
  chain.events = [requested(4)];
  const posts = [];
  const fetchFn = async (url, init) => {
    posts.push({ url, init });
    return { ok: true, status: 200, text: async () => "" };
  };
  const r = await run(chain, path, {
    webhookUrl: "https://example.test/hook", fetchFn, webhookDelayMs: 1,
  });
  assert.equal(r.notified, 1);
  assert.equal(r.failures, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://example.test/hook");
  assert.equal(posts[0].init.method, "POST");
  const body = JSON.parse(posts[0].init.body);
  assert.equal(body.requestId, 4);
  assert.equal(body.amountXlm, "2");
  assert.match(body.approveHint, /approve_spend/);
});

test("webhook failure retries, reports, and leaves the event unseen", async () => {
  const path = statePath();
  const chain = fakeChain([], []);
  await run(chain, path); // seed
  chain.events = [requested(5)];
  let attempts = 0;
  const failing = async () => {
    attempts++;
    return { ok: false, status: 503, text: async () => "down" };
  };
  const r = await run(chain, path, {
    webhookUrl: "https://example.test/hook", fetchFn: failing,
    webhookRetries: 3, webhookDelayMs: 1,
  });
  assert.equal(attempts, 3); // retried, not one-and-done
  assert.equal(r.notified, 0);
  assert.equal(r.failures, 1);
  assert.ok(r.errs.some((e) => e.type === "tollgate.notify.error" && /503/.test(e.error)));
  assert.ok(!loadState(path).vaults[VAULT].seen.includes("requested:5"));
  // Next poll with a healthy webhook delivers it (at-least-once).
  const ok = async () => ({ ok: true, status: 204, text: async () => "" });
  const r2 = await run(chain, path, {
    webhookUrl: "https://example.test/hook", fetchFn: ok, webhookDelayMs: 1,
  });
  assert.equal(r2.notified, 1);
  assert.ok(loadState(path).vaults[VAULT].seen.includes("requested:5"));
});

test("deliverWebhook throws after exhausting retries on network errors", async () => {
  let attempts = 0;
  await assert.rejects(
    deliverWebhook("https://example.test/hook", { x: 1 }, {
      fetchFn: async () => { attempts++; throw new Error("ECONNREFUSED"); },
      retries: 2, delayMs: 1,
    }),
    /after 2 attempts: ECONNREFUSED/,
  );
  assert.equal(attempts, 2);
});

test("pending-only request (event aged out) still notifies", () => {
  const { notifications } = planNotifications({
    vault: VAULT, events: [], pending: [pendingReq(9)],
    vaultState: { seen: [], seeded: true },
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].source, "pending");
  assert.equal(notifications[0].expiresLedger, pendingReq(9).expiresLedger);
});

test("unreadable pending queue warns but events still notify", async () => {
  const path = statePath();
  const chain = fakeChain([], []);
  await run(chain, path); // seed
  chain.events = [requested(6)];
  const lines = [], errs = [];
  const r = await runOnce({
    vault: VAULT, sourceAccount: OWNER, statePath: path,
    fetchEvents: chain.fetchEvents,
    fetchPending: async () => { throw new Error("no get_pending method"); },
    log: (l) => lines.push(JSON.parse(l)),
    errLog: (l) => errs.push(JSON.parse(l)),
  });
  assert.equal(r.notified, 1);
  assert.ok(errs.some((e) => e.type === "tollgate.notify.warning"));
});

test("corrupt state file fails loudly instead of re-notifying everything", async () => {
  const path = statePath();
  writeFileSync(path, "{not json");
  await assert.rejects(run(fakeChain([], []), path), /unreadable/);
  assert.equal(readFileSync(path, "utf8"), "{not json"); // untouched
});
