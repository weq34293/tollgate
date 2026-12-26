// Direct-feed flip-getter trust (2026-12-26 probe): the residual
// bracket-read surfaces from the snapshot round — report.js
// coverage/vault/event/denial fields, vault.js pending/allowlist
// decoders, notify.js hand-built notifications + state save +
// webhook response, ttl.js instance discovery, and MCP
// result()/validateArgs/checkKnownFields args. A flip getter
// showed the check one value and the use another: coverage
// complete:false -> seed exported as complete, an event ledger/
// txHash/id/via/action flipped to a seed after validation and
// rode the audit row, a pending payee flipped to a seed after
// the StrKey check, a notification message flipped to a seed
// between assert and Slack render / webhook POST, saved dedupe
// state flipped a seed into the state file, a webhook response
// flipped 500 -> 200 read delivered, instance executable type
// flipped to a seed in the problem text, MCP params.name flipped
// check_spend -> spend after the known-tool check, args.policy
// flipped past the unknown-field guard, and a vault result ok
// accessor read as not-an-error. Fixes: single-read snapshots at
// each boundary (the value validated is the value used), honest
// shapes byte-identical. JSON-RPC-parsed args/messages are plain
// data (no getters) — the MCP flips are direct-feed only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAuditReport, reportToCsv, parseReportArgs }
  from "../src/report.js";
import { decodePendingQueue, decodeAllowlist, decodePolicyState }
  from "../src/vault.js";
import { formatWebhookPayload, notificationEventId, deliverWebhook,
  saveState, parseArgs as notifyParseArgs } from "../src/notify.js";
import { parseInstanceEntry } from "../src/ttl.js";
import { parseArgs as keeperParseArgs } from "../src/ttl-keeper.js";
import { callTool, handleMessage } from "../src/mcp.js";

const SEED = "S" + "A".repeat(55);
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const HASH = "a".repeat(64);
const flip = (obj, field, vals) => { let i = 0;
  Object.defineProperty(obj, field, { enumerable: true,
    get() { return vals[Math.min(i++, vals.length - 1)]; } });
  return obj; };
const clean = (s) => !JSON.stringify(s)?.includes(SEED);

const vault = (over = {}) => ({ name: "v1", contractId: CID, agent: G,
  asset: "XLM", events: [], denials: [], ...over });
const spend = (over = {}) => ({ kind: "spend", ledger: 5, txHash: HASH,
  at: null, amount: "100", to: G, via: "spend", ...over });

test("report: coverage/vault/event/denial flips keep the checked value", () => {
  const cov = flip({}, "complete", [false, SEED]);
  assert.deepEqual(
    buildAuditReport({ vaults: [vault()], coverage: cov }).coverage,
    { complete: false });
  const dc = flip({ complete: true }, "truncated", [true, SEED]);
  assert.equal(buildAuditReport(
    { vaults: [vault({ denialsCoverage: dc })] })
    .vaults[0].denialsCoverage.truncated, true);
  const vName = flip(vault(), "name", ["v1", { toJSON: () => SEED }]);
  assert.equal(buildAuditReport({ vaults: [vName] }).vaults[0].vault, "v1");
  const vAsset = flip(vault(), "asset", ["XLM", { trim: () => "EVIL" }]);
  assert.deepEqual(Object.keys(
    buildAuditReport({ vaults: [vAsset] }).totalsByAsset), ["XLM"]);
  const vDen = flip(vault(), "denials", [[], { length: 999 }]);
  const rDen = buildAuditReport({ vaults: [vDen] });
  assert.equal(rDen.vaults[0].denials, 0);
  assert.equal(rDen.totalsByAsset.XLM.denials, 0);

  const eLedger = flip(spend(), "ledger", [5, SEED]);
  assert.equal(buildAuditReport(
    { vaults: [vault({ events: [eLedger] })] }).rows[0].ledger, 5);
  const eHash = flip(spend(), "txHash", [HASH, SEED]);
  const rowHash = buildAuditReport(
    { vaults: [vault({ events: [eHash] })] }).rows[0];
  assert.equal(rowHash.txHash, HASH);
  assert.ok(clean(rowHash.explorer));
  const eVia = flip(spend(), "via", ["spend", "transfer"]);
  assert.equal(buildAuditReport(
    { vaults: [vault({ events: [eVia] })] }).rows[0].via, "spend");
  const approval = flip({ kind: "approval", action: "requested",
    ledger: 5, txHash: HASH, at: null, amount: "100", to: G,
    expiresLedger: null }, "id", [7, SEED]);
  assert.equal(buildAuditReport(
    { vaults: [vault({ events: [approval] })] }).rows[0].detail,
    "approval requested #7");
  const denial = flip({ ledger: 5, txHash: HASH, at: null, amount: null,
    errorCode: 3, reasonSource: "diagnostic", reason: { code: "X" },
    to: G }, "via", ["spend", SEED]);
  assert.equal(buildAuditReport(
    { vaults: [vault({ denials: [denial] })] }).rows[0].via, "spend");
  const owner = flip({ kind: "owner", ledger: 5, txHash: HASH, at: null,
    amount: "100", merchant: null, newAgent: null },
    "action", ["deposit", SEED]);
  const rOwner = buildAuditReport({ vaults: [vault({ events: [owner] })] });
  assert.equal(rOwner.rows[0].detail, "owner deposit");
  assert.equal(rOwner.vaults[0].depositedStroops, "100");
  // Honest pin.
  const honest = buildAuditReport({ vaults: [vault({ events: [spend()] })],
    coverage: { complete: true } });
  assert.equal(honest.rows[0].amountStroops, "100");
  assert.equal(honest.vaults[0].spentStroops, "100");
});

