import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseArgs, buildNotification, planNotifications,
  deliverWebhook, runOnce, loadState,
  detectWebhookFormat, formatWebhookPayload,
} from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const VAULT_B = "CAAZAUZRS42KPUHXAULEIPKTSAIIGE2ISZRVKJVEKND5VWL2QQAZ6DO3";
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

// ---- multi-vault + webhook formats -----------------------------------

test("parseArgs: --vault repeats and comma-separates, env list, dedupe", () => {
  const o = parseArgs(["--vault", VAULT, "--vault", `${VAULT_B},${VAULT}`], {});
  assert.deepEqual(o.vaults, [VAULT, VAULT_B]); // duplicate dropped
  assert.equal(o.vault, VAULT); // legacy single-vault field = first id
  const env = { TOLLGATE_VAULT: `${VAULT}, ${VAULT_B}` };
  assert.deepEqual(parseArgs([], env).vaults, [VAULT, VAULT_B]);
  // First --vault replaces the env list, it does not append to it.
  assert.deepEqual(parseArgs(["--vault", VAULT_B], env).vaults, [VAULT_B]);
  assert.deepEqual(parseArgs([], {}).vaults, []);
  assert.equal(parseArgs([], {}).vault, null);
});

test("parseArgs: webhook format from env/flag, junk rejected", () => {
  assert.equal(parseArgs([], { TOLLGATE_NOTIFY_FORMAT: "slack" }).webhookFormat, "slack");
  assert.equal(
    parseArgs(["--webhook-format", "discord"], { TOLLGATE_NOTIFY_FORMAT: "slack" }).webhookFormat,
    "discord");
  assert.equal(parseArgs([], {}).webhookFormat, null);
  assert.throws(() => parseArgs(["--webhook-format", "teams"], {}), /slack\|discord\|json/);
  assert.throws(() => parseArgs([], { TOLLGATE_NOTIFY_FORMAT: "teams" }), /slack\|discord\|json/);
});

test("detectWebhookFormat: Slack/Discord URLs, generic fallback, override wins", () => {
  assert.equal(detectWebhookFormat("https://hooks.slack.com/services/T0/B0/xyz"), "slack");
  assert.equal(detectWebhookFormat("https://discord.com/api/webhooks/123/abc"), "discord");
  assert.equal(detectWebhookFormat("https://discordapp.com/api/webhooks/123/abc"), "discord");
  assert.equal(detectWebhookFormat("https://example.test/hook"), "json");
  assert.equal(detectWebhookFormat("https://discord.com/channels/1"), "json"); // not a webhook
  assert.equal(detectWebhookFormat("not a url"), "json");
  assert.equal(detectWebhookFormat("https://hooks.slack.com/services/T0/B0/xyz", "json"), "json");
  assert.equal(detectWebhookFormat("https://example.test/hook", "slack"), "slack");
  assert.throws(() => detectWebhookFormat("https://example.test/hook", "teams"), /slack\|discord\|json/);
});

const sampleNotification = () => buildNotification({
  vault: VAULT, action: "requested", id: 7, to: MERCHANT,
  amount: 20000000n, expiresLedger: 999, ledger: 100,
  txHash: "cd".repeat(32), at: null, source: "event",
});

