// Tollgate approval notifier: closes the human-in-the-loop gap.
//
// The approval queue (request_spend / approve_spend / reject_spend)
// only helps if the owner learns a large spend is waiting. This
// watcher polls one or more vaults' on-chain approval trails
// (requested/approved/rejected events, via src/indexer.js) plus each
// live pending queue (get_pending, via src/vault.js) and pushes each
// new event to the owner: structured JSON lines on stdout always,
// plus an optional webhook POST. One global webhook
// (TOLLGATE_NOTIFY_WEBHOOK / --webhook <url>) covers every vault, and
// a vault can have its own endpoint instead
// (--webhook <vault>=<url>, repeatable, or
// TOLLGATE_NOTIFY_WEBHOOKS=<vault>=<url>,<vault>=<url>): a vault with
// a dedicated webhook posts there, the rest fall back to the global
// one. The webhook payload adapts to each target endpoint: Slack
// (hooks.slack.com) gets text/blocks, Discord
// (discord.com/api/webhooks) gets content/embeds, anything else gets
// the generic notification JSON — detected per target URL, so a
// Slack vault and a Discord vault coexist in one process.
// TOLLGATE_NOTIFY_FORMAT=slack|discord|json overrides detection for
// every target. A dedicated webhook naming a vault that is not being
// watched, or any malformed webhook value, is a loud config error at
// startup, never silently ignored. Vaults are polled concurrently in
// one process (Promise.allSettled): each has its own
// dedupe/baseline state, and one vault's RPC failure is reported and
// skipped, never blocking or delaying the others.
//
// Delivery is at-least-once: an event is marked seen in the state
// file only after console + webhook delivery succeed, so a webhook
// outage retries on the next poll instead of silently dropping the
// one notification that matters. Transient webhook failures retry
// with backoff (honoring Retry-After, capped) under a stable
// Idempotency-Key so receivers can dedupe re-sends; permanent 4xx
// (deleted webhook, revoked token) fails fast, labelled permanent.
// Failures are reported on stderr as JSON, never swallowed.
//
// First run on a vault seeds the state from history without
// notifying (old, already-decided requests are not news), except
// requests still pending — those are actionable now. Pass
// --notify-history to replay the backlog instead.
//
// The approval window is ~1 day (17,280 ledgers) and the requested
// notice fires once: miss that one message and the request used to
// die silently. With a current-ledger read (the CLI always wires
// one; runOnce callers pass fetchLatestLedger), a still-pending
// request inside the reminder window (default 720 ledgers, ~1 h)
// re-notifies once as "expiring" with the countdown, and one already
// past expiry notifies once as "expired" (approve would deny #17;
// reject clears it) instead of a misleading "approve before it
// expires". Each carries its own dedupe key, so neither repeats.
//
// Usage:
//   node src/notify.js --once                 # one poll, then exit
//   node src/notify.js --interval 15          # resident watcher
//   TOLLGATE_NOTIFY_WEBHOOK=https://… node src/notify.js --once
//   node src/notify.js --vault C… --state ~/.tollgate/notify-state.json
//   node src/notify.js --vault C… --vault C…  # watch several vaults
//   node src/notify.js --vault C…,C…          # comma-separated works too
//   node src/notify.js --vault C… --vault C… \
//     --webhook C…=https://hooks.slack.com/…  # dedicated webhook per vault
//     --webhook https://example.test/hook     # global fallback for the rest
import { types } from "node:util";
import { existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { readTextFileBounded } from "./safe-read.js";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { fetchVaultEvents } from "./indexer.js";
import { getPending, fromStroops, rpcFromEnv } from "./vault.js";
import { parseDemoJson, validateVaultDeployment } from "./demo-env.js";
import { renameAnchoredSync, writeNewFileNoFollow } from "./safe-write.js";
import { checkStrKey, echoArg, sanitizeErrorText,
  snapshotObject, snapshotArray, snapshotArgv, fieldValue,
  shadowPollution, guardJsonTree, guardFrozenTree } from "./lint.js";

export const DEFAULT_INTERVAL_SEC = 15;
/** Re-notify a pending request this many ledgers before it expires
 *  (~1 h at ~5 s/ledger; the approval window itself is 17,280). */
export const DEFAULT_EXPIRY_REMINDER_LEDGERS = 720;
export const DEFAULT_STATE_PATH = join(homedir(), ".tollgate", "notify-state.json");
const MAX_SEEN_KEYS = 1000; // request ids are monotonic; old keys can age out

// Ledger sequences are u32 on-chain (indexer.js enforces the same
// bound on latest.sequence). A clock/cursor value outside it is
// malformed, never coerced: a >u32 latest ledger marked every
// pending request "expired", and junk event ledgers rode Math.max
// coercion into cursorLedger — float/Infinity/NaN persisted as
// 1.5/null and bricked the next loadState. Values are never echoed
// (a seed-shaped string rode the warning log verbatim).
const U32_MAX = 4294967295;
const isLedgerSequence = (v) =>
  Number.isSafeInteger(v) && v >= 1 && v <= U32_MAX;
const isCursorLedger = (v) =>
  Number.isSafeInteger(v) && v >= 0 && v <= U32_MAX;
// Transport-error text for warnings/errors that carry a fetcher's
// thrown message (clock, pending queue, event fetch, webhook
// delivery): the shared sanitizeErrorText recipe (lint.js).
const sanitizeTransportError = sanitizeErrorText;

export const WEBHOOK_FORMATS = guardFrozenTree(
  ["slack", "discord", "json"]);

/** Split a vault list value ("C…,C…" or a single id) into clean ids. */
export function parseVaultList(value) {
  if (!value) return guardJsonTree([]);
  return guardJsonTree(
    String(value).split(",").map((s) => s.trim()).filter(Boolean));
}

/** Every named vault must be a checksum C… contract StrKey — the
 *  same shape the fleet registry already requires. Anything else
 *  used to be accepted as an id (2026-12-24 probe): an S… secret
 *  seed pasted as --vault was persisted as the notify state-file
 *  key and rode log lines, the notification message, the
 *  copy-paste approve command and the webhook payload; a
 *  checksum-typo id silently watched an empty event filter and
 *  seeded healthy while the real vault went unannounced;
 *  "__proto__" never persisted dedupe state; control/bidi and
 *  multi-KB ids rode JSON lines/state keys and shell metacharacters
 *  landed in the approve hint. Refuse named at the boundary, and
 *  never echo the value — it may be the secret seed itself. */
export function assertVaultIds(ids, label = "vault id") {
  // Bounded snapshot before the walk (2026-12-26 spread
  // probe): an infinite custom iterator of valid ids hung
  // the for-of; a string/Set/generator shape is not the
  // array callers checked. Honest fleets are dozens.
  if (!Array.isArray(ids))
    throw new Error(
      `${label} must be a readable array of vault contract ids; ` +
      `value not echoed in case a secret seed was pasted`);
  ids = snapshotArray(ids, label);
  for (const id of ids) {
    const check = checkStrKey(id);
    if (check.error || check.kind !== "contract") {
      throw new Error(
        `${label} must be a valid C… contract id (checksum StrKey); ` +
        `value not echoed in case a secret seed was pasted`);
    }
  }
  return ids;
}

/** One vault id at a direct-feed entry (buildNotification /
 *  planNotifications / hand-built notification / routing / state
 *  key): the CLI boundary was sealed first, but a hand-built call
 *  still rode any value verbatim into the message, the copy-paste
 *  approve command, the jsHint string, the webhook body and the
 *  Idempotency-Key header (2026-12-24 probe: an S… seed in all of
 *  them, shell metacharacters in the approve hint, a seed key
 *  echoed whole by the webhook-routing refusal). Same shape, same
 *  named refusal, value never echoed. */
export function assertVaultId(vault, label = "vault id") {
  assertVaultIds([vault], label);
  return vault;
}

// The remaining notification fields get the same discipline: the
// vault face was sealed first, but to/action/id/expiresLedger/
// ledger/txHash/at/source/ledgersRemaining still rode verbatim
// into the message, the copy-paste approve command, the jsHint,
// the webhook body and the Idempotency-Key header (2026-12-24
// probe: an S… seed in every one of them, shell metacharacters in
// id reaching the approve command, ANSI/bidi/multi-KB values raw,
// type-confused values stringified, a BigInt id crashing unnamed
// in JSON.stringify). Honest shapes are exact, from the upstream
// decoders: indexer.js addressField/u32Field/idField/txHashField/
// atField and vault.js decodePendingQueue. Refuse named, value
// never echoed — it may be the secret seed itself.
const NOTIFICATION_ACTIONS = new Set(
  ["requested", "expiring", "expired", "approved", "rejected"]);
const EVENT_ACTIONS = new Set(["requested", "approved", "rejected"]);
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
const AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const isAddress = (v) => {
  const check = checkStrKey(v);
  return !check.error && (check.kind === "account" || check.kind === "contract");
};
const isRequestId = (v) =>
  Number.isSafeInteger(v) && v >= 0;
const isAt = (v) => {
  const m = typeof v === "string" ? AT_RE.exec(v) : null;
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const off = m[8] === "Z" ? [0, 0] : m[8].slice(1).split(":").map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1]
    && h <= 23 && mi <= 59 && sec <= 60 && off[0] <= 23 && off[1] <= 59;
};
const fieldRefusal = (label, shape) => {
  throw new Error(
    `${label} must be ${shape}; value not echoed in case a secret seed was pasted`);
};
function assertNotificationFields(label, f) {
  if (!NOTIFICATION_ACTIONS.has(f.action))
    fieldRefusal(`${label} action`,
      "one of requested|expiring|expired|approved|rejected");
  if (!isRequestId(f.id))
    fieldRefusal(`${label} id`, "a request id (safe integer >= 0)");
  if (!isAddress(f.to))
    fieldRefusal(`${label} to`, "a valid G… account or C… contract id (checksum StrKey)");
  for (const name of ["expiresLedger", "ledger"]) {
    const v = f[name];
    if (v != null && !isCursorLedger(v))
      fieldRefusal(`${label} ${name}`, "a ledger sequence (integer 0..4294967295) or null");
  }
  if (f.txHash != null
      && !(typeof f.txHash === "string" && TX_HASH_RE.test(f.txHash)))
    fieldRefusal(`${label} txHash`, "a 64-hex transaction hash or null");
  if (f.at != null && !isAt(f.at))
    fieldRefusal(`${label} at`, "an RFC3339 ledger close time or null");
  if (f.source !== "event" && f.source !== "pending")
    fieldRefusal(`${label} source`, "event or pending");
  if (f.ledgersRemaining != null
      && !(Number.isSafeInteger(f.ledgersRemaining)
        && Math.abs(f.ledgersRemaining) <= U32_MAX))
    fieldRefusal(`${label} ledgersRemaining`,
      "an integer between -4294967295 and 4294967295 or null");
}

/** A hand-built notification (formatWebhookPayload /
 *  notificationEventId / deliverWebhook): every field it carries
 *  must have the shape buildNotification would have produced —
 *  junk event/requestId minted an Idempotency-Key containing it,
 *  junk merchant/amount/message/hints posted verbatim in the
 *  webhook body. Absent fields stay absent (a vaultless generic
 *  payload never reaches here); present fields refuse named. */
