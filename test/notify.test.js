import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseArgs, buildNotification, planNotifications,
  deliverWebhook, runOnce, loadState,
  detectWebhookFormat, formatWebhookPayload,
  parseWebhookMap, resolveWebhook, normalizeWebhookByVault,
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
  const o2 = parseArgs(["--vault", VAULT_B, "--state", "/tmp/s.json", "--notify-history"], env);
  assert.equal(o2.vault, VAULT_B);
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

test("parseArgs: flag-like/zero-target values fail closed, never fall back to the demo vault", () => {
  // --vault --once used to swallow the flag as a vault id and flip
  // a one-shot poll into a resident watcher on a bogus vault.
  assert.throws(() => parseArgs(["--vault", "--once"], {}), /--vault needs a value/);
  assert.throws(() => parseArgs(["--state", "--once"], {}), /--state needs a value/);
  assert.throws(() => parseArgs(["--source-account", "--once"], {}),
    /--source-account needs a value/);
  // A --vault naming no ids must not zero the list into main()'s
  // deployment-default fallback (watching the demo vault instead).
  assert.throws(() => parseArgs(["--vault", ","], {}), /--vault needs at least one/);
  assert.throws(() => parseArgs(["--vault", ""], { TOLLGATE_VAULT: VAULT }),
    /--vault needs at least one/);
  assert.throws(() => parseArgs(["--once"], { TOLLGATE_VAULT: " , " }),
    /TOLLGATE_VAULT is set but names no vault/);
  assert.deepEqual(parseArgs(["--once"], { TOLLGATE_VAULT: "" }).vaults, []); // empty = unset
  // Strict decimal numerics: Infinity interval = watcher asleep
  // forever; hex/exponent/fraction silently change the meaning.
  for (const bad of ["Infinity", "0x10", "1e5", "1.5", "0", "-5"]) {
    assert.throws(() => parseArgs(["--interval", bad], {}), /--interval must be a positive integer/, bad);
    assert.throws(() => parseArgs(["--lookback-ledgers", bad], {}),
      /--lookback-ledgers must be a positive integer/, bad);
  }
  assert.throws(() => parseArgs(["--lookback-ledgers", "4294967296"], {}),
    /--lookback-ledgers must be a positive integer/); // beyond u32
  assert.equal(parseArgs(["--interval", "30"], {}).intervalSec, 30);
  // Blank source/state: env empty = unset (default applies), blank
  // or blank flag value is a named config error — a "" source
  // account used to block the default and skip pending checks.
  assert.equal(parseArgs([], { TOLLGATE_SOURCE_ACCOUNT: "" }).sourceAccount, null);
  assert.throws(() => parseArgs([], { TOLLGATE_SOURCE_ACCOUNT: "  " }),
    /TOLLGATE_SOURCE_ACCOUNT is set but blank/);
  assert.throws(() => parseArgs(["--source-account", ""], {}), /non-blank/);
  assert.throws(() => parseArgs([], { TOLLGATE_NOTIFY_STATE: " " }),
    /TOLLGATE_NOTIFY_STATE is set but blank/);
  assert.throws(() => parseArgs(["--state", ""], {}), /non-blank/);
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

test("generic payload is the notification snapshot, bytes unchanged; resolved events still get commands", () => {
  const n = sampleNotification();
  assert.deepEqual(formatWebhookPayload(n, "json"), n); // snapshot, not identity (2026-12-26)
  assert.equal(JSON.stringify(formatWebhookPayload(n, "json")), JSON.stringify(n));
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

// ---- per-vault webhook routing + parallel polling ---------------------

const VAULT_C = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const SLACK_HOOK = "https://hooks.slack.com/services/T0/B0/secret-a";
const DISCORD_HOOK = "https://discord.com/api/webhooks/123/secret-b";
const GLOBAL_HOOK = "https://example.test/global-hook";

test("parseArgs: dedicated --webhook routes, global fallback, env map, CLI wins per vault", () => {
  // Route flags may come before --vault; order does not matter.
  const o = parseArgs([
    "--webhook", `${VAULT}=${SLACK_HOOK}`,
    "--webhook", GLOBAL_HOOK, // bare URL = global fallback (legacy form)
    "--vault", VAULT, "--vault", VAULT_B,
  ], {});
  assert.deepEqual(o.webhookByVault, { [VAULT]: SLACK_HOOK });
  assert.equal(o.webhookUrl, GLOBAL_HOOK);
  // Env map + env global; a CLI route replaces only its own vault.
  const env = {
    TOLLGATE_VAULT: `${VAULT},${VAULT_B}`,
    TOLLGATE_NOTIFY_WEBHOOK: GLOBAL_HOOK,
    TOLLGATE_NOTIFY_WEBHOOKS: `${VAULT}=https://example.test/old,${VAULT_B}=${DISCORD_HOOK}`,
  };
  const o2 = parseArgs(["--webhook", `${VAULT}=${SLACK_HOOK}`], env);
  assert.deepEqual(o2.webhookByVault, { [VAULT]: SLACK_HOOK, [VAULT_B]: DISCORD_HOOK });
  assert.equal(o2.webhookUrl, GLOBAL_HOOK);
  // Legacy single-webhook usage is unchanged: no routes, global set.
  const o3 = parseArgs(["--webhook", GLOBAL_HOOK], { TOLLGATE_VAULT: VAULT });
  assert.deepEqual(o3.webhookByVault, {});
  assert.equal(o3.webhookUrl, GLOBAL_HOOK);
});

test("parseArgs: bad webhook config fails loudly and never echoes the secret URL", () => {
  const watched = ["--vault", VAULT];
  // Route for a vault that is not being watched.
  assert.throws(
    () => parseArgs([...watched, "--webhook", `${VAULT_B}=${SLACK_HOOK}`], {}),
    /not being watched/);
  // Malformed mapping (no vault=), bad contract id, non-http URL.
  assert.throws(() => parseArgs([...watched, "--webhook", "just-a-string"], {}),
    /<vault>=<url>/);
  assert.throws(() => parseArgs([...watched, "--webhook", `CX123=${SLACK_HOOK}`], {}),
    /<vault>=<url>/);
  assert.throws(() => parseArgs([...watched, "--webhook", `${VAULT}=ftp://example.test/x`], {}),
    /http\(s\) URL/);
  // Malformed env values are just as loud.
  assert.throws(
    () => parseArgs([], { TOLLGATE_VAULT: VAULT, TOLLGATE_NOTIFY_WEBHOOKS: "nope" }),
    /TOLLGATE_NOTIFY_WEBHOOKS/);
  assert.throws(
    () => parseArgs([], { TOLLGATE_NOTIFY_WEBHOOK: "not a url" }),
    /TOLLGATE_NOTIFY_WEBHOOK must be an http\(s\) URL/);
  // The secret token in a rejected URL must not leak into the error.
  try {
    parseArgs([...watched, "--webhook", `${VAULT_B}=${SLACK_HOOK}`], {});
    assert.fail("should have thrown");
  } catch (e) {
    assert.ok(!e.message.includes("secret-a"), `error leaked webhook token: ${e.message}`);
  }
});

test("parseWebhookMap/resolveWebhook: separators, commas inside URLs, fallback", () => {
  const map = parseWebhookMap(
    `${VAULT}=https://example.test/hook?a=1,b=2,${VAULT_B}=${DISCORD_HOOK}`);
  assert.equal(map[VAULT], "https://example.test/hook?a=1,b=2"); // comma kept
  assert.equal(map[VAULT_B], DISCORD_HOOK);
  assert.deepEqual(
    parseWebhookMap(`${VAULT}=${SLACK_HOOK};${VAULT_B}=${DISCORD_HOOK}`),
    { [VAULT]: SLACK_HOOK, [VAULT_B]: DISCORD_HOOK });
  assert.throws(() => parseWebhookMap(""), /needs <vault>=<url>/);
  assert.equal(resolveWebhook(VAULT, { webhookUrl: GLOBAL_HOOK, webhookByVault: map }),
    map[VAULT]); // dedicated wins
  assert.equal(resolveWebhook(VAULT_C, { webhookUrl: GLOBAL_HOOK, webhookByVault: map }),
    GLOBAL_HOOK); // unwatched/no route falls back to global
  assert.equal(resolveWebhook(VAULT_C, {}), null);
  // Programmatic routes are validated the same way (object or Map).
  assert.throws(() => normalizeWebhookByVault({ [VAULT_B]: SLACK_HOOK }, [VAULT]),
    /not being watched/);
  assert.deepEqual(normalizeWebhookByVault(new Map([[VAULT, SLACK_HOOK]]), [VAULT]),
    { [VAULT]: SLACK_HOOK });
});

const collectingFetch = (posts, failUrls = new Set()) => async (url, init) => {
  posts.push({ url, body: JSON.parse(init.body) });
  return failUrls.has(url)
    ? { ok: false, status: 503, text: async () => "down" }
    : { ok: true, status: 200, text: async () => "" };
};

test("routing: dedicated vault posts to its webhook, the other falls back to global", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  await runFleet(fleet, path); // seed both
  fleet.events[VAULT] = [requested(10)];
  fleet.events[VAULT_B] = [{ ...requested(11), contractId: VAULT_B }];
  const posts = [];
  const r = await runFleet(fleet, path, {
    webhookUrl: GLOBAL_HOOK,
    webhookByVault: { [VAULT]: SLACK_HOOK },
    fetchFn: collectingFetch(posts), webhookDelayMs: 1,
  });
  assert.equal(r.notified, 2);
  assert.equal(r.failures, 0);
  const byUrl = Object.fromEntries(posts.map((p) => [p.url, p.body]));
  // A went to its Slack route in Slack shape…
  assert.ok(byUrl[SLACK_HOOK].blocks, "dedicated Slack payload expected");
  assert.match(byUrl[SLACK_HOOK].text, /request #10/);
  // …B fell back to the global webhook in generic JSON shape.
  assert.equal(byUrl[GLOBAL_HOOK].requestId, 11);
  assert.equal(byUrl[GLOBAL_HOOK].vault, VAULT_B);
  assert.equal(byUrl[GLOBAL_HOOK].blocks, undefined);
});

test("routing: payload format is detected per target (Slack vault + Discord vault)", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  await runFleet(fleet, path); // seed both
  fleet.events[VAULT] = [requested(12)];
  fleet.events[VAULT_B] = [{ ...requested(13), contractId: VAULT_B }];
  const posts = [];
  const r = await runFleet(fleet, path, {
    webhookByVault: { [VAULT]: SLACK_HOOK, [VAULT_B]: DISCORD_HOOK },
    fetchFn: collectingFetch(posts), webhookDelayMs: 1,
  });
  assert.equal(r.notified, 2);
  const byUrl = Object.fromEntries(posts.map((p) => [p.url, p.body]));
  assert.ok(byUrl[SLACK_HOOK].blocks && byUrl[SLACK_HOOK].text);
  assert.equal(byUrl[SLACK_HOOK].embeds, undefined);
  assert.ok(byUrl[DISCORD_HOOK].embeds && byUrl[DISCORD_HOOK].content);
  assert.equal(byUrl[DISCORD_HOOK].blocks, undefined);
  assert.match(byUrl[DISCORD_HOOK].content, /request #13/);
});

test("routing: a failing dedicated webhook leaves only that vault unseen (at-least-once)", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  await runFleet(fleet, path); // seed both
  fleet.events[VAULT] = [requested(14)];
  fleet.events[VAULT_B] = [{ ...requested(15), contractId: VAULT_B }];
  const posts = [];
  const r = await runFleet(fleet, path, {
    webhookUrl: GLOBAL_HOOK,
    webhookByVault: { [VAULT]: SLACK_HOOK },
    fetchFn: collectingFetch(posts, new Set([SLACK_HOOK])),
    webhookRetries: 2, webhookDelayMs: 1,
  });
  assert.equal(r.notified, 1); // B delivered via global
  assert.equal(r.failures, 1); // A failed on its dedicated route
  let state = loadState(path);
  assert.ok(!state.vaults[VAULT].seen.includes("requested:14")); // retries next poll
  assert.ok(state.vaults[VAULT_B].seen.includes("requested:15"));
  const posts2 = [];
  const r2 = await runFleet(fleet, path, {
    webhookUrl: GLOBAL_HOOK,
    webhookByVault: { [VAULT]: SLACK_HOOK },
    fetchFn: collectingFetch(posts2), webhookDelayMs: 1,
  });
  assert.equal(r2.notified, 1);
  assert.equal(posts2.length, 1);
  assert.equal(posts2[0].url, SLACK_HOOK); // redelivered to the dedicated route
  state = loadState(path);
  assert.ok(state.vaults[VAULT].seen.includes("requested:14"));
});

test("runOnce: a route for an unwatched vault throws before any polling", async () => {
  const fleet = fakeFleet();
  let polled = false;
  await assert.rejects(
    runOnce({
      vaults: [VAULT], sourceAccount: OWNER, statePath: statePath(),
      webhookByVault: { [VAULT_B]: SLACK_HOOK },
      fetchEvents: async () => { polled = true; return []; },
      fetchPending: fleet.fetchPending,
      log: () => {}, errLog: () => {},
    }),
    /not being watched/);
  assert.equal(polled, false);
});

test("parallel polling: all vaults are in flight at once (barrier proof)", async () => {
  const vaults = [VAULT, VAULT_B, VAULT_C];
  let inFlight = 0, maxInFlight = 0, arrived = 0;
  let release;
  const barrier = new Promise((res) => { release = res; });
  const fetchEvents = async ([id]) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    if (++arrived === vaults.length) release();
    // Sequential polling would deadlock here; the timeout turns that
    // into a failed maxInFlight assertion instead of a hung test.
    await Promise.race([barrier, new Promise((res) => setTimeout(res, 2000))]);
    inFlight--;
    return [{ ...requested(20), contractId: id }];
  };
  const path = statePath();
  const started = Date.now();
  const r = await runOnce({
    vaults, sourceAccount: OWNER, statePath: path,
    fetchEvents, fetchPending: async () => [],
    log: () => {}, errLog: () => {},
  });
  assert.equal(maxInFlight, 3); // truly concurrent, not sequential
  assert.ok(Date.now() - started < 2000, "barrier released by concurrency, not timeout");
  assert.equal(r.vaultFailures, 0);
  const state = loadState(path); // every vault's baseline merged, none lost
  for (const v of vaults) {
    assert.equal(state.vaults[v].seeded, true);
    assert.deepEqual(state.vaults[v].seen, ["requested:20"]);
  }
});

test("parallel polling: slow vault + failing vault do not disturb dedupe or ordering", async () => {
  const path = statePath();
  const fleet = fakeFleet();
  await runFleet(fleet, path); // seed both
  fleet.events[VAULT] = [requested(21)];
  fleet.events[VAULT_B] = [{ ...requested(22), contractId: VAULT_B }];
  const slowFetch = async ([id]) => {
    if (id === VAULT) await new Promise((res) => setTimeout(res, 60)); // A is slow
    if (id === VAULT_B) throw new Error("RPC down for B"); // B fails fast
    return fleet.events[id] ?? [];
  };
  const lines = [], errs = [];
  const r = await runOnce({
    vaults: [VAULT, VAULT_B], sourceAccount: OWNER, statePath: path,
    fetchEvents: slowFetch, fetchPending: fleet.fetchPending,
    log: (l) => lines.push(JSON.parse(l)),
    errLog: (l) => errs.push(JSON.parse(l)),
  });
  assert.equal(r.notified, 1); // slow A still delivered
  assert.equal(lines[0].vault, VAULT);
  assert.equal(r.vaultFailures, 1);
  assert.equal(r.vaultErrors[0].vault, VAULT_B);
  // Merge order follows the vault list, not completion order.
  assert.deepEqual(r.perVault.map((s) => s.vault), [VAULT]);
  const state = loadState(path);
  assert.ok(state.vaults[VAULT].seen.includes("requested:21"));
  assert.ok(!state.vaults[VAULT_B].seen.includes("requested:22")); // untouched, retries
  // B recovers: exactly its waiting event, A stays deduped.
  const r2 = await runFleet(fleet, path);
  assert.equal(r2.notified, 1);
  assert.equal(r2.lines[0].vault, VAULT_B);
  assert.equal((await runFleet(fleet, path)).notified, 0);
});

test("deliverWebhook: permanent 4xx is not retried and says so", async () => {
  for (const status of [400, 401, 403, 404, 410]) {
    let attempts = 0;
    await assert.rejects(
      deliverWebhook("https://example.test/hook", sampleNotification(), {
        fetchFn: async () => {
          attempts++;
          return { ok: false, status, text: async () => "nope" };
        },
        retries: 3, delayMs: 1, sleepFn: async () => {},
      }),
      new RegExp(`permanent.*HTTP ${status}|HTTP ${status}.*permanent`),
      `status ${status}`,
    );
    assert.equal(attempts, 1, `status ${status} must not be retried`);
  }
});

test("deliverWebhook: 429 honors Retry-After (header, Discord body, capped)", async () => {
  const n = sampleNotification();
  // Header form (Slack): wait the server-stated 2 s, then succeed.
  const sleeps = [];
  let calls = 0;
  const r = await deliverWebhook("https://hooks.slack.com/services/T/B/x", n, {
    fetchFn: async () => (++calls === 1
      ? { ok: false, status: 429, headers: { get: (h) => h === "retry-after" ? "2" : null },
          text: async () => "rate_limited" }
      : { ok: true, status: 200, text: async () => "" }),
    retries: 3, delayMs: 1, sleepFn: async (ms) => sleeps.push(ms),
  });
  assert.equal(r.attempts, 2);
  assert.deepEqual(sleeps, [2000]);
  // Discord body form: {"retry_after": 1.5} seconds, no header.
  const sleeps2 = [];
  let calls2 = 0;
  await deliverWebhook("https://discord.com/api/webhooks/1/abc", n, {
    fetchFn: async () => (++calls2 === 1
      ? { ok: false, status: 429, headers: { get: () => null },
          text: async () => JSON.stringify({ retry_after: 1.5 }) }
      : { ok: true, status: 204, text: async () => "" }),
    retries: 3, delayMs: 1, sleepFn: async (ms) => sleeps2.push(ms),
  });
  assert.deepEqual(sleeps2, [1500]);
  // A hostile/absurd Retry-After is capped, never stalls the watcher.
  const sleeps3 = [];
  let calls3 = 0;
  await deliverWebhook("https://example.test/hook", n, {
    fetchFn: async () => (++calls3 === 1
      ? { ok: false, status: 503, headers: { get: () => "3600" },
          text: async () => "down" }
      : { ok: true, status: 200, text: async () => "" }),
    retries: 3, delayMs: 1, sleepFn: async (ms) => sleeps3.push(ms),
  });
  assert.deepEqual(sleeps3, [60_000]);
});

test("deliverWebhook: stable idempotency/event id across retries, per event", async () => {
  const seen = [];
  let calls = 0;
  const fetchFn = async (url, init) => {
    seen.push(init.headers);
    return ++calls === 1
      ? { ok: false, status: 503, text: async () => "down" }
      : { ok: true, status: 200, text: async () => "" };
  };
  const r = await deliverWebhook("https://example.test/hook",
    sampleNotification(), { fetchFn, retries: 3, delayMs: 1, sleepFn: async () => {} });
  const expected = `tollgate:${VAULT}:requested:7`;
  assert.equal(r.eventId, expected);
  assert.equal(seen.length, 2);
  for (const h of seen) {
    assert.equal(h["idempotency-key"], expected);
    assert.equal(h["x-tollgate-event-id"], expected);
  }
  // A different request is a different event id (receiver dedupe key).
  const other = buildNotification({
    vault: VAULT, action: "requested", id: 8, to: MERCHANT,
    amount: 20000000n, expiresLedger: 999, ledger: 100,
    txHash: "cd".repeat(32), at: null, source: "event",
  });
  const r2 = await deliverWebhook("https://example.test/hook", other, {
    fetchFn: async () => ({ ok: true, status: 200, text: async () => "" }),
  });
  assert.equal(r2.eventId, `tollgate:${VAULT}:requested:8`);
});

test("webhook transport safety: plaintext http off loopback is refused everywhere, loopback http stays legal", async () => {
  // Webhook URLs carry secret tokens (Slack/Discord) and the payload
  // names vault/merchant/amount — the same cleartext rule the
  // facilitator endpoint already enforces. Every config path and the
  // delivery entry itself must refuse http to a non-loopback host,
  // without echoing the secret URL in the error.
  const secret = "http://hooks.example.com/services/T000/B000/secret-token";
  for (const fn of [
    () => parseWebhookMap(`${VAULT}=${secret}`),
    () => normalizeWebhookByVault({ [VAULT]: secret }),
    () => parseArgs(["--webhook", secret]),
  ]) {
    assert.throws(fn, (e) => /https/.test(e.message) && !e.message.includes("secret-token"));
  }
  let fetched = 0;
  await assert.rejects(
    deliverWebhook(secret, sampleNotification(), {
      fetchFn: async () => { fetched++; return { ok: true, status: 200, text: async () => "" }; },
    }),
    (e) => /https/.test(e.message) && !e.message.includes("secret-token"));
  assert.equal(fetched, 0, "refused before any POST");
  // Loopback http (local receiver/mock) and https anywhere stay legal.
  assert.equal(parseWebhookMap(`${VAULT}=http://127.0.0.1:9999/hook`)[VAULT],
    "http://127.0.0.1:9999/hook");
  assert.equal(parseWebhookMap(`${VAULT}=http://localhost:9999/hook`)[VAULT],
    "http://localhost:9999/hook");
  assert.equal(parseWebhookMap(`${VAULT}=https://hooks.slack.com/services/T/B/x`)[VAULT],
    "https://hooks.slack.com/services/T/B/x");
});

test("expiry reminder: pending request near expiry re-notifies once, expired says expired", () => {
  // The approval window is ~1 day (17,280 ledgers) and the owner is
  // notified exactly once at request time; miss that one message and
  // the request died silently — no reminder, no expired notice, and
  // get_pending keeps returning the corpse. planNotifications now
  // takes currentLedger: within the reminder window (default 720
  // ledgers, ~1 h) an already-notified pending request queues one
  // "expiring" reminder (deduped by its own seen key), and a request
  // already past expiry queues "expired" instead of a misleading
  // "approve before it expires" requested notice.
  const req = pendingReq(11); // expiresLedger = 111 + 17280 = 17391
  const seenReq = { seen: ["requested:11"], seeded: true };
  // Far from expiry: silence (the requested notice already went out).
  assert.deepEqual(planNotifications({
    vault: VAULT, events: [], pending: [req], vaultState: seenReq,
    currentLedger: 1000,
  }).notifications, []);
  // No current ledger known: no guessing, old behavior exactly.
  assert.deepEqual(planNotifications({
    vault: VAULT, events: [], pending: [req], vaultState: seenReq,
  }).notifications, []);
  // Inside the window: one expiring reminder with the countdown and
  // the approve/reject commands, deduped on the next poll.
  const near = planNotifications({
    vault: VAULT, events: [], pending: [req], vaultState: seenReq,
    currentLedger: req.expiresLedger - 100,
  }).notifications;
  assert.equal(near.length, 1);
  assert.equal(near[0].event, "expiring");
  assert.equal(near[0].ledgersRemaining, 100);
  assert.match(near[0].message, /expir/i);
  assert.match(near[0].approveHint, /approve_spend --id 11/);
  assert.deepEqual(planNotifications({
    vault: VAULT, events: [], pending: [req],
    vaultState: { seen: ["requested:11", "expiring:11"], seeded: true },
    currentLedger: req.expiresLedger - 50,
  }).notifications, []);
  // First sight already near expiry: the requested notice itself is
  // the alert (it names the expiry ledger) — no double ping.
  const firstSight = planNotifications({
    vault: VAULT, events: [], pending: [req],
    vaultState: { seen: [], seeded: true },
    currentLedger: req.expiresLedger - 100,
  }).notifications;
  assert.deepEqual(firstSight.map((n) => n.event), ["requested"]);
  // Past expiry: "expired", never "approve before it expires"; the
  // reject cleanup hint stays, the approve hint (would deny #17) goes.
  const dead = planNotifications({
    vault: VAULT, events: [], pending: [req],
    vaultState: { seen: [], seeded: true },
    currentLedger: req.expiresLedger + 1,
  }).notifications;
  assert.deepEqual(dead.map((n) => n.event), ["expired"]);
  assert.match(dead[0].message, /expired/i);
  assert.equal(dead[0].approveHint, undefined);
  assert.match(dead[0].rejectHint, /reject_spend --id 11/);
  // Slack/Discord renderings must not synthesize the approve command
  // back in for an expired request.
  for (const fmt of ["slack", "discord"]) {
    const payload = JSON.stringify(formatWebhookPayload(dead[0], fmt));
    assert.ok(!payload.includes("approve_spend"), fmt);
    assert.ok(payload.includes("reject_spend"), fmt);
  }
  assert.match(formatWebhookPayload(near[0], "slack").text, /expiring soon/);
  // Junk clock inputs fail named instead of silently disabling.
  assert.throws(() => planNotifications({
    vault: VAULT, events: [], pending: [req], vaultState: seenReq,
    currentLedger: "soon",
  }), /currentLedger/);
});

test("runOnce expiry reminder: fetchLatestLedger wires the clock, failure only skips reminders", async () => {
  const path = statePath();
  const req = pendingReq(12); // expires 17392
  const chain = fakeChain([], [req]);
  let ledger = 1000;
  const clock = async () => ledger;
  const first = await run(chain, path, { fetchLatestLedger: clock });
  assert.deepEqual(first.lines.map((n) => n.event), ["requested"]);
  ledger = req.expiresLedger - 10; // inside the reminder window
  const second = await run(chain, path, { fetchLatestLedger: clock });
  assert.deepEqual(second.lines.map((n) => n.event), ["expiring"]);
  const third = await run(chain, path, { fetchLatestLedger: clock });
  assert.deepEqual(third.lines, [], "reminder deduped across polls");
  assert.ok(loadState(path).vaults[VAULT].seen.includes("expiring:12"));
  // Clock read fails: warning on stderr, approval notices still flow.
  const path2 = statePath();
  const chain2 = fakeChain([], []);
  await run(chain2, path2); // seed baseline
  chain2.events = [requested(13)];
  const r = await run(chain2, path2, {
    fetchLatestLedger: async () => { throw new Error("rpc down"); },
  });
  assert.deepEqual(r.lines.map((n) => n.event), ["requested"]);
  assert.ok(r.errs.some((e) => e.type === "tollgate.notify.warning"
    && /latest ledger/i.test(e.warning)));
});
