// Tollgate approval notifier: closes the human-in-the-loop gap.
//
// The approval queue (request_spend / approve_spend / reject_spend)
// only helps if the owner learns a large spend is waiting. This
// watcher polls one vault's on-chain approval trail
// (requested/approved/rejected events, via src/indexer.js) plus the
// live pending queue (get_pending, via src/vault.js) and pushes each
// new event to the owner: structured JSON lines on stdout always,
// plus an optional webhook POST (Slack/Discord/your own endpoint)
// when TOLLGATE_NOTIFY_WEBHOOK is set.
//
// Delivery is at-least-once: an event is marked seen in the state
// file only after console + webhook delivery succeed, so a webhook
// outage retries on the next poll instead of silently dropping the
// one notification that matters. Webhook failures retry with
// backoff and are reported on stderr as JSON, never swallowed.
//
// First run on a vault seeds the state from history without
// notifying (old, already-decided requests are not news), except
// requests still pending — those are actionable now. Pass
// --notify-history to replay the backlog instead.
//
// Usage:
//   node src/notify.js --once                 # one poll, then exit
//   node src/notify.js --interval 15          # resident watcher
//   TOLLGATE_NOTIFY_WEBHOOK=https://… node src/notify.js --once
//   node src/notify.js --vault C… --state ~/.tollgate/notify-state.json
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { fetchVaultEvents } from "./indexer.js";
import { getPending, fromStroops } from "./vault.js";

export const DEFAULT_INTERVAL_SEC = 15;
export const DEFAULT_STATE_PATH = join(homedir(), ".tollgate", "notify-state.json");
const MAX_SEEN_KEYS = 1000; // request ids are monotonic; old keys can age out

export function parseArgs(argv, env = process.env) {
  const opts = {
    once: false,
    notifyHistory: false,
    intervalSec: DEFAULT_INTERVAL_SEC,
    lookbackLedgers: 120_000,
    vault: env.TOLLGATE_VAULT ?? null,
    webhookUrl: env.TOLLGATE_NOTIFY_WEBHOOK ?? null,
    statePath: env.TOLLGATE_NOTIFY_STATE ?? DEFAULT_STATE_PATH,
    sourceAccount: env.TOLLGATE_SOURCE_ACCOUNT ?? null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--once") opts.once = true;
    else if (a === "--notify-history") opts.notifyHistory = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--vault") opts.vault = next();
    else if (a === "--webhook") opts.webhookUrl = next();
    else if (a === "--state") opts.statePath = next();
    else if (a === "--source-account") opts.sourceAccount = next();
    else if (a === "--interval") opts.intervalSec = Number(next());
    else if (a === "--lookback-ledgers") opts.lookbackLedgers = Number(next());
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  if (!(opts.intervalSec > 0)) throw new Error("--interval must be a positive number of seconds");
  if (!(opts.lookbackLedgers > 0)) throw new Error("--lookback-ledgers must be positive");
  return opts;
}

export const HELP = `Tollgate approval notifier — tell the owner a large spend is waiting.

  node src/notify.js [--once] [--interval <sec>] [--vault <contractId>]
                     [--webhook <url>] [--state <path>]
                     [--source-account <G…>] [--lookback-ledgers <n>]
                     [--notify-history]

Env: TOLLGATE_VAULT, TOLLGATE_NOTIFY_WEBHOOK, TOLLGATE_NOTIFY_STATE,
     TOLLGATE_SOURCE_ACCOUNT. Without --vault, the vault in
     demo/vault-deployment.json is watched. Notifications are JSON
     lines on stdout; errors are JSON lines on stderr. Exit code 2
     in --once mode means a notification could not be delivered
     (it stays unseen and retries next run).`;

/** Default vault + a funded source account for get_pending simulation,
 *  from the deployment evidence files (public ids only, no secrets). */
export function deploymentDefaults() {
  for (const name of ["approval-deployment.json", "vault-deployment.json"]) {
    try {
      const d = JSON.parse(readFileSync(
        new URL(`../demo/${name}`, import.meta.url), "utf8"));
      if (d.contractId) return { vault: d.contractId, sourceAccount: d.owner ?? d.agent ?? null };
    } catch { /* try the next evidence file */ }
  }
  return { vault: null, sourceAccount: null };
}

// ---- state (dedupe) -------------------------------------------------

export function loadState(statePath) {
  if (!existsSync(statePath)) return { version: 1, vaults: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, "utf8"));
  } catch (e) {
    // Never silently reset: that would re-notify the whole backlog.
    throw new Error(`notify state file ${statePath} is unreadable (${e.message}); fix or delete it explicitly`);
  }
  if (parsed?.version !== 1 || typeof parsed.vaults !== "object" || parsed.vaults === null) {
    throw new Error(`notify state file ${statePath} has an unknown format; fix or delete it explicitly`);
  }
  return parsed;
}