// One read per field, snapshot is what renders/posts (2026-12-26
// probe): message/vault flipped to a seed between assert and the
// Slack render, the webhook POST stringify, and the
// Idempotency-Key mint. toJSON never rides the snapshot into a
// later JSON.stringify. Prototype-carried fields freeze too
// (snapshotObject): a class notification whose vault/type lived
// on the prototype evaded the assert and the type-claim refusal
// while its own seed message posted (2026-12-26 probe).
function snapshotNotification(input) {
  try { return snapshotObject(input, "notification"); } catch {
    fieldRefusal("notification", "a readable notification object"); }
}
// The exact field set buildNotification produces. An unknown
// extra field rode the json payload — and the deliverWebhook
// POST — unvalidated (a seed, a nested seed object) while every
// known field was shape-checked (2026-12-26 probe); refuse
// named, field name never echoed (it may be the seed itself).
const NOTIFICATION_FIELDS = new Set([
  "type", "event", "vault", "requestId", "amountStroops",
  "amountXlm", "merchant", "expiresLedger", "ledgersRemaining",
  "ledger", "txHash", "at", "source", "message", "approveHint",
  "rejectHint", "jsHint",
]);
function assertHandBuiltNotification(input) {
  const n = snapshotNotification(input);
  // Every key the snapshot carries, enumerable or not, symbol or
  // string: a non-enumerable extra rode the returned snapshot
  // past the enumerable-only check (2026-12-26 probe).
  for (const k of Reflect.ownKeys(n))
    // toJSON is snapshotObject's pre-shadow (non-enumerable
    // undefined; a supplied toJSON never rides the snapshot),
    // not a carried field.
    if (k !== "toJSON" && !NOTIFICATION_FIELDS.has(k))
      fieldRefusal("notification",
        "only the fields buildNotification produces");
  assertVaultId(n.vault, "notification vault");
  if (n.type !== undefined && n.type !== "tollgate.approval")
    fieldRefusal("notification type", "tollgate.approval");
  // Present fields only: buildNotification's required-field check
  // runs on the fields actually carried, defaults filling the rest
  // with honest placeholders that cannot mask a junk present value.
  assertNotificationFields("notification", {
    action: n.event ?? "approved",
    id: n.requestId ?? 0,
    to: n.merchant ?? n.vault,
    expiresLedger: n.expiresLedger ?? null,
    ledger: n.ledger ?? null,
    txHash: n.txHash ?? null,
    at: n.at ?? null,
    source: n.source ?? "event",
    ledgersRemaining: n.ledgersRemaining ?? null,
  });
  // Chain amounts are never negative: a hand-built -5 stroops /
  // -0.0000005 XLM pair posted "wants -5 XLM" verbatim under the
  // old -? caliber (2026-12-24 probe).
  if (n.amountStroops !== undefined
      && !(typeof n.amountStroops === "string"
        && /^\d{1,128}$/.test(n.amountStroops)
        && BigInt(n.amountStroops).toString() === n.amountStroops))
    fieldRefusal("notification amountStroops",
      "a canonical non-negative integer stroops string");
  if (n.amountXlm !== undefined
      && !(typeof n.amountXlm === "string"
        && /^\d{1,128}(\.\d{1,7})?$/.test(n.amountXlm)
        && (n.amountStroops === undefined
          || fromStroops(n.amountStroops) === n.amountXlm)))
    fieldRefusal("notification amountXlm",
      "the exact XLM decimal for amountStroops");
  // No \b around the seed shape: "x<seed>" / "<seed>x" slipped the
  // word-boundary anchor into the webhook payload (2026-12-24 probe).
  if (n.message !== undefined
      && !(typeof n.message === "string" && n.message.length <= 1000
        && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/.test(n.message)
        && !/S[A-Z2-7]{55}/.test(n.message)))
    fieldRefusal("notification message",
      "plain text without control/bidi characters or a secret seed");
  // Hints are derived, never free text: a carried hint must be
  // byte-identical to the command buildNotification synthesizes
  // for this vault/event/id (absent stays absent; resolved events
  // carry none and the payload synthesizes them).
  const cli = (fn) =>
    `stellar contract invoke --id ${n.vault} --source <owner-key> --network testnet -- ${fn} --id ${n.requestId}`;
  const expected = {
    approveHint: n.event === "requested" || n.event === "expiring"
      ? cli("approve_spend") : undefined,
    rejectHint: n.event === "requested" || n.event === "expiring"
      || n.event === "expired" ? cli("reject_spend") : undefined,
    jsHint: n.event === "requested" || n.event === "expiring"
      ? `approveSpend({ contractId: "${n.vault}", ownerKeypair, id: ${n.requestId} }) / rejectSpend({ contractId: "${n.vault}", ownerKeypair, id: ${n.requestId} }) from src/vault.js`
      : n.event === "expired"
        ? `rejectSpend({ contractId: "${n.vault}", ownerKeypair, id: ${n.requestId} }) from src/vault.js`
        : undefined,
  };
  for (const name of ["approveHint", "rejectHint", "jsHint"]) {
    const hint = n[name];
    if (hint !== undefined && hint !== expected[name])
      fieldRefusal(`notification ${name}`,
        "the exact command synthesized for this vault, event and request id");
  }
  // A known field carried non-enumerably (prototype getter,
  // defineProperty) validated above but would vanish from the
  // JSON payload — a vault-less-looking approval body. Make it
  // enumerable in buildNotification's field order; enumerable
  // fields keep their supplied order and bytes.
  const order = [...NOTIFICATION_FIELDS];
  const keys = Reflect.ownKeys(n);
  const moved = keys.filter((k) =>
    !Object.getOwnPropertyDescriptor(n, k).enumerable
    && n[k] !== undefined);
  if (!moved.length) return n;
  const rest = keys.filter((k) => !moved.includes(k));
  for (const k of moved.sort(
      (a, b) => order.indexOf(a) - order.indexOf(b))) {
    const at = rest.findIndex((r) => order.indexOf(r) > order.indexOf(k));
    rest.splice(at === -1 ? rest.length : at, 0, k);
  }
  const out = {};
  for (const k of rest)
    Object.defineProperty(out, k, { value: n[k],
      enumerable: moved.includes(k)
        || Object.getOwnPropertyDescriptor(n, k).enumerable,
      writable: true, configurable: true });
  return out;
}

// The containers carrying those fields get the same discipline
// (2026-12-24 probe): a string/object/number events or pending
// container and null/undefined elements crashed planNotifications
// unnamed, string/number/array event elements were silently
// dropped, a 200k-element container built 200k notifications, a
// string vaultState.seen became a char-wise Set (an already-
// notified request re-notified), numeric/object seen crashed
// unnamed, junk seen elements (a seed string, BigInt, objects)
// rode into the persisted state file, seeded:"yes" reseeded and
// swallowed the backlog, and fetchPending returning null crashed
// runOnce after delivery (pending.length) so dedupe never saved
// and the notice re-sent next poll. Honest bounds: the indexer
// pages at most 500x1000 events and a pending queue is one
// contract Vec, so 100k each is far past honest; persisted seen
// is sliced to MAX_SEEN_KEYS on save, so 10k accepted is 10x
// honest. Refuse named, value never echoed.
const MAX_EVENTS = 100_000;
const MAX_PENDING = 100_000;
const MAX_SEEN_ACCEPTED = 10_000;
const isObjectElement = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function assertContainer(label, value, max, { allowNull = true } = {}) {
  if (value == null && allowNull) return [];
  // Bounded snapshot before the hole/object walk (2026-12-26
  // spread probe): the index loop ran ahead of the length
  // bound, so a sparse huge events list walked hang, and the
  // raw array was re-read by the caller's .map (element flip).
  // Holes densify to undefined in the snapshot and refuse as
  // non-objects, as the hole check refused them before.
  let snap = null;
  try {
    if (Array.isArray(value)) snap = snapshotArray(value, label, max);
  } catch { snap = null; }
  if (!snap || snap.some((e) => !isObjectElement(e)))
    fieldRefusal(label,
      `an array of at most ${max} objects${allowNull ? " or null" : ""}`);
  return snap;
}
const SEEN_KEY_RE =
  /^(requested|expiring|expired|approved|rejected):(0|[1-9]\d*)$/;
const isSeenKey = (k) => {
  const m = typeof k === "string" ? SEEN_KEY_RE.exec(k) : null;
  return m !== null && Number.isSafeInteger(Number(m[2]));
};
const isSeenList = (seen) => {
  if (!Array.isArray(seen) || seen.length > MAX_SEEN_ACCEPTED) return false;
  for (let i = 0; i < seen.length; i++)
    if (!(i in seen) || !isSeenKey(seen[i])) return false;
  return true;
};
/** Direct-feed vaultState (planNotifications): absent means a
 *  fresh vault; present fields must have the shapes loadState
 *  already requires of the state file. */
function assertVaultState(vaultState) {
  if (vaultState == null) return { seen: [], seeded: false };
  if (!isObjectElement(vaultState))
    fieldRefusal("planNotifications vaultState", "a state object or null");
  // Snapshot: a throwing getter threw the seed itself (2026-12-25).
  let seen, seeded;
  try { seen = vaultState.seen; seeded = vaultState.seeded; }
  catch { fieldRefusal("planNotifications vaultState",
    "a readable state object"); }
  // Seen elements read once into the copy that dedupes: checking
  // then spreading re-read them (flip seed into the seen set).
  let seenCopy = [];
  if (seen !== undefined) {
    if (!Array.isArray(seen) || seen.length > MAX_SEEN_ACCEPTED)
      fieldRefusal("planNotifications vaultState.seen",
        `an array of at most ${MAX_SEEN_ACCEPTED} dedupe keys (action:requestId)`);
    for (let i = 0; i < seen.length; i++) {
      const k = seen[i];
      if (!(i in seen) || !isSeenKey(k))
        fieldRefusal("planNotifications vaultState.seen",
          `an array of at most ${MAX_SEEN_ACCEPTED} dedupe keys (action:requestId)`);
      seenCopy.push(k);
    }
  }
  if (seeded !== undefined && typeof seeded !== "boolean")
    fieldRefusal("planNotifications vaultState.seeded", "a boolean");
  return { seen: seenCopy, seeded: seeded === true };
}

// ---- webhook routing --------------------------------------------------

// Stellar contract ids: "C" + 55 base32 chars. A --webhook value of
// the form <vault>=<url> is a dedicated route for that vault; a bare
// http(s) URL is the global fallback. Anything else is a config
// error — reported without echoing the value, since webhook URLs
// carry secret tokens.
export const VAULT_ID_RE = /^C[A-Z2-7]{55}$/;

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

function assertWebhookUrl(url, label) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = null; }
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(`${label} must be an http(s) URL (value not echoed: webhook URLs are secret)`);
  }
  // The URL itself is the credential (Slack/Discord tokens ride in
  // the path) and the payload names vault/merchant/amount, so the
  // facilitator endpoint's transport rule applies here too: https
  // required, plaintext http only to a loopback receiver/mock.
  if (parsed.protocol === "http:" && !LOOPBACK_HOST.test(parsed.hostname)) {
    throw new Error(
      `${label} must be https (http is only allowed for a loopback webhook): ` +
      `the secret webhook URL and approval payload must never travel in cleartext ` +
      `(value not echoed)`);
  }
  return url;
}