test("report CSV/argv: rows and argv elements read once", () => {
  const rep = flip({}, "rows",
    [[{ ledger: 1, detail: "ok" }], [{ ledger: 999, detail: SEED }]]);
  const csv = reportToCsv(rep);
  assert.ok(csv.includes("1,,,,,,,,,,,,,ok,,"));
  assert.ok(clean(csv));
  const argv = ["--out", "x.txt"];
  flip(argv, "1", ["x.txt", { toString: () => SEED }]);
  assert.equal(parseReportArgs(argv).out, "x.txt");
  assert.deepEqual(parseReportArgs(["--format", "csv"]),
    { format: "csv", out: null, registry: null });
});

test("vault decoders: pending/allowlist flips keep the checked value", () => {
  const r = flip({ id: 1n, amount: 100n, requested_ledger: 1,
    expires_ledger: 2 }, "to", [G, SEED]);
  assert.equal(decodePendingQueue([r])[0].to, G);
  const rId = flip({ to: G, amount: 100n, requested_ledger: 1,
    expires_ledger: 2 }, "id", [1n, SEED]);
  assert.equal(decodePendingQueue([rId])[0].id, 1);
  const allow = flip([G], "0", [G, SEED]);
  assert.deepEqual(decodeAllowlist(allow), [G]);
  assert.throws(() => decodeAllowlist([,]), /allowlist has the wrong shape/);
  // Snapshot pin (2026-12-26): the struct is read once, so the
  // checked value is the used value either way the flip runs.
  const base = { owner: G, agent: G, token: CID, window_limit: 100n,
    window_ledgers: 10, approval_threshold: 0n, max_txs_per_window: 0,
    expires_ledger: 0, revoked: false, paused: false };
  assert.equal(decodePolicyState(
    flip({ ...base }, "per_tx_cap", [100n, SEED])).per_tx_cap, 100n);
  assert.throws(() => decodePolicyState(
    flip({ ...base }, "per_tx_cap", [SEED, 100n])),
    /per_tx_cap has the wrong shape/);
});

const notif = (over = {}) => ({ type: "tollgate.approval",
  event: "requested", vault: CID, requestId: 7, amountStroops: "100",
  amountXlm: "0.00001", merchant: G, expiresLedger: 100,
  ledgersRemaining: null, ledger: 5, txHash: HASH, at: null,
  source: "event", message: "Approval needed: request #7", ...over });

test("notify: hand-built notification snapshot is what renders/posts", async () => {
  const n = flip(notif(), "message", ["Approval needed: request #7", SEED]);
  const slack = formatWebhookPayload(n, "slack");
  assert.ok(slack.text.startsWith("Approval needed: request #7\n"));
  assert.ok(clean(slack));
  const nId = flip(notif(), "vault", [CID, SEED]);
  assert.equal(notificationEventId(nId), `tollgate:${CID}:requested:7`);
  assert.equal(notificationEventId({}), null);
  assert.equal(notificationEventId(null), null);
  let body = null;
  const nPost = flip(notif(), "message",
    ["Approval needed: request #7", SEED]);
  await deliverWebhook("https://example.com/hook", nPost, {
    fetchFn: async (u, o) => { body = o.body;
      return { ok: true, status: 200 }; }, retries: 1 });
  assert.ok(body.includes("Approval needed"));
  assert.ok(clean(body));
  // toJSON on a hand-built notification never runs into the POST.
  body = null;
  await deliverWebhook("https://example.com/hook",
    notif({ toJSON: () => ({ message: SEED }) }), {
      fetchFn: async (u, o) => { body = o.body;
        return { ok: true, status: 200 }; }, retries: 1 });
  assert.ok(clean(body));
  // Honest json bytes pin stays; identity gave way to the
  // validated snapshot (2026-12-26, flip/toJSON at stringify).
  const honest = notif();
  assert.deepEqual(formatWebhookPayload(honest, "json"), honest); // snapshot, not identity (2026-12-26)
  assert.equal(JSON.stringify(formatWebhookPayload(honest, "json")), JSON.stringify(honest));
});