export function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, statePath); // atomic: a crash never half-writes state
}

const eventKey = (action, id) => `${action}:${id}`;

// ---- notification shape ----------------------------------------------

export function buildNotification({ vault, action, id, to, amount, expiresLedger, ledger, txHash, at, source }) {
  const amountStroops = BigInt(amount);
  const amountXlm = fromStroops(amountStroops);
  const cli = (fn) =>
    `stellar contract invoke --id ${vault} --source <owner-key> --network testnet -- ${fn} --id ${id}`;
  return {
    type: "tollgate.approval",
    event: action, // requested | approved | rejected
    vault,
    requestId: id,
    amountStroops: amountStroops.toString(),
    amountXlm,
    merchant: to ?? null,
    expiresLedger: expiresLedger ?? null,
    ledger: ledger ?? null,
    txHash: txHash ?? null,
    at: at ?? null,
    source, // "event" (on-chain trail) | "pending" (live queue)
    message: action === "requested"
      ? `Approval needed: request #${id} wants ${amountXlm} XLM to ${to} from vault ${vault}` +
        (expiresLedger ? ` (expires at ledger ${expiresLedger})` : "") +
        `. Approve or reject it before it expires.`
      : `Approval ${action}: request #${id} (${amountXlm} XLM to ${to}) on vault ${vault}.`,
    ...(action === "requested" ? {
      approveHint: cli("approve_spend"),
      rejectHint: cli("reject_spend"),
      jsHint: `approveSpend({ contractId: "${vault}", ownerKeypair, id: ${id} }) / rejectSpend({ contractId: "${vault}", ownerKeypair, id: ${id} }) from src/vault.js`,
    } : {}),
  };
}

/** Decide what to notify this poll. Pure: events/pending are the
 *  decoded shapes from indexer.js / vault.js getPending. Returns
 *  {notifications, markSeen, seededNow} — markSeen keys are recorded
 *  without (or after) notification; the caller only persists a
 *  notification's key once delivery succeeds. */
export function planNotifications({ vault, events, pending, vaultState, notifyHistory = false }) {
  const seen = new Set(vaultState?.seen ?? []);
  const seeded = vaultState?.seeded === true;
  const approvalEvents = (events ?? [])
    .filter((e) => e.kind === "approval")
    .sort((a, b) => (a.ledger - b.ledger) || (a.id - b.id));
  const notifications = [];
  const markSeen = [];
  const queued = new Set();

  const queue = (n) => {
    const key = eventKey(n.event, n.requestId);
    if (seen.has(key) || queued.has(key)) return;
    queued.add(key);
    notifications.push(n);
  };

  if (!seeded && !notifyHistory) {
    // Baseline: history is context, not news. Still-pending requests
    // fall through below and do notify — they need a decision now.
    for (const e of approvalEvents) markSeen.push(eventKey(e.action, e.id));
  } else {
    for (const e of approvalEvents) {
      queue(buildNotification({
        vault, action: e.action, id: e.id, to: e.to, amount: e.amount,
        expiresLedger: e.expiresLedger, ledger: e.ledger,
        txHash: e.txHash, at: e.at, source: "event",
      }));
    }
  }
  // Live queue: catches a request whose event aged out of RPC
  // retention or landed between event pages. Deduped against events.
  for (const r of pending ?? []) {
    queue(buildNotification({
      vault, action: "requested", id: r.id, to: r.to,
      amount: r.amountStroops ?? r.amount,
      expiresLedger: r.expiresLedger, ledger: r.requestedLedger ?? null,
      txHash: null, at: null, source: "pending",
    }));
  }
  return { notifications, markSeen, seededNow: !seeded };
}

// ---- delivery --------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** POST one notification to the webhook. Retries transient failures
 *  with backoff; throws after the last attempt so the caller can
 *  report it and leave the event unseen for the next poll. */
export async function deliverWebhook(url, notification, {
  fetchFn = fetch, retries = 3, delayMs = 500, timeoutMs = 10_000,
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(notification),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { attempts: attempt, status: res.status };
      lastError = new Error(`webhook responded HTTP ${res.status}`);
      // Drain the body so the connection can be reused/closed cleanly.
      try { await res.text?.(); } catch { /* body is not the point */ }
    } catch (e) {
      lastError = e;
    }
    if (attempt < retries) await sleep(delayMs * attempt);
  }
  throw new Error(`webhook delivery failed after ${retries} attempts: ${lastError?.message ?? lastError}`);
}