test("Slack payload: text + blocks carry every key field and both commands", () => {
  const p = formatWebhookPayload(sampleNotification(), "slack");
  for (const needle of [VAULT, "#7", "2 XLM", MERCHANT, "999", "cd".repeat(32),
    "approve_spend --id 7", "reject_spend --id 7"]) {
    assert.ok(p.text.includes(needle), `slack text missing ${needle}`);
    assert.ok(JSON.stringify(p.blocks).includes(needle), `slack blocks missing ${needle}`);
  }
  assert.equal(p.blocks[0].type, "header");
  assert.match(p.blocks[0].text.text, /approval needed: request #7/);
  assert.ok(p.blocks[1].fields.some((f) => f.text.includes(VAULT)));
});

test("Discord payload: content + embed fields carry every key field and both commands", () => {
  const p = formatWebhookPayload(sampleNotification(), "discord");
  assert.match(p.content, /Approval needed: request #7/);
  assert.equal(p.embeds.length, 1);
  const embed = p.embeds[0];
  assert.match(embed.title, /approval needed: request #7/);
  const flat = JSON.stringify(embed);
  for (const needle of [VAULT, "#7", "2 XLM", MERCHANT, "999", "cd".repeat(32),
    "approve_spend --id 7", "reject_spend --id 7"]) {
    assert.ok(flat.includes(needle), `discord embed missing ${needle}`);
  }
  assert.ok(embed.fields.some((f) => f.name === "Vault" && f.value === VAULT));
  assert.ok(embed.fields.some((f) => f.name === "Merchant" && f.value === MERCHANT));
});

test("generic payload is the notification unchanged; resolved events still get commands", () => {
  const n = sampleNotification();
  assert.equal(formatWebhookPayload(n, "json"), n);
  const resolved = buildNotification({
    vault: VAULT, action: "rejected", id: 7, to: MERCHANT,
    amount: 20000000n, expiresLedger: null, ledger: 101,
    txHash: "ef".repeat(32), at: null, source: "event",
  });
  assert.equal(resolved.approveHint, undefined); // JSON form omits them
  assert.match(formatWebhookPayload(resolved, "slack").text, /approve_spend --id 7/);
  assert.match(JSON.stringify(formatWebhookPayload(resolved, "discord")), /reject_spend --id 7/);
  assert.throws(() => formatWebhookPayload(n, "teams"), /slack\|discord\|json/);
});

test("deliverWebhook picks shape from URL and honors explicit override", async () => {
  const posts = [];
  const fetchFn = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => "" };
  };
  const n = sampleNotification();
  const slack = await deliverWebhook("https://hooks.slack.com/services/T0/B0/xyz", n, { fetchFn });
  assert.equal(slack.format, "slack");
  assert.ok(posts[0].body.blocks && posts[0].body.text);
  const discord = await deliverWebhook("https://discord.com/api/webhooks/1/abc", n, { fetchFn });
  assert.equal(discord.format, "discord");
  assert.ok(posts[1].body.embeds && posts[1].body.content);
  // Override beats detection in both directions.
  const forcedJson = await deliverWebhook(
    "https://hooks.slack.com/services/T0/B0/xyz", n, { fetchFn, webhookFormat: "json" });
  assert.equal(forcedJson.format, "json");
  assert.equal(posts[2].body.requestId, 7);
  assert.equal(posts[2].body.blocks, undefined);
  const forcedSlack = await deliverWebhook(
    "https://127.0.0.1:9/hook", n, { fetchFn, webhookFormat: "slack" });
  assert.equal(forcedSlack.format, "slack");
  assert.ok(posts[3].body.blocks);
});

// Fake two-vault chain: events/pending keyed by vault id.
function fakeFleet() {
  const fleet = {
    events: { [VAULT]: [], [VAULT_B]: [] },
    pending: { [VAULT]: [], [VAULT_B]: [] },
    failEvents: new Set(),
  };
  fleet.fetchEvents = async ([id]) => {
    if (fleet.failEvents.has(id)) throw new Error(`RPC down for ${id}`);
    return fleet.events[id] ?? [];
  };
  fleet.fetchPending = async ({ contractId }) => fleet.pending[contractId] ?? [];
  return fleet;
}
const runFleet = (fleet, path, extra = {}) => {
  const lines = [], errs = [];
  return runOnce({
    vaults: [VAULT, VAULT_B], sourceAccount: OWNER, statePath: path,
    fetchEvents: fleet.fetchEvents, fetchPending: fleet.fetchPending,
    log: (l) => lines.push(JSON.parse(l)),
    errLog: (l) => errs.push(JSON.parse(l)),
    ...extra,
  }).then((r) => ({ ...r, lines, errs }));
};

test("multi-vault: independent baselines and dedupe (same request id on both)", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  fleet.events[VAULT] = [requested(1)]; // history on A only
  const first = await runFleet(fleet, path);
  assert.equal(first.notified, 0); // A seeds silently, B empty
  assert.equal(first.vaultFailures, 0);
  assert.deepEqual(first.vaults, [VAULT, VAULT_B]);
  let state = loadState(path);
  assert.equal(state.vaults[VAULT].seeded, true);
  assert.equal(state.vaults[VAULT_B].seeded, true);
  assert.deepEqual(state.vaults[VAULT].seen, ["requested:1"]);
  assert.deepEqual(state.vaults[VAULT_B].seen, []);
  // Request #2 lands on BOTH vaults: dedupe is per vault, both notify.
  fleet.events[VAULT] = [requested(1), requested(2)];
  fleet.events[VAULT_B] = [{ ...requested(2), contractId: VAULT_B }];
  const second = await runFleet(fleet, path);
  assert.equal(second.notified, 2);
  assert.deepEqual(second.lines.map((n) => n.vault).sort(), [VAULT, VAULT_B].sort());
  assert.ok(second.lines.every((n) => n.requestId === 2));
  const third = await runFleet(fleet, path); // restart: nothing re-notifies
  assert.equal(third.notified, 0);
  state = loadState(path);
  assert.ok(state.vaults[VAULT].seen.includes("requested:2"));
  assert.ok(state.vaults[VAULT_B].seen.includes("requested:2"));
});