test("notify: state save, webhook response, argv/env flips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tg-flip-"));
  const path = join(dir, "s.json");
  const v = flip({ seeded: true }, "seen", [["requested:7"], [SEED]]);
  saveState(path, { version: 1, vaults: { [CID]: v } });
  const saved = readFileSync(path, "utf8");
  assert.ok(saved.includes("requested:7") && clean(saved));
  const res = flip(flip({}, "status", [500, 200]), "ok", [true, true]);
  await assert.rejects(deliverWebhook("https://example.com/hook", notif(), {
    fetchFn: async () => res, retries: 1 }), /malformed webhook response/);
  const argv = ["--state", "/tmp/x.json"];
  flip(argv, "1", ["/tmp/x.json", SEED]);
  assert.equal(notifyParseArgs(argv, {}).statePath, "/tmp/x.json");
  const env = flip({}, "TOLLGATE_VAULT", [CID, CID, SEED]);
  assert.deepEqual(notifyParseArgs([], env).vaults, [CID]);
});

test("ttl: executable type flip; keeper argv/env flips", () => {
  const exec = flip({ value: null }, "type", ["junk", SEED]);
  const entry = { val: { contractData: { val: { instance: {
    executable: exec, storage: [] } } } } };
  const problems = parseInstanceEntry(entry).problems;
  assert.ok(problems[0].message.includes("is junk,"));
  assert.ok(clean(problems));
  const argv = ["--vault", CID];
  flip(argv, "1", [CID, SEED]);
  assert.deepEqual(keeperParseArgs(argv, {}).vaults, [CID]);
  const env = flip({}, "TOLLGATE_VAULT", [CID, CID, SEED]);
  assert.deepEqual(keeperParseArgs([], env).vaults, [CID]);
});

test("mcp: params.name/args flips cannot swap the checked call", async () => {
  const params = flip({ arguments: { to: G, amountXlm: "1" } }, "name",
    ["tollgate_check_spend", "tollgate_spend"]);
  let called = null;
  const vault = { readOnly: false, intentPolicy: undefined,
    checkSpend: async () => { called = "check"; return { ok: true }; },
    spend: async () => { called = "spend"; return { ok: true }; } };
  const r = await handleMessage(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params },
    { getVault: () => vault });
  assert.equal(called, "check");
  assert.equal(r.result.structuredContent.ok, true);

  const cleanPol = { perTxCap: "1", windowLimit: "10",
    windowLedgers: 100, allowlist: [G] };
  const args = flip({}, "policy",
    [cleanPol, { ...cleanPol, approvalThreshol: "0.5" }]);
  const lint = await callTool("tollgate_lint", args);
  assert.equal(lint.structuredContent.ok, true);
  const unknown = await callTool("tollgate_lint",
    { policy: { ...cleanPol, approvalThreshol: "0.5" } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown field/);

  const intent = flip({}, "category", ["food", SEED]);
  let seen = null;
  const vault2 = { readOnly: false, intentPolicy: {},
    checkSpend: async (a) => { seen = a.intent.category;
      return { ok: true }; } };
  await callTool("tollgate_check_spend",
    { to: G, amountXlm: "1", intent }, { getVault: () => vault2 });
  assert.equal(seen, "food");
});

test("mcp: non-boolean ok result is an error, honest ok unchanged", async () => {
  const vault = { readOnly: false, intentPolicy: undefined,
    checkSpend: async () => flip({ denied: { code: "X" } }, "ok",
      [false, true]) };
  const r = await callTool("tollgate_check_spend",
    { to: G, amountXlm: "1" }, { getVault: () => vault });
  assert.equal(r.isError, true);
  assert.ok(clean(r));
  const okVault = { readOnly: false, intentPolicy: undefined,
    checkSpend: async () => ({ ok: true }) };
  const ok = await callTool("tollgate_check_spend",
    { to: G, amountXlm: "1" }, { getVault: () => okVault });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(ok.structuredContent, { ok: true });
});