/** Parse a dedicated-webhook mapping value into {vaultId: url}.
 *  Accepts one "<vault>=<url>" or several separated by commas,
 *  semicolons, or newlines (a comma inside a URL only separates when
 *  a new "<vault>=" follows it). Throws on any malformed entry. */
export function parseWebhookMap(value, label = "--webhook") {
  const entries = String(value ?? "")
    .split(/[,;\n]\s*(?=C[A-Z2-7]{55}=)|[;\n]\s*/)
    .map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`${label} needs <vault>=<url> entries`);
  }
  const map = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    const vault = eq > 0 ? entry.slice(0, eq).trim() : "";
    const url = eq > 0 ? entry.slice(eq + 1).trim() : "";
    if (!VAULT_ID_RE.test(vault) || !url) {
      throw new Error(
        `${label} entry must be <vault>=<url> with a C… contract id ` +
        `(value not echoed: webhook URLs are secret)`);
    }
    assertVaultId(vault, `${label} entry vault`); // checksum, not just shape
    map[vault] = assertWebhookUrl(url, `${label} for vault ${vault}`);
  }
  return guardJsonTree(map);
}

/** Normalize a webhookByVault option (plain object or Map) and
 *  validate it against the vaults actually being watched: a route
 *  for an unwatched vault is a config error, not a silent no-op. */
export function normalizeWebhookByVault(webhookByVault, vaults = null) {
  if (!webhookByVault) return guardJsonTree({});
  // Bounded entries (2026-12-26 spread probe): a Map with an
  // overridden entries() yielded forever into the spread, a
  // huge-ownKeys object hung Object.entries, and an infinite
  // vaults iterator hung new Set(vaults) below. The intrinsic
  // Map iterator reads the real entries; budgets match
  // snapshotObject's field bound (honest routes: one per
  // watched vault, dozens).
  let entries;
  if (webhookByVault instanceof Map) {
    if (webhookByVault.size > 10_000)
      throw new Error("webhookByVault must be a readable object " +
        "of at most 10000 fields; value not echoed");
    entries = [...Map.prototype.entries.call(webhookByVault)];
  } else if (typeof webhookByVault === "object"
      && !Array.isArray(webhookByVault)) {
    entries = Object.entries(snapshotObject(webhookByVault,
      "webhookByVault"));
  } else {
    throw new Error("webhookByVault must be a readable object; " +
      "value not echoed");
  }
  const map = {};
  for (const [vault, url] of entries) {
    // Checksum shape, value never echoed: the key may be a pasted
    // secret seed (the old refusal echoed it whole).
    assertVaultId(vault, "dedicated webhook key");
    map[vault] = assertWebhookUrl(url, `dedicated webhook for vault ${vault}`);
  }
  if (vaults) {
    if (!Array.isArray(vaults))
      throw new Error("vaults must be a readable array of vault " +
        "contract ids; value not echoed");
    const watched = new Set(snapshotArray(vaults, "vaults", 10_000));
    const unknown = Object.keys(map).filter((v) => !watched.has(v));
    if (unknown.length) {
      throw new Error(
        `dedicated webhook configured for vault(s) not being watched: ` +
        `${unknown.map(echoArg).join(", ")} — add them with --vault or remove the route`);
    }
  }
  return guardJsonTree(map);
}

/** The webhook a vault's notifications go to: its dedicated route
 *  when configured, else the global fallback, else null. */
export function resolveWebhook(vault, { webhookUrl = null, webhookByVault = {} } = {}) {
  assertVaultId(vault, "resolveWebhook vault");
  return webhookByVault?.[vault] ?? webhookUrl ?? null;
}

// Strict decimal only, as in ttl-keeper's ledgerArg: Number() would
// also accept 1e5, 0x10, 1.5 and Infinity — an Infinity interval
// polls once then sleeps forever (a watcher that looks alive and
// never notifies again), an Infinity lookback clamps startLedger
// to 1 and rescans all history every poll.
function positiveIntArg(name, value, max = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(String(value)) || Number(value) <= 0
      || Number(value) > max) {
    throw new Error(`${name} must be a positive integer, got ${echoArg(value)}`);
  }
  return Number(value);
}

// Env text config: empty means unset (the deployment default then
// applies), but set-but-blank is a config error — a blank
// TOLLGATE_SOURCE_ACCOUNT used to survive as "" (not nullish, so it
// blocked the deployment default) and runOnce then skipped the
// pending-queue check silently; a blank state path only failed
// later with an unnamed "no state path".
function envText(env, name) {
  const v = env[name];
  if (v === undefined || v === "") return null;
  if (!String(v).trim()) {
    throw new Error(`${name} is set but blank; fix it or unset it`);
  }
  return String(v).trim();
}

export function parseArgs(argv, env = process.env) {
  // Deploy/lint convention: argv is an array of strings.
  // Unvalidated, an evil element's toString was called and its
  // marker echoed (a throwing one rethrew raw), a Symbol
  // description rode the refusal, null/number elements crashed
  // unnamed in next(), and a startsWith/trim object in --state
  // value position was accepted as the state path itself
  // (2026-12-26 probe).
  // Bounded snapshot, not [...argv] (2026-12-26 spread probe).
  argv = snapshotArgv(argv, "parseArgs argument argv");
  // Env fields read once: TOLLGATE_VAULT flipped between the
  // set-but-empty check and the vault list build.
  const envSnap = {};
  for (const k of ["TOLLGATE_VAULT", "TOLLGATE_NOTIFY_WEBHOOK",
      "TOLLGATE_NOTIFY_WEBHOOKS", "TOLLGATE_NOTIFY_FORMAT",
      "TOLLGATE_NOTIFY_STATE", "TOLLGATE_SOURCE_ACCOUNT"])
    envSnap[k] = env[k];
  env = envSnap;
  // A TOLLGATE_VAULT that is set but parses to no ids (",", spaces)
  // is a config error, not "watch the deployment demo vault":
  // silently falling back reports the wrong vault healthy while
  // the intended vault's approvals go unannounced (same guard as
  // ttl-keeper). An empty string still means unset.
  if (env.TOLLGATE_VAULT && !parseVaultList(env.TOLLGATE_VAULT).length) {
    throw new Error(
      "TOLLGATE_VAULT is set but names no vault contract id; " +
      "fix it or unset it (unset watches the deployment default)");
  }
  const opts = {
    once: false,
    notifyHistory: false,
    intervalSec: DEFAULT_INTERVAL_SEC,
    lookbackLedgers: 120_000,
    // --vault is repeatable and comma-separable; TOLLGATE_VAULT may
    // also list several ids comma-separated. `vault` stays as the
    // first id for single-vault callers.
    vaults: parseVaultList(env.TOLLGATE_VAULT),
    vault: null,
    // Global fallback webhook; per-vault routes (below) win for
    // their vault. --webhook <url> sets the global one (legacy),
    // --webhook <vault>=<url> adds/replaces one vault's route.
    webhookUrl: env.TOLLGATE_NOTIFY_WEBHOOK
      ? assertWebhookUrl(env.TOLLGATE_NOTIFY_WEBHOOK, "TOLLGATE_NOTIFY_WEBHOOK")
      : null,
    webhookByVault: env.TOLLGATE_NOTIFY_WEBHOOKS
      ? parseWebhookMap(env.TOLLGATE_NOTIFY_WEBHOOKS, "TOLLGATE_NOTIFY_WEBHOOKS")
      : {},
    webhookFormat: env.TOLLGATE_NOTIFY_FORMAT ?? null,
    statePath: envText(env, "TOLLGATE_NOTIFY_STATE") ?? DEFAULT_STATE_PATH,
    sourceAccount: envText(env, "TOLLGATE_SOURCE_ACCOUNT"),
    help: false,
  };
  let vaultFlagSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Missing or flag-like values fail closed, named (as report.js /
    // ttl-keeper.js do): `--vault --once` used to swallow the flag
    // as a vault id and flip a one-shot poll into a resident watcher
    // on a bogus vault; `--state --once` wrote state to a file
    // literally named --once.
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new Error(`${a} needs a value (try --help)`);
      }
      i++;
      return v;
    };
    const nextText = () => {
      const v = next();
      if (!v.trim()) throw new Error(`${a} needs a non-blank value`);
      return v.trim();
    };
    if (a === "--once") opts.once = true;
    else if (a === "--notify-history") opts.notifyHistory = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--vault") {
      // First --vault replaces the env list; later ones append. A
      // value naming no ids (",", "") must not zero the list into
      // the deployment-default fallback in main().
      const raw = next();
      const ids = parseVaultList(raw);
      if (!ids.length) {
        throw new Error(
          `--vault needs at least one vault contract id, got ${echoArg(JSON.stringify(raw))}`);
      }
      opts.vaults = vaultFlagSeen ? [...opts.vaults, ...ids] : ids;
      vaultFlagSeen = true;
    }
    else if (a === "--webhook") {
      const value = next();
      if (/^https?:\/\//i.test(value)) {
        opts.webhookUrl = assertWebhookUrl(value, "--webhook");
      } else {
        // <vault>=<url> dedicated route(s); malformed values throw
        // here instead of being silently treated as a global URL.
        Object.assign(opts.webhookByVault, parseWebhookMap(value, "--webhook"));
      }
    }
    else if (a === "--webhook-format") opts.webhookFormat = next();
    else if (a === "--state") opts.statePath = nextText();
    else if (a === "--source-account") opts.sourceAccount = nextText();
    else if (a === "--interval") opts.intervalSec = positiveIntArg("--interval", next());
    else if (a === "--lookback-ledgers") {
      // Ledger counts are u32 on-chain; beyond that the subtraction
      // in fetchVaultEvents just clamps to genesis.
      opts.lookbackLedgers = positiveIntArg("--lookback-ledgers", next(), 0xffffffff);
    }
    else throw new Error(`unknown argument: ${echoArg(a)} (try --help)`);
  }
  opts.vaults = [...new Set(opts.vaults)]; // dedupe, keep order
  // Final list only: a first --vault replaces the env list wholesale,
  // so an explicitly overridden junk env value is not consulted.
  assertVaultIds(opts.vaults, "--vault / TOLLGATE_VAULT entry");
  opts.vault = opts.vaults[0] ?? null;
  // A dedicated route for a vault that is not being watched is a
  // config error, never a silent no-op. When no vault is named here
  // the deployment default is resolved in main()/runOnce(), which
  // re-validates against the final list.
  if (opts.vaults.length) {
    opts.webhookByVault = normalizeWebhookByVault(opts.webhookByVault, opts.vaults);
  }
  if (opts.webhookFormat !== null && !WEBHOOK_FORMATS.includes(opts.webhookFormat)) {
    throw new Error(
      `--webhook-format / TOLLGATE_NOTIFY_FORMAT must be one of ${WEBHOOK_FORMATS.join("|")}, got ${echoArg(opts.webhookFormat)}`);
  }
  if (!(opts.intervalSec > 0)) throw new Error("--interval must be a positive number of seconds");
  if (!(opts.lookbackLedgers > 0)) throw new Error("--lookback-ledgers must be positive");
  return guardJsonTree(opts);
}