// ---- one poll ---------------------------------------------------------

/** Poll once: fetch approval events + pending queue, notify what is
 *  new, persist dedupe state. Fetchers/loggers are injectable for
 *  tests; defaults hit the real testnet RPC. Returns a summary. */
export async function runOnce({
  vault, sourceAccount = null, statePath, webhookUrl = null,
  lookbackLedgers = 120_000, notifyHistory = false,
  fetchEvents = (ids, o) => fetchVaultEvents(ids, o),
  fetchPending = ({ contractId, sourceAccount: src }) =>
    getPending({ contractId, sourceAccount: src }),
  fetchFn = fetch, webhookRetries = 3, webhookDelayMs = 500,
  log = (line) => console.log(line),
  errLog = (line) => console.error(line),
} = {}) {
  if (!vault) throw new Error("no vault: pass --vault <contractId> or set TOLLGATE_VAULT");
  if (!statePath) throw new Error("no state path");
  const state = loadState(statePath);
  const vaultState = state.vaults[vault] ?? { seen: [], seeded: false };

  const events = await fetchEvents([vault], { lookbackLedgers });
  let pending = [];
  let pendingError = null;
  if (sourceAccount) {
    try {
      pending = await fetchPending({ contractId: vault, sourceAccount });
    } catch (e) {
      // Pre-approval vaults have no get_pending; events still work.
      pendingError = e.message;
      errLog(JSON.stringify({
        type: "tollgate.notify.warning", vault,
        warning: `pending queue unreadable (${e.message}); relying on events only`,
      }));
    }
  }

  const { notifications, markSeen, seededNow } = planNotifications({
    vault, events, pending, vaultState, notifyHistory,
  });

  const seen = new Set(vaultState.seen ?? []);
  for (const key of markSeen) seen.add(key);
  let delivered = 0;
  const failures = [];
  for (const n of notifications) {
    log(JSON.stringify(n)); // console channel: always, JSON lines
    try {
      if (webhookUrl) {
        await deliverWebhook(webhookUrl, n, {
          fetchFn, retries: webhookRetries, delayMs: webhookDelayMs,
        });
      }
      seen.add(eventKey(n.event, n.requestId));
      delivered++;
    } catch (e) {
      // Visible, and left unseen: next poll retries this event.
      failures.push({ requestId: n.requestId, event: n.event, error: e.message });
      errLog(JSON.stringify({
        type: "tollgate.notify.error", vault,
        requestId: n.requestId, event: n.event, error: e.message,
      }));
    }
  }

  state.vaults[vault] = {
    seeded: true,
    seen: [...seen].slice(-MAX_SEEN_KEYS),
    cursorLedger: Math.max(
      vaultState.cursorLedger ?? 0,
      ...events.map((e) => e.ledger ?? 0), 0),
    updatedAt: new Date().toISOString(),
  };
  saveState(statePath, state);

  const summary = {
    type: "tollgate.notify.summary", vault,
    approvalEvents: events.filter((e) => e.kind === "approval").length,
    pending: pending.length, pendingError,
    notified: delivered, failures: failures.length, seededNow,
  };
  errLog(JSON.stringify(summary));
  return { ...summary, notifications, failureDetails: failures };
}

// ---- CLI ---------------------------------------------------------------

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env);
  if (opts.help) { console.log(HELP); return 0; }
  const defaults = deploymentDefaults();
  const vault = opts.vault ?? defaults.vault;
  const sourceAccount = opts.sourceAccount ??
    (vault === defaults.vault ? defaults.sourceAccount : null);
  const poll = () => runOnce({
    vault, sourceAccount, statePath: opts.statePath,
    webhookUrl: opts.webhookUrl, lookbackLedgers: opts.lookbackLedgers,
    notifyHistory: opts.notifyHistory,
  });
  if (opts.once) {
    const r = await poll();
    return r.failures > 0 ? 2 : 0;
  }
  console.error(JSON.stringify({
    type: "tollgate.notify.start", vault,
    intervalSec: opts.intervalSec, webhook: Boolean(opts.webhookUrl),
    statePath: opts.statePath,
  }));
  let stopped = false;
  process.once("SIGINT", () => { stopped = true; });
  process.once("SIGTERM", () => { stopped = true; });
  while (!stopped) {
    try { await poll(); } catch (e) {
      // A bad poll (RPC hiccup) must not kill the watcher.
      console.error(JSON.stringify({ type: "tollgate.notify.error", vault, error: e.message }));
    }
    for (let s = 0; s < opts.intervalSec && !stopped; s++) await sleep(1000);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(JSON.stringify({ type: "tollgate.notify.fatal", error: e.message }));
      process.exitCode = 1;
    },
  );
}