test("multi-vault: one vault's RPC failure is isolated, the other still notifies", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  await runFleet(fleet, path); // seed both
  fleet.events[VAULT] = [requested(3)];
  fleet.events[VAULT_B] = [{ ...requested(4), contractId: VAULT_B }];
  fleet.failEvents.add(VAULT); // A is down this poll
  const r = await runFleet(fleet, path);
  assert.equal(r.notified, 1); // B still delivered
  assert.equal(r.lines[0].vault, VAULT_B);
  assert.equal(r.lines[0].requestId, 4);
  assert.equal(r.vaultFailures, 1);
  assert.equal(r.vaultErrors[0].vault, VAULT);
  assert.match(r.vaultErrors[0].error, /RPC down/);
  assert.ok(r.errs.some((e) => e.type === "tollgate.notify.error" && e.vault === VAULT));
  // A's event was not marked seen and B's progress was persisted.
  let state = loadState(path);
  assert.ok(!state.vaults[VAULT].seen.includes("requested:3"));
  assert.ok(state.vaults[VAULT_B].seen.includes("requested:4"));
  // A recovers: its waiting event notifies exactly once, B stays quiet.
  fleet.failEvents.clear();
  const r2 = await runFleet(fleet, path);
  assert.equal(r2.notified, 1);
  assert.equal(r2.lines[0].vault, VAULT);
  assert.equal(r2.lines[0].requestId, 3);
  assert.equal((await runFleet(fleet, path)).notified, 0);
});

test("multi-vault: failed first poll does not seed that vault's baseline", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  fleet.events[VAULT] = [requested(1)];
  fleet.pending[VAULT_B] = [pendingReq(9)]; // actionable on B
  fleet.failEvents.add(VAULT);
  const r = await runFleet(fleet, path);
  assert.equal(r.notified, 1); // B's pending still notifies
  assert.equal(r.vaultFailures, 1);
  const state = loadState(path);
  assert.equal(state.vaults[VAULT], undefined); // untouched, will seed later
  assert.equal(state.vaults[VAULT_B].seeded, true);
  fleet.failEvents.clear();
  const r2 = await runFleet(fleet, path);
  assert.equal(r2.notified, 0); // A now seeds its history silently
  assert.equal(loadState(path).vaults[VAULT].seeded, true);
});