export const HELP = `Tollgate approval notifier — tell the owner a large spend is waiting.

  node src/notify.js [--once] [--interval <sec>]
                     [--vault <contractId>[,<contractId>…]]… (repeatable)
                     [--webhook <url>]… (global fallback; repeatable)
                     [--webhook <contractId>=<url>]… (dedicated per vault)
                     [--webhook-format slack|discord|json]
                     [--state <path>] [--source-account <G…>]
                     [--lookback-ledgers <n>] [--notify-history]

Env: TOLLGATE_VAULT (comma-separated for several vaults),
     TOLLGATE_NOTIFY_WEBHOOK (global fallback webhook),
     TOLLGATE_NOTIFY_WEBHOOKS (<contractId>=<url>,<contractId>=<url>
     dedicated webhooks), TOLLGATE_NOTIFY_FORMAT,
     TOLLGATE_NOTIFY_STATE, TOLLGATE_SOURCE_ACCOUNT,
     TOLLGATE_RPC_URL (own Soroban RPC provider, https; http only
     loopback — unset reads the public testnet endpoint; junk
     refuses startup named, value never echoed). Without --vault,
     the vault in demo/approval-deployment.json is watched. Vault
     ids must be checksum C… contract ids; anything else (a typo, an
     account id, a pasted secret seed) refuses at startup, value
     never echoed. Several
     vaults are polled concurrently in one process, each with its own
     dedupe state; one vault's RPC failure does not block or delay
     the others. A vault with a dedicated webhook posts there; the
     rest fall back to the global webhook. A dedicated route naming
     a vault that is not being watched, or any malformed webhook
     value, fails at startup instead of being ignored. Webhook
     payloads adapt to each target URL: hooks.slack.com gets Slack
     text/blocks, discord.com/api/webhooks gets Discord
     content/embeds, anything else the generic notification JSON;
     --webhook-format / TOLLGATE_NOTIFY_FORMAT overrides detection
     for every target. A pending request re-notifies once as
     "expiring" ~1 h (720 ledgers) before its approval window ends,
     and once as "expired" if it lapses undecided. Notifications are JSON
     lines on stdout; errors are JSON lines on stderr. Exit code 2
     in --once mode means a notification could not be delivered or a
     vault could not be polled (both retry next run).`;

/** Default vault + a funded source account for get_pending simulation,
 *  from the deployment evidence files (public ids only, no secrets). */
export function deploymentDefaults(demoDir = null) {
  for (const name of ["approval-deployment.json", "vault-deployment.json"]) {
    let text;
    try {
      text = readTextFileBounded(demoDir
        ? join(demoDir, name)
        : fileURLToPath(new URL(`../demo/${name}`, import.meta.url)),
        `demo/${name}`, { parentMustNotBeSymlink: true });
    } catch (e) {
      if (e?.code === "ENOENT") continue; // absent file: try the next
      throw new Error(`demo/${name} could not be read (${sanitizeErrorText(e)})`);
    }
    // Present-but-broken refuses named (2026-12-22 probe: a malformed
    // approval-deployment.json silently fell back to watching the
    // vault-deployment vault, and an account id was accepted as the
    // vault). Shared deployment validation kind-checks contractId
    // and owner/agent/merchant/token when present.
    const d = validateVaultDeployment(
      parseDemoJson(text, `demo/${name}`), `demo/${name}`,
      { require: ["contractId"] });
    return guardJsonTree({ vault: d.contractId,
      sourceAccount: d.owner ?? d.agent ?? null });
  }
  return guardJsonTree({ vault: null, sourceAccount: null });
}

// ---- state (dedupe) -------------------------------------------------

// Parent-directory identity pinned at first load/save per state path:
// the state parent may legitimately be a symlink, so a parent swapped
// for a symlink to another directory between saves is otherwise
// indistinguishable from the legitimate link and the tmp+rename would
// land in (and overwrite a namesake in) the swapped-in directory
// (2026-12-27 TOCTOU probe). A changed identity refuses named; an
// operator who really moved the state directory restarts the daemon.
const pinnedStateParents = new Map();
function pinStateParent(statePath) {
  let id;
  try {
    const { dev, ino } = statSync(dirname(statePath));
    id = { dev, ino };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const pinned = pinnedStateParents.get(statePath);
  if (pinned && (pinned.dev !== id.dev || pinned.ino !== id.ino))
    throw new Error(
      "refusing to write notify state: its parent directory changed " +
      "identity since startup (a concurrent swap could redirect the " +
      "state write into another directory); if the state directory " +
      "was moved deliberately, restart notify (nothing was written)");
  if (!pinned) pinnedStateParents.set(statePath, id);
  return pinned ?? id;
}

export function loadState(statePath) {
  pinStateParent(statePath);
  // A dangling symlink is present-as-link: fall through so the read
  // refuses it named instead of silently starting fresh state.
  let present = existsSync(statePath);
  if (!present) { try { lstatSync(statePath); present = true; } catch {} }
  if (!present)
    return guardJsonTree({ version: 1, vaults: {} });
  let text;
  try {
    text = readTextFileBounded(statePath, "notify state file");
  } catch (e) {
    // Never silently reset: that would re-notify the whole backlog.
    throw new Error(`notify state file ${echoArg(statePath)} is unreadable (${sanitizeErrorText(e)}); fix or delete it explicitly`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // No V8 excerpt: the parse error quotes the file head, which
    // leaked a seed-shaped prefix (2026-12-24 probe).
    throw new Error(`notify state file ${echoArg(statePath)} is unreadable (not valid JSON); fix or delete it explicitly`);
  }
  const badShape = () => new Error(
    `notify state file ${echoArg(statePath)} has an unknown format; fix or delete it explicitly`);
  if (parsed?.version !== 1 || typeof parsed.vaults !== "object"
      || parsed.vaults === null || Array.isArray(parsed.vaults)) {
    throw badShape();
  }
  // Per-vault shape (2026-12-22 probe): vaults:[] passed and dedupe
  // state silently vanished on save (array props do not serialize),
  // seen-as-string became a char-wise Set, seeded:"yes" reseeded
  // and could swallow the backlog — all re-notify/spam or silence
  // instead of a named refusal.
  // Vault keys are ids, not free text: a junk key (a seed persisted
  // before the boundary check, a hand-edited typo) used to load and
  // re-persist forever while its dedupe state matched no watched
  // vault. Refuse named, value never echoed.
  try {
    assertVaultIds(Object.keys(parsed.vaults),
      `notify state file ${echoArg(statePath)} vault key`);
  } catch (e) {
    throw new Error(`${e.message}; fix or delete the state file explicitly`);
  }
  // Unknown fields never re-persist: a hand-edited note carrying a
  // seed used to load and save back forever (2026-12-25 probe).
  if (Object.keys(parsed).some((k) => k !== "version" && k !== "vaults"))
    throw badShape();
  for (const state of Object.values(parsed.vaults)) {
    if (!state || typeof state !== "object" || Array.isArray(state)) throw badShape();
    if (Object.keys(state).some((k) =>
      !["seen", "seeded", "cursorLedger", "updatedAt"].includes(k)))
      throw badShape();
    if (state.updatedAt !== undefined && !isAt(state.updatedAt))
      throw badShape();
    // Seen keys are dedupe keys this process minted (action:id),
    // never free text: a seed/junk/oversize key used to load and
    // re-persist forever. Same shape planNotifications requires.
    if (state.seen !== undefined && !isSeenList(state.seen))
      throw badShape();
    if (state.seeded !== undefined && typeof state.seeded !== "boolean")
      throw badShape();
    if (state.cursorLedger !== undefined && !isCursorLedger(state.cursorLedger))
      throw badShape();
  }
  return guardJsonTree(parsed);
}

export function saveState(statePath, state) {
  // Same shapes loadState requires, enforced before anything is
  // written: a direct-feed seed key/seen/extra field used to
  // persist verbatim (2026-12-25 probe). Value never echoed.
  const bad = () => fieldRefusal("notify state",
    "a version-1 state object with C… vault keys and dedupe-key seen lists");
  if (!isObjectElement(state)) bad();
  // Validate and write the same snapshot (2026-12-26 probe): a
  // seen getter flipped a seed between validation and the
  // JSON.stringify that persisted it. Key order preserved.
  // Bounded snapshots, not bare spreads (2026-12-26 spread
  // probe): {...state} walked a huge-ownKeys Proxy and
  // [...copy.seen] densified/iterated a sparse/infinite seen
  // before isSeenList could bound either. Seen budget is
  // MAX_SEEN_ACCEPTED, the same bound validation enforces.
  // shadowPollution, not delete (2026-12-27 probe):
  // snapshotObject already drops a caller toJSON, so deleting
  // snap.toJSON removed only the pollution shadow — under
  // pre-existing Object.prototype.toJSON pollution the persisted
  // file was the polluted shape, not the validated state.
  let snap;
  try {
    snap = snapshotObject(state, "notify state");
    shadowPollution(snap);
    if (isObjectElement(snap.vaults)) {
      snap.vaults = snapshotObject(snap.vaults, "notify state vaults");
      shadowPollution(snap.vaults);
      for (const k of Object.keys(snap.vaults)) {
        const v = snap.vaults[k];
        if (isObjectElement(v)) {
          const copy = snapshotObject(v, "notify state vault");
          shadowPollution(copy);
          if (Array.isArray(copy.seen))
            copy.seen = snapshotArray(copy.seen,
              "notify state seen", MAX_SEEN_ACCEPTED);
          snap.vaults[k] = copy;
        }
      }
    }
  } catch { bad(); }
  state = snap;
  if (state.version !== 1
      || !isObjectElement(state.vaults)
      || Object.keys(state).some((k) => k !== "version" && k !== "vaults"))
    bad();
  try { assertVaultIds(Object.keys(state.vaults), "notify state vault key"); }
  catch { bad(); }
  for (const v of Object.values(state.vaults)) {
    if (!isObjectElement(v)
        || Object.keys(v).some((k) =>
          !["seen", "seeded", "cursorLedger", "updatedAt"].includes(k))
        || (v.seen !== undefined && !isSeenList(v.seen))
        || (v.seeded !== undefined && typeof v.seeded !== "boolean")
        || (v.cursorLedger !== undefined && !isCursorLedger(v.cursorLedger))
        || (v.updatedAt !== undefined && !isAt(v.updatedAt)))
      bad();
  }
  mkdirSync(dirname(statePath), { recursive: true });
  const expectParentId = pinStateParent(statePath);
  const tmp = `${statePath}.tmp-${process.pid}`;
  // The tmp name is predictable: a pre-planted symlink there must never
  // be written through (it would overwrite the link target with state
  // JSON, and the rename would leave statePath itself a symlink to the
  // victim). O_EXCL create-new; stale/planted tmp is unlinked, not
  // followed (see src/safe-write.js).
  writeNewFileNoFollow(tmp, JSON.stringify(state, null, 2) + "\n",
    "notify state tmp", expectParentId ? { expectParentId } : {});
  // Anchored rename: a parent directory swapped after the tmp write
  // must not make the rename execute in another directory and
  // overwrite a namesake there (2026-12-27 TOCTOU probe).
  renameAnchoredSync(tmp, statePath, "notify state",
    expectParentId ? { expectParentId } : {}); // atomic rename
}

const eventKey = (action, id) => `${action}:${id}`;

// ---- notification shape ----------------------------------------------

export function buildNotification(input) {
  if (!isObjectElement(input))
    fieldRefusal("buildNotification argument", "a notification fields object");
  let vault, action, id, to, amount, expiresLedger, ledger, txHash, at,
    source, ledgersRemaining;
  try {
    ({ vault, action, id, to, amount, expiresLedger, ledger, txHash, at,
      source, ledgersRemaining = null } = input);
  } catch { fieldRefusal("buildNotification argument",
    "a readable notification fields object"); }
  assertVaultId(vault, "buildNotification vault");
  assertNotificationFields("buildNotification",
    { action, id, to, expiresLedger, ledger, txHash, at, source, ledgersRemaining });
  // Bound before allocating: amount arrives from indexer/pending
  // decoding, and BigInt(amount) first meant a giant amount string
  // allocated a giant BigInt before fromStroops' 128-digit bound
  // refused it, while junk died as an unnamed SyntaxError echoing
  // the input. fromStroops validates shape+magnitude (truncated
  // named errors) before any BigInt exists; padding/i128 stay exact.
  const amountXlm = fromStroops(amount);
  const amountStroops = BigInt(amount);
  // Chain amounts are never negative (indexer/pending decoders
  // refuse them); a direct-feed negative posted "wants -5 XLM"
  // verbatim (2026-12-24 probe). Value never echoed.
  if (amountStroops < 0n)
    throw new Error("buildNotification amount must be a "
      + "non-negative stroops amount; value not echoed");
  const cli = (fn) =>
    `stellar contract invoke --id ${vault} --source <owner-key> --network testnet -- ${fn} --id ${id}`;
  return shadowPollution({
    type: "tollgate.approval",
    event: action, // requested | expiring | expired | approved | rejected
    vault,
    requestId: id,
    amountStroops: amountStroops.toString(),
    amountXlm,
    merchant: to ?? null,
    expiresLedger: expiresLedger ?? null,
    ledgersRemaining: ledgersRemaining ?? null,
    ledger: ledger ?? null,
    txHash: txHash ?? null,
    at: at ?? null,
    source, // "event" (on-chain trail) | "pending" (live queue)
    message: action === "requested"
      ? `Approval needed: request #${id} wants ${amountXlm} XLM to ${to} from vault ${vault}` +
        (expiresLedger ? ` (expires at ledger ${expiresLedger})` : "") +
        `. Approve or reject it before it expires.`
      : action === "expiring"
        ? `Approval expiring soon: request #${id} wants ${amountXlm} XLM to ${to} from vault ${vault}` +
          ` and expires at ledger ${expiresLedger} (${ledgersRemaining} ledgers left` +
          `, ~${Math.max(1, Math.round((ledgersRemaining ?? 0) * 5 / 60))} min).` +
          ` Approve or reject it before it expires.`
        : action === "expired"
          ? `Approval expired: request #${id} (${amountXlm} XLM to ${to}) on vault ${vault}` +
            ` passed its expiry ledger ${expiresLedger} undecided; approving it now` +
            ` denies #17. Reject it to clear the queue, or have the agent re-request.`
          : `Approval ${action}: request #${id} (${amountXlm} XLM to ${to}) on vault ${vault}.`,
    ...(action === "requested" || action === "expiring" ? {
      approveHint: cli("approve_spend"),
      rejectHint: cli("reject_spend"),
      jsHint: `approveSpend({ contractId: "${vault}", ownerKeypair, id: ${id} }) / rejectSpend({ contractId: "${vault}", ownerKeypair, id: ${id} }) from src/vault.js`,
    } : action === "expired" ? {
      // No approve hint: it would only deny #17. Reject still works
      // (cleanup while paused/revoked/expired) and clears the corpse
      // get_pending keeps returning.
      rejectHint: cli("reject_spend"),
      jsHint: `rejectSpend({ contractId: "${vault}", ownerKeypair, id: ${id} }) from src/vault.js`,
    } : {}),
  });
}

/** Decide what to notify this poll. Pure: events/pending are the
 *  decoded shapes from indexer.js / vault.js getPending. Returns
 *  {notifications, markSeen, seededNow} — markSeen keys are recorded
 *  without (or after) notification; the caller only persists a
 *  notification's key once delivery succeeds. */
const EVENT_KINDS = new Set(
  ["approval", "spend", "owner", "denied", "revoked"]);
export function planNotifications(input) {
  if (!isObjectElement(input))
    fieldRefusal("planNotifications argument", "a plan fields object");
  let vault, events, pending, vaultState, notifyHistory, currentLedger,
    expiryReminderLedgers;
  try {
    ({ vault, events, pending, vaultState, notifyHistory = false,
      currentLedger = null,
      expiryReminderLedgers = DEFAULT_EXPIRY_REMINDER_LEDGERS } = input);
  } catch { fieldRefusal("planNotifications argument",
    "a readable plan fields object"); }
  assertVaultId(vault, "planNotifications vault");
  // "yes" replayed the whole backlog on first run (2026-12-25).
  if (typeof notifyHistory !== "boolean")
    fieldRefusal("planNotifications notifyHistory", "a boolean");
  // A junk clock must fail named, not silently disable reminders —
  // and a >u32 clock must not mark every pending request expired.
  // Values never echo (seed-shaped input rode the error verbatim).
  if (currentLedger != null && !isLedgerSequence(currentLedger))
    throw new Error("currentLedger must be a ledger sequence (integer 1..4294967295)");
  if (!isCursorLedger(expiryReminderLedgers))
    throw new Error("expiryReminderLedgers must be an integer between 0 and 4294967295");
  const { seen: seenKeys, seeded } = assertVaultState(vaultState);
  const seen = new Set(seenKeys);
  // Snapshot known fields at the boundary: a throwing getter threw
  // the seed itself, and an unknown kind was silently dropped — a
  // typo'd approval kind never notified (2026-12-25 probe). Known
  // non-approval indexer kinds stay context-only.
  const snapshotEvents = assertContainer(
    "planNotifications events", events, MAX_EVENTS).map((e) => {
    let kind;
    try { kind = e.kind; } catch {
      fieldRefusal("planNotifications event", "a readable decoded event object"); }
    if (!EVENT_KINDS.has(kind))
      fieldRefusal("planNotifications event kind",
        "one of approval|spend|owner|denied|revoked");
    if (kind !== "approval") return { kind };
    try {
      return { kind, action: e.action, id: e.id, to: e.to,
        amount: e.amount, expiresLedger: e.expiresLedger,
        ledger: e.ledger, txHash: e.txHash, at: e.at };
    } catch { fieldRefusal("planNotifications event",
      "a readable decoded event object"); }
  });
  const approvalEvents = snapshotEvents
    .filter((e) => e.kind === "approval")
    .sort((a, b) => (a.ledger - b.ledger) || (a.id - b.id));
  // Event action/id become dedupe keys even while seeding (no
  // notification is built then): junk there persisted a poisoned
  // seen key that could suppress the real event. On-chain approval
  // actions are requested|approved|rejected only — expiring/expired
  // are synthesized from the pending queue below. Remaining fields
  // are validated by buildNotification when a notice is queued.
  for (const e of approvalEvents) {
    if (!EVENT_ACTIONS.has(e.action))
      fieldRefusal("planNotifications event action",
        "one of requested|approved|rejected");
    if (!isRequestId(e.id))
      fieldRefusal("planNotifications event id",
        "a request id (safe integer >= 0)");
  }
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
    for (const e of approvalEvents) {
      const key = eventKey(e.action, e.id);
      if (!markSeen.includes(key)) markSeen.push(key);
    }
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
  const snapshotPending = assertContainer(
    "planNotifications pending", pending, MAX_PENDING).map((r) => {
    try {
      return { id: r.id, to: r.to, amountStroops: r.amountStroops,
        amount: r.amount, expiresLedger: r.expiresLedger,
        requestedLedger: r.requestedLedger };
    } catch { fieldRefusal("planNotifications pending entry",
      "a readable pending request object"); }
  });
  // A conflicting duplicate request id silently kept the first
  // amount (2026-12-25); an identical repeat still dedupes.
  const pendingById = new Map();
  for (const r of snapshotPending) {
    if (!isRequestId(r.id))
      fieldRefusal("planNotifications pending id",
        "a request id (safe integer >= 0)");
    const shape = JSON.stringify(r, (_, v) =>
      typeof v === "bigint" ? `bigint:${v}` : v);
    if (pendingById.has(r.id) && pendingById.get(r.id) !== shape)
      fieldRefusal("planNotifications pending",
        "a queue whose duplicate request ids agree");
    pendingById.set(r.id, shape);
  }
  for (const r of snapshotPending) {
    const remaining = currentLedger != null && Number.isInteger(r.expiresLedger)
      ? r.expiresLedger - currentLedger : null;
    if (remaining != null && remaining < 0) {
      // get_pending returns expired requests until pruned; telling
      // the owner to approve one "before it expires" would be a lie
      // (approve denies #17). Say it expired, once.
      queue(buildNotification({
        vault, action: "expired", id: r.id, to: r.to,
        amount: r.amountStroops ?? r.amount,
        expiresLedger: r.expiresLedger, ledger: r.requestedLedger ?? null,
        txHash: null, at: null, source: "pending",
        ledgersRemaining: remaining,
      }));
      continue;
    }
    const alreadyNotified = seen.has(eventKey("requested", r.id));
    queue(buildNotification({
      vault, action: "requested", id: r.id, to: r.to,
      amount: r.amountStroops ?? r.amount,
      expiresLedger: r.expiresLedger, ledger: r.requestedLedger ?? null,
      txHash: null, at: null, source: "pending",
    }));
    // Reminder only when the requested notice went out in an earlier
    // poll: first sight near expiry already alerts with the expiry
    // ledger named, and a second ping in the same poll is noise.
    if (remaining != null && remaining <= expiryReminderLedgers
        && alreadyNotified) {
      queue(buildNotification({
        vault, action: "expiring", id: r.id, to: r.to,
        amount: r.amountStroops ?? r.amount,
        expiresLedger: r.expiresLedger, ledger: r.requestedLedger ?? null,
        txHash: null, at: null, source: "pending",
        ledgersRemaining: remaining,
      }));
    }
  }
  return guardJsonTree({ notifications, markSeen, seededNow: !seeded });
}

// ---- delivery --------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Which payload shape a webhook endpoint expects. An explicit
 *  override (TOLLGATE_NOTIFY_FORMAT / --webhook-format) wins;
 *  otherwise Slack and Discord webhook URLs are recognized by host,
 *  and everything else gets the generic notification JSON. */
export function detectWebhookFormat(url, override = null) {
  if (override !== null && override !== undefined) {
    if (!WEBHOOK_FORMATS.includes(override)) {
      throw new Error(`webhook format must be one of ${WEBHOOK_FORMATS.join("|")}, got ${echoArg(override)}`);
    }
    return override;
  }
  let parsed;
  try { parsed = new URL(url); } catch { return "json"; }
  if (parsed.hostname === "hooks.slack.com") return "slack";
  if ((parsed.hostname === "discord.com" || parsed.hostname === "discordapp.com") &&
      parsed.pathname.startsWith("/api/webhooks")) return "discord";
  return "json";
}

const cliHint = (vault, fn, id) =>
  `stellar contract invoke --id ${vault} --source <owner-key> --network testnet -- ${fn} --id ${id}`;

/** Every key field, in every format: vault, request id, amount,
 *  merchant, expiry ledger, tx, and the approve/reject commands
 *  (synthesized for resolved events, whose JSON form omits them). */
function notificationFields(n) {
  return [
    ["Vault", n.vault],
    ["Request", `#${n.requestId} (${n.event})`],
    ["Amount", `${n.amountXlm} XLM (${n.amountStroops} stroops)`],
    ["Merchant", n.merchant ?? "—"],
    ["Expires at ledger", n.expiresLedger ?? "—"],
    ["Ledger", n.ledger ?? "—"],
    ["Tx", n.txHash ?? "—"],
  ];
}
const commandLines = (n) => n.event === "expired"
  // Approve would only deny #17; never synthesize it back in.
  ? [n.rejectHint ?? cliHint(n.vault, "reject_spend", n.requestId)]
  : [
    n.approveHint ?? cliHint(n.vault, "approve_spend", n.requestId),
    n.rejectHint ?? cliHint(n.vault, "reject_spend", n.requestId),
  ];

// Deep snapshot of a vaultless generic payload (2026-12-26
// probe): a class instance kept identity, so its toJSON/flip
// getter put a seed into the caller's stringify and the
// deliverWebhook POST; nested flip/toJSON fields and array
// payloads rode the same way under a plain top level. The walk
// freezes every enumerable field once (accessors read once,
// toJSON dropped at every level, extra array props dropped as
// JSON drops them) within a node/depth budget, and refuses
// circular/unreadable shapes named instead of letting a later
// stringify throw unnamed or run caller code. Exact builtin
// exotics whose JSON form ignores or lacks own fields (Date,
// primitive wrappers, Map/Set/RegExp/Promise/Error/ArrayBuffer/
// DataView with no own enumerable fields, Buffer) keep identity
// and bytes when no own toJSON shadows the builtin; anything
// else snapshots its own enumerable fields, which is exactly
// what JSON.stringify would have emitted for it. Honest generic
// JSON data is byte-identical; identity and prototype behavior
// are not preserved.
// util.types internal-slot checks, not prototype identity:
// a cross-realm Date/String wrapper missed the local-prototype
// sets and mangled to {} / an index object, changing the JSON
// bytes (2026-12-26 probe); a forged prototype/tag convicts
// nothing.
const genericBuiltinIdentity = (v) => types.isDate(v)
  || types.isBoxedPrimitive(v);
const genericBuiltinEmpty = (v) => types.isMap(v) || types.isSet(v)
  || types.isWeakMap(v) || types.isWeakSet(v) || types.isRegExp(v)
  || types.isPromise(v) || types.isNativeError(v)
  || types.isAnyArrayBuffer(v) || types.isDataView(v);
function snapshotGenericPayload(top) {
  let budget = 10000;
  // Sentinel, not a message match: a getter throwing a forged
  // refusal prefix must not ride its seed out through the catch.
  const refusals = new WeakSet();
  const refuse = (shape) => {
    const e = new Error(`notification must be ${shape}; ` +
      "value not echoed in case a secret seed was pasted");
    refusals.add(e);
    throw e;
  };
  const walk = (v, seen, depth) => {
    if (v === null || typeof v !== "object") return v;
    if (--budget < 0 || depth > 1000 || seen.has(v))
      refuse("a readable generic payload (acyclic, bounded size)");
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        const len = v.length;
        if (!Number.isSafeInteger(len) || len < 0 || len > budget)
          refuse("a readable generic payload (acyclic, bounded size)");
        budget -= len;
        const out = new Array(len);
        for (let i = 0; i < len; i++)
          if (i in v) out[i] = walk(v[i], seen, depth + 1);
        return shadowPollution(out);
      }
      const proto = Object.getPrototypeOf(v);
      const keys = Reflect.ownKeys(v);
      if (keys.length > budget)
        refuse("a readable generic payload (acyclic, bounded size)");
      budget -= keys.length;
      const descs = new Map(keys.map((k) =>
        [k, Object.getOwnPropertyDescriptor(v, k)]));
      const ownToJson = descs.has("toJSON");
      if (!ownToJson && (genericBuiltinIdentity(v)
          || (typeof Buffer !== "undefined" && Buffer.isBuffer(v))
          || (genericBuiltinEmpty(v)
            && ![...descs.values()].some((d) => d?.enumerable))))
        return v;
      const out = {};
      for (const k of keys) {
        if (k === "toJSON") continue;
        const d = descs.get(k);
        if (!d?.enumerable) continue;
        Object.defineProperty(out, k, {
          value: walk("value" in d ? d.value : v[k], seen, depth + 1),
          enumerable: true, writable: true, configurable: true });
      }
      // Polluted toJSON/absent fields shadowed (lint.js).
      return shadowPollution(out);
    } catch (e) {
      if (refusals.has(e)) throw e;
      refuse("a readable generic payload");
    } finally { seen.delete(v); }
  };
  return walk(top, new Set(), 0);
}

/** Render one notification in the endpoint's native payload shape:
 *  Slack text/blocks, Discord content/embeds, or the generic JSON
 *  notification as its validated snapshot. */
export function formatWebhookPayload(notification, format = "json") {
  const n = notification;
  if (format === "json") {
    // The validated snapshot is the payload, never the caller's
    // object by identity (2026-12-26 probe): identity let a flip
    // getter or own/prototype toJSON put a seed into the caller's
    // later JSON.stringify, after the assert had seen honest
    // values. Honest plain data stringifies byte-identical from
    // the snapshot; identity alone is gone. A vaultless generic
    // payload — plain, class instance, or array — deep-snapshots
    // the same way (getters freeze, toJSON drops at every level);
    // primitives and exact builtin exotics (Date, wrappers, an
    // empty Map) keep identity and bytes.
    if (!isObjectElement(n)) {
      let vault;
      try { vault = n?.vault; } catch {
        fieldRefusal("notification",
          "a readable notification object"); }
      if (vault !== undefined)
        fieldRefusal("notification",
          "an approval notification object");
      return Array.isArray(n) ? snapshotGenericPayload(n) : n;
    }
    // Exact builtin exotic top-level (local or cross-realm):
    // identity/bytes through the generic walk; snapshotObject
    // refuses exotics, so route before it. A vault claim on an
    // exotic still goes through the assert path and refuses.
    if ((genericBuiltinIdentity(n) || genericBuiltinEmpty(n)
        || (typeof Buffer !== "undefined" && Buffer.isBuffer(n)))
        && fieldValue(n, "vault") === undefined)
      return snapshotGenericPayload(n);
    const snap = snapshotNotification(n);
    if (snap.vault !== undefined)
      // The validated snapshot IS the payload here; pre-shadow
      // toJSON at this JSON boundary (snapshotObject itself
      // carries no pre-shadow — lint.js).
      return shadowPollution(assertHandBuiltNotification(snap));
    // Claiming our type without a vault is an approval shape
    // evading validation (vault flipping undefined->valid at
    // stringify time, or the claim carried on the prototype),
    // not a generic payload.
    if (snap.type === "tollgate.approval")
      fieldRefusal("notification vault",
        "a valid C… contract id (checksum StrKey)");
    // Walk the snapshot, not the original: top-level fields were
    // already read once into it, and a second read is the flip.
    // An exact builtin exotic has no fields in the snapshot and
    // keeps identity through the walk's own check.
    return snapshotGenericPayload(snap);
  }
  // Slack/Discord shapes are approval notifications, never generic:
  // a vaultless seed message rode them verbatim (2026-12-25 probe).
  if (!isObjectElement(n) || n.vault === undefined)
    fieldRefusal("notification",
      "an approval notification with a vault for slack/discord formats");
  const snap = assertHandBuiltNotification(n);
  const fields = notificationFields(snap);
  const commands = commandLines(snap).join("\n");
  if (format === "slack") {
    return guardJsonTree({
      text: `${snap.message}\n` +
        fields.map(([k, v]) => `${k}: ${v}`).join("\n") +
        (snap.event === "expired"
          ? `\nReject: ${commandLines(snap)[0]}`
          : `\nApprove: ${commandLines(snap)[0]}\nReject: ${commandLines(snap)[1]}`),
      blocks: [
        {
          type: "header",
          text: {
            type: "plain_text",
            text: snap.event === "requested"
              ? `Tollgate approval needed: request #${snap.requestId}`
              : snap.event === "expiring"
                ? `Tollgate approval expiring soon: request #${snap.requestId}`
                : `Tollgate approval ${snap.event}: request #${snap.requestId}`,
          },
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: snap.message },
          fields: fields.map(([k, v]) => ({ type: "mrkdwn", text: `*${k}:*\n${v}` })),
        },
        {
          type: "section",
          text: { type: "mrkdwn", text: `*Approve / reject:*\n\`\`\`\n${commands}\n\`\`\`` },
        },
      ],
    });
  }
  if (format === "discord") {
    return guardJsonTree({
      content: snap.message,
      embeds: [{
        title: snap.event === "requested"
          ? `Tollgate approval needed: request #${snap.requestId}`
          : snap.event === "expiring"
            ? `Tollgate approval expiring soon: request #${snap.requestId}`
            : `Tollgate approval ${snap.event}: request #${snap.requestId}`,
        description: snap.message,
        color: snap.event === "requested" || snap.event === "expiring" ? 0xf5a623
          : snap.event === "approved" ? 0x2ecc71 : 0xe74c3c,
        fields: [
          ...fields.map(([k, v]) => ({ name: k, value: String(v), inline: true })),
          { name: "Approve / reject", value: `\`\`\`\n${commands}\n\`\`\``, inline: false },
        ],
        footer: { text: `tollgate.approval · ${snap.event} · via ${snap.source}` },
      }],
    });
  }
  throw new Error(`webhook format must be one of ${WEBHOOK_FORMATS.join("|")}, got ${echoArg(format)}`);
}

/** Stable dedupe identity for one approval event, or null for a
 *  notification without the identifying fields. Delivery is
 *  at-least-once (a timeout after the receiver processed the POST
 *  re-sends), so every attempt — and every later poll's retry —
 *  carries the same Idempotency-Key / X-Tollgate-Event-Id and the
 *  receiver can drop duplicates instead of re-alerting the owner. */
export function notificationEventId(notification) {
  if (!notification || (typeof notification !== "object"
      && typeof notification !== "function")) return null;
  // Snapshot first, mint from the snapshot: destructuring then
  // asserting re-read vault, so a seed first read minted the
  // Idempotency-Key while the assert saw a valid vault
  // (2026-12-26 probe). The id rides headers; junk must refuse
  // named instead of minting a header carrying it.
  const snap = snapshotNotification(notification);
  if (snap.vault === undefined) return null;
  assertHandBuiltNotification(snap);
  return snap.vault && snap.event && snap.requestId != null
    ? `tollgate:${snap.vault}:${snap.event}:${snap.requestId}` : null;
}

const MAX_RETRY_AFTER_MS = 60_000; // a longer stated wait defers to next poll

/** Server-stated wait before retrying, in ms (capped), or null.
 *  Honors the Retry-After header (seconds or HTTP-date; Slack) and
 *  Discord's JSON {"retry_after": <seconds>} body. */
function retryAfterMs(res, bodyText) {
  // A throwing headers.get (or a junk-typed header value) is just
  // no stated wait — it must never leak its text or kill the retry.
  let header = null;
  try {
    header = typeof res.headers?.get === "function"
      ? res.headers.get("retry-after") : res.headers?.["retry-after"];
  } catch { header = null; }
  if (typeof header !== "string" && typeof header !== "number")
    header = null;
  let ms = null;
  if (header != null && String(header).trim() !== "") {
    const secs = Number(header);
    ms = Number.isFinite(secs) ? secs * 1000
      : Date.parse(header) - Date.now(); // HTTP-date form; NaN if junk
  }
  if (ms == null || !(ms >= 0)) { // note: null >= 0 is true in JS
    try {
      const secs = Number(JSON.parse(bodyText)?.retry_after);
      ms = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
    } catch { ms = null; }
  }
  return ms == null || !Number.isFinite(ms) ? null
    : Math.min(Math.max(Math.round(ms), 0), MAX_RETRY_AFTER_MS);
}

/** POST one notification to the webhook, in the payload shape the
 *  endpoint expects (detected from the URL unless webhookFormat
 *  overrides it). Transient failures (network/timeout, 408, 429,
 *  5xx) retry with backoff, honoring a server-stated Retry-After
 *  wait (capped) over the local backoff; permanent failures (other
 *  4xx — deleted webhook, revoked token, rejected payload) throw
 *  immediately, labelled permanent, instead of burning every poll's
 *  attempts on a config error only the operator can fix. Throws
 *  after the last attempt so the caller can report it and leave the
 *  event unseen for the next poll. */
const MAX_WEBHOOK_BODY_BYTES = 8192; // only retry_after is read

/** Bounded error-body text: a hostile/broken endpoint must not make
 *  the watcher buffer an unbounded body just to look for
 *  retry_after. Streams are read to the cap then cancelled; a
 *  text() fallback is sliced; junk/throwing bodies read as "". */
async function readWebhookBody(res) {
  try {
    if (typeof res.body?.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "", bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value?.byteLength ?? 0;
        text += decoder.decode(value, { stream: true });
        if (bytes >= MAX_WEBHOOK_BODY_BYTES) {
          try { await reader.cancel(); } catch { /* already done */ }
          break;
        }
      }
      return text.slice(0, MAX_WEBHOOK_BODY_BYTES);
    }
    const text = await res.text?.();
    return typeof text === "string"
      ? text.slice(0, MAX_WEBHOOK_BODY_BYTES) : "";
  } catch { return ""; /* body is not the point */ }
}

export async function deliverWebhook(url, notification, {
  fetchFn = fetch, retries = 3, delayMs = 500, timeoutMs = 10_000,
  webhookFormat = null, sleepFn = sleep,
} = {}) {
  assertWebhookUrl(url, "webhookUrl");
  // Options are a direct-feed surface too (2026-12-24 probe):
  // retries=1e9 looped starving the event loop, 0/NaN threw "after
  // NaN attempts: undefined", delayMs 1e15/seed slept 1e15/NaN, and
  // a seed timeoutMs echoed through AbortSignal.timeout's error.
  // Bound them named, value never echoed, before any POST. The
  // next poll is the real retry, so 10 attempts / 60 s waits /
  // 120 s timeouts are generous ceilings, not behavior changes.
  if (typeof fetchFn !== "function")
    throw new Error("webhook fetchFn must be a function");
  if (typeof sleepFn !== "function")
    throw new Error("webhook sleepFn must be a function");
  if (!Number.isSafeInteger(retries) || retries < 1 || retries > 10)
    throw new Error("webhook retries must be an integer 1..10");
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 60_000)
    throw new Error("webhook delayMs must be a finite number 0..60000");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 120_000)
    throw new Error("webhook timeoutMs must be an integer 0..120000");
  const format = detectWebhookFormat(url, webhookFormat);
  // A vault notification is asserted and posted from one snapshot:
  // format + event-id + stringify each re-read the original, so a
  // message flipping after the asserts posted a seed. A vaultless
  // generic payload posts from formatWebhookPayload's deep
  // snapshot, class instances and arrays included.
  let vaultField;
  try { vaultField = notification?.vault; } catch {
    fieldRefusal("notification", "a readable notification object"); }
  const snap = vaultField !== undefined
    ? assertHandBuiltNotification(notification) : null;
  const payload = formatWebhookPayload(snap ?? notification, format);
  const eventId = notificationEventId(snap ?? notification);
  const headers = { "content-type": "application/json",
    ...(eventId ? { "idempotency-key": eventId,
      "x-tollgate-event-id": eventId } : {}) };
  let lastError = "unknown error";
  for (let attempt = 1; attempt <= retries; attempt++) {
    let waitMs = Math.min(delayMs * attempt, MAX_RETRY_AFTER_MS);
    let permanent = null;
    try {
      const res = await fetchFn(url, {
        method: "POST", headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The response shape is transport input: a seed-shaped status
      // rode the permanent error and the success return, ok:"yes"
      // with status 500 read as delivered, and a null response
      // crashed unnamed. Real fetch guarantees ok === 2xx.
      // Status/ok read once: a response flipping 500 -> 200
      // between the consistency check and the return read
      // delivered (2026-12-26 probe).
      let status, ok;
      try { status = res?.status; ok = res?.ok; }
      catch { status = undefined; ok = undefined; }
      if (!res || typeof res !== "object" || Array.isArray(res)
          || !Number.isSafeInteger(status)
          || status < 100 || status > 599
          || typeof ok !== "boolean"
          || ok !== (status >= 200 && status < 300))
        throw new Error("malformed webhook response (expected an HTTP " +
          "status 100..599 with a matching ok flag); value not echoed");
      if (ok) return shadowPollution({ attempts: attempt, status, format, eventId });
      // Drain the body (bounded) so the connection can be
      // reused/closed cleanly and Discord's retry_after read.
      const bodyText = await readWebhookBody(res);
      const retryable = status === 408 || status === 429 || status >= 500;
      if (!retryable) {
        permanent = new Error(
          `webhook delivery failed (permanent HTTP ${status}, not retried — ` +
          `fix the webhook URL, token, or payload)`);
        throw permanent;
      }
      lastError = `webhook responded HTTP ${status}`;
      waitMs = retryAfterMs(res, bodyText) ?? waitMs;
    } catch (e) {
      // Sentinel, not a message regex: a forged "permanent" prefix
      // in a transport throw must neither fail fast nor echo.
      if (permanent && e === permanent) throw e;
      lastError = sanitizeTransportError(e);
    }
    if (attempt < retries) {
      try { await sleepFn(waitMs); }
      catch (e) {
        throw new Error(`webhook delivery failed after ${attempt} attempts: `
          + sanitizeTransportError(e));
      }
    }
  }
  throw new Error(`webhook delivery failed after ${retries} attempts: ${lastError}`);
}

// ---- one poll ---------------------------------------------------------

/** Poll one vault against a snapshot of its own dedupe state.
 *  Never touches shared state: returns the vault's new state for
 *  the caller to merge, so vaults can poll concurrently without
 *  racing each other's updates. Throws if the event fetch fails —
 *  the caller isolates that to this vault (no new state, so the
 *  vault stays unseeded/unseen and retries next poll). */
async function pollVault(vaultState, {
  vault, sourceAccount, webhookUrl, webhookFormat, lookbackLedgers,
  notifyHistory, fetchEvents, fetchPending, fetchFn,
  webhookRetries, webhookDelayMs, log, errLog,
  currentLedger = null, expiryReminderLedgers,
}) {

  const events = await fetchEvents([vault], { lookbackLedgers });
  // Shape-check before anything is delivered: a junk container or
  // element crashed unnamed, and a junk ledger poisoned the
  // persisted cursorLedger (or crashed after delivery, so the
  // notice re-sent next poll). Refuse named like a fetch failure —
  // this vault retries next poll, siblings unaffected, value never
  // echoed. A missing/null ledger is honest (no cursor advance).
  let malformedEvents = !Array.isArray(events);
  if (Array.isArray(events))
    for (let i = 0; i < events.length; i++)
      if (!(i in events) || !isObjectElement(events[i]))
        malformedEvents = true;
  if (malformedEvents)
    throw new Error("malformed events from event fetch (expected an array of event objects)");
  // Ledger/kind read once for the check, the cursor and the
  // summary: re-reading after the check let a flip move the
  // persisted cursor past the checked value.
  const eventLedgers = [], eventKinds = [];
  for (const e of events) {
    const ledger = e.ledger;
    if (ledger != null && !isLedgerSequence(ledger))
      throw new Error("malformed event ledger from event fetch (expected a ledger sequence 1..4294967295)");
    eventLedgers.push(ledger ?? 0);
    eventKinds.push(e.kind);
  }
  let pending = [];
  let pendingError = null;
  if (sourceAccount) {
    try {
      // A malformed result is an unreadable queue, same as a throw:
      // null crashed the summary after delivery (dedupe never
      // saved, notice re-sent), a string/object container crashed
      // planNotifications unnamed. Events still notify.
      pending = assertContainer("fetchPending result",
        await fetchPending({ contractId: vault, sourceAccount }),
        MAX_PENDING, { allowNull: false });
    } catch (e) {
      // Pre-approval vaults have no get_pending; events still work.
      pending = [];
      pendingError = sanitizeTransportError(e);
      errLog(JSON.stringify({
        type: "tollgate.notify.warning", vault,
        warning: `pending queue unreadable (${pendingError}); relying on events only`,
      }));
    }
  }

  const { notifications, markSeen, seededNow } = planNotifications({
    vault, events, pending, vaultState, notifyHistory,
    currentLedger, expiryReminderLedgers,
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
          webhookFormat,
        });
      }
      seen.add(eventKey(n.event, n.requestId));
      delivered++;
    } catch (e) {
      // Visible, and left unseen: next poll retries this event.
      // Sanitized at the echo too: deliverWebhook already cleans
      // its errors, but nothing transport-shaped reaches
      // failures[]/the log raw.
      const error = sanitizeTransportError(e);
      failures.push({ requestId: n.requestId, event: n.event, error });
      errLog(JSON.stringify({
        type: "tollgate.notify.error", vault,
        requestId: n.requestId, event: n.event, error,
      }));
    }
  }

  const newVaultState = {
    seeded: true,
    seen: [...seen].slice(-MAX_SEEN_KEYS),
    // Both sides shape-checked above / at loadState, so the max is
    // exact integer arithmetic — never a coerced or non-finite value
    // that would persist as null and brick the next load.
    cursorLedger: Math.max(
      isCursorLedger(vaultState.cursorLedger ?? 0)
        ? vaultState.cursorLedger ?? 0 : 0,
      ...eventLedgers, 0),
    updatedAt: new Date().toISOString(),
  };

  const summary = {
    type: "tollgate.notify.summary", vault,
    approvalEvents: eventKinds.filter((k) => k === "approval").length,
    pending: pending.length, pendingError,
    notified: delivered, failures: failures.length, seededNow,
  };
  errLog(JSON.stringify(shadowPollution(summary)));
  return guardJsonTree({ ...summary, notifications, failureDetails: failures, newVaultState });
}

/** Poll once: fetch approval events + pending queue per vault,
 *  notify what is new, persist dedupe state. Accepts `vaults`
 *  (array) or the legacy single `vault`. Vaults poll concurrently
 *  (Promise.allSettled), each against a snapshot of its own
 *  dedupe/baseline state and posting to its dedicated webhook
 *  (`webhookByVault`) or the global `webhookUrl` fallback; the
 *  payload format is detected per target URL. A vault whose RPC
 *  fetch fails is reported on stderr, left unseeded/unseen so the
 *  next poll retries it, and never blocks or delays the others.
 *  Per-vault results are merged back in vault-list order and the
 *  state file is written once, atomically, after all vaults
 *  settle — successful vaults keep their progress even when a
 *  sibling failed, and no concurrent update can be lost. A
 *  dedicated webhook for an unwatched vault throws before polling.
 *  Fetchers/loggers are injectable for tests; defaults hit the real
 *  testnet RPC. Returns an aggregate summary (single-vault fields
 *  preserved) plus per-vault summaries and vault error details. */
export async function runOnce({
  vault = null, vaults = null, sourceAccount = null, statePath,
  webhookUrl = null, webhookByVault = null, webhookFormat = null,
  lookbackLedgers = 120_000, notifyHistory = false,
  fetchEvents = (ids, o) => fetchVaultEvents(ids, o),
  fetchPending = ({ contractId, sourceAccount: src }) =>
    getPending({ contractId, sourceAccount: src }),
  fetchFn = fetch, webhookRetries = 3, webhookDelayMs = 500,
  fetchLatestLedger = null,
  expiryReminderLedgers = DEFAULT_EXPIRY_REMINDER_LEDGERS,
  log = (line) => console.log(line),
  errLog = (line) => console.error(line),
} = {}) {
  // Direct-feed options refuse named before any fetch or state
  // write (2026-12-25 probe): a string vaults crashed unnamed, a
  // seed sourceAccount/lookbackLedgers rode to the fetchers,
  // notifyHistory:"yes" replayed the backlog, a non-function log
  // killed the poll after planning. Values never echoed.
  if (vaults !== null && vaults !== undefined && !Array.isArray(vaults))
    fieldRefusal("runOnce vaults", "an array of vault contract ids");
  if (vault !== null && vault !== undefined && typeof vault !== "string")
    fieldRefusal("runOnce vault", "a vault contract id string");
  if (sourceAccount !== null && sourceAccount !== undefined
      && !isAddress(sourceAccount))
    fieldRefusal("runOnce sourceAccount",
      "a valid G… account or C… contract id (checksum StrKey) or null");
  if (!isLedgerSequence(lookbackLedgers))
    fieldRefusal("runOnce lookbackLedgers",
      "a ledger count (integer 1..4294967295)");
  if (typeof notifyHistory !== "boolean")
    fieldRefusal("runOnce notifyHistory", "a boolean");
  if (!isCursorLedger(expiryReminderLedgers))
    fieldRefusal("runOnce expiryReminderLedgers",
      "an integer between 0 and 4294967295");
  for (const [name, fn] of [["fetchEvents", fetchEvents],
      ["fetchPending", fetchPending], ["fetchFn", fetchFn],
      ["log", log], ["errLog", errLog]])
    if (typeof fn !== "function")
      fieldRefusal(`runOnce ${name}`, "a function");
  if (fetchLatestLedger !== null && fetchLatestLedger !== undefined
      && typeof fetchLatestLedger !== "function")
    fieldRefusal("runOnce fetchLatestLedger", "a function or null");
  if (!Number.isSafeInteger(webhookRetries)
      || webhookRetries < 1 || webhookRetries > 10)
    fieldRefusal("runOnce webhookRetries", "an integer 1..10");
  if (!Number.isFinite(webhookDelayMs)
      || webhookDelayMs < 0 || webhookDelayMs > 60_000)
    fieldRefusal("runOnce webhookDelayMs", "a finite number 0..60000");
  if (webhookFormat !== null && webhookFormat !== undefined
      && !WEBHOOK_FORMATS.includes(webhookFormat))
    fieldRefusal("runOnce webhookFormat",
      `one of ${WEBHOOK_FORMATS.join("|")} or null`);
  // Bounded snapshot before flatMap (2026-12-26 spread
  // probe): a sparse huge vaults list index-walked hang and
  // a non-string element's toString ran inside parseVaultList.
  let vaultsSnap = vaults ?? (vault ? [vault] : []);
  try {
    vaultsSnap = snapshotArray(vaultsSnap, "runOnce vaults", 10_000);
  } catch {
    fieldRefusal("runOnce vaults", "an array of vault contract ids");
  }
  if (vaultsSnap.some((v) => typeof v !== "string"))
    fieldRefusal("runOnce vaults", "an array of vault contract ids");
  const list = [...new Set(vaultsSnap.flatMap(parseVaultList))];
  if (list.length === 0) {
    throw new Error("no vault: pass --vault <contractId> or set TOLLGATE_VAULT");
  }
  assertVaultIds(list); // before any fetch or state write
  if (typeof statePath !== "string" || !statePath.trim())
    throw new Error("no state path: runOnce statePath must be a non-blank path string");
  if (webhookUrl) assertWebhookUrl(webhookUrl, "webhookUrl");
  const routes = normalizeWebhookByVault(webhookByVault, list);
  const state = loadState(statePath);
  // One clock read for every vault (expiry reminders). Opt-in here so
  // injected-fetcher callers stay offline; the CLI always wires the
  // real RPC read. A failed/junk read only skips reminders this
  // poll — approval notices themselves must never wait on it.
  let currentLedger = null;
  if (fetchLatestLedger) {
    try {
      if (typeof fetchLatestLedger !== "function")
        throw new Error("fetchLatestLedger is not a function");
      const v = await fetchLatestLedger();
      // Sequence shape, not just integer>=0: 0 is no ledger, and a
      // >u32 value would mark every pending request expired. The
      // value itself never echoes into the warning.
      if (!isLedgerSequence(v))
        throw new Error("malformed latest ledger sequence");
      currentLedger = v;
    } catch (e) {
      errLog(JSON.stringify({
        type: "tollgate.notify.warning",
        warning: `latest ledger unreadable (${sanitizeTransportError(e)}); expiry reminders skipped this poll`,
      }));
    }
  }

  // Concurrent polls: each vault works on a snapshot of its own
  // state and resolves its own webhook target up front, so there
  // is no shared mutable state to race on while they run.
  const settled = await Promise.allSettled(list.map((v) => pollVault(
    state.vaults[v] ?? { seen: [], seeded: false },
    {
      vault: v, sourceAccount,
      webhookUrl: resolveWebhook(v, { webhookUrl, webhookByVault: routes }),
      webhookFormat, lookbackLedgers, notifyHistory,
      fetchEvents, fetchPending, fetchFn,
      webhookRetries, webhookDelayMs, log, errLog,
      currentLedger, expiryReminderLedgers,
    })));

  // Merge in vault-list order (not completion order): deterministic
  // summaries, and a failed vault contributes no state update.
  const perVault = [];
  const vaultErrors = [];
  settled.forEach((result, i) => {
    const v = list[i];
    if (result.status === "fulfilled") {
      const { newVaultState, ...rest } = result.value;
      state.vaults[v] = newVaultState;
      perVault.push(rest);
    } else {
      // Isolated: report, leave this vault's state untouched (not
      // seeded, nothing marked seen), the rest already polled.
      // Sanitized: a fetcher's thrown message may carry a seed,
      // ANSI or a credentialed URL; our own named refusals pass
      // through unchanged.
      const error = sanitizeTransportError(result.reason);
      vaultErrors.push({ vault: v, error });
      errLog(JSON.stringify({
        type: "tollgate.notify.error", vault: v, error,
      }));
    }
  });
  saveState(statePath, state);

  const sum = (k) => perVault.reduce((acc, r) => acc + r[k], 0);
  return guardJsonTree({
    type: "tollgate.notify.summary",
    vault: list[0], vaults: list,
    approvalEvents: sum("approvalEvents"),
    pending: sum("pending"),
    pendingError: perVault.find((r) => r.pendingError)?.pendingError ?? null,
    notified: sum("notified"),
    failures: sum("failures"),
    seededNow: perVault.some((r) => r.seededNow),
    notifications: perVault.flatMap((r) => r.notifications),
    failureDetails: perVault.flatMap((r) => r.failureDetails),
    perVault: perVault.map(({ notifications, failureDetails, ...s }) => s),
    vaultFailures: vaultErrors.length,
    vaultErrors,
  });
}

// ---- CLI ---------------------------------------------------------------

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env);
  if (opts.help) { console.log(HELP); return 0; }
  // Own RPC provider, resolved eagerly: junk refuses startup
  // named instead of polling the public endpoint the operator
  // thought they had replaced.
  const { rpcImpl, rpcUrl } = rpcFromEnv(env);
  const defaults = deploymentDefaults();
  const vaults = opts.vaults.length ? opts.vaults
    : (defaults.vault ? [defaults.vault] : []);
  // get_pending simulation just needs a funded source account; the
  // deployment owner works for every vault, not only its own.
  const sourceAccount = opts.sourceAccount ?? defaults.sourceAccount;
  // Validate dedicated routes against the final vault list (which
  // may be the deployment default) before the first poll.
  const webhookByVault = normalizeWebhookByVault(opts.webhookByVault, vaults);
  const poll = () => runOnce({
    vaults, sourceAccount, statePath: opts.statePath,
    webhookUrl: opts.webhookUrl, webhookByVault,
    webhookFormat: opts.webhookFormat,
    lookbackLedgers: opts.lookbackLedgers,
    notifyHistory: opts.notifyHistory,
    fetchEvents: (ids, o) => fetchVaultEvents(ids, { ...o, rpcImpl }),
    fetchPending: ({ contractId, sourceAccount: src }) =>
      getPending({ contractId, sourceAccount: src, rpcImpl }),
    fetchLatestLedger: async () =>
      (await rpcImpl.getLatestLedger()).sequence,
  });
  if (opts.once) {
    const r = await poll();
    return (r.failures > 0 || r.vaultFailures > 0) ? 2 : 0;
  }
  console.error(JSON.stringify({
    type: "tollgate.notify.start", vaults,
    // Which endpoint polls read through; never the URL itself
    // (provider keys ride in its path/query).
    rpc: rpcUrl ? "own (TOLLGATE_RPC_URL)" : "public testnet",
    intervalSec: opts.intervalSec,
    webhook: Boolean(opts.webhookUrl) || Object.keys(webhookByVault).length > 0,
    // Format each vault will actually post in (dedicated route or
    // global fallback, detected per target URL).
    webhookFormats: Object.fromEntries(vaults.map((v) => {
      const target = resolveWebhook(v, { webhookUrl: opts.webhookUrl, webhookByVault });
      return [v, target ? detectWebhookFormat(target, opts.webhookFormat) : null];
    })),
    statePath: opts.statePath,
  }));
  let stopped = false;
  process.once("SIGINT", () => { stopped = true; });
  process.once("SIGTERM", () => { stopped = true; });
  while (!stopped) {
    try { await poll(); } catch (e) {
      // A bad poll must not kill the watcher. (Per-vault RPC
      // failures are already isolated inside runOnce; this catches
      // state-file and other whole-poll failures.)
      console.error(JSON.stringify({ type: "tollgate.notify.error", vaults, error: sanitizeTransportError(e) }));
    }
    for (let s = 0; s < opts.intervalSec && !stopped; s++) await sleep(1000);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(JSON.stringify({ type: "tollgate.notify.fatal", error: sanitizeTransportError(e) }));
      process.exitCode = 1;
    },
  );
}
