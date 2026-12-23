// Dashboard lint + diff preview: the owner sees each live vault's
// policy lint (errors/warnings/effective ceiling) on the fleet card
// and previews a proposed policy change with weakening highlighted,
// reusing src/lint.js and src/diff.js — no second implementation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  policyFromState, annotateFleet, buildPreview,
  renderFleetPage, renderPreviewPage, routeRequest, createFleetCache,
  listenConfig, parseDashboardArgs, loadRegistry,
} from "../src/dashboard.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const M2 = "GA34XXDFDSHABHFHHLQJPZM5MG23YKKRII27SOQDAGN3G7FXQUJ6EX6S";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const TOKEN = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";

// One vault exactly as src/indexer.js shapes it (snake_case policy,
// stroop BigInts), with overrides per test.
function vault(policyOver = {}, stateOver = {}) {
  return {
    name: "approval-agent", contractId: VAULT, agent: AGENT, asset: "XLM",
    events: [], denials: [], spendCount: 0, spentTotal: 0n,
    denialCount: 0, ownerActionCount: 0, pendingCount: 0,
    approvalCounts: { requested: 0, approved: 0, rejected: 0 },
    budgetRemaining: 50_000_000n,
    state: {
      policy: {
        owner: OWNER, agent: AGENT, token: TOKEN,
        per_tx_cap: 20_000_000n, approval_threshold: 10_000_000n,
        window_limit: 50_000_000n, window_ledgers: 17280,
        max_txs_per_window: 20, expires_ledger: 0,
        revoked: false, paused: false, ...policyOver,
      },
      window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
      balance: 200_000_000n, allowlist: [M],
      merchantCaps: { [M]: 15_000_000n }, merchantWindows: {},
      pending: [], ...stateOver,
    },
  };
}
const fleetOf = (...vaults) => annotateFleet({
  vaults,
  totals: { agents: vaults.length, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0 },
  indexedAt: "2026-12-19T00:50:00.000Z",
});

test("dashboard: on-chain state maps to the lint/diff policy shape exactly", () => {
  const p = policyFromState(vault());
  assert.deepEqual(p, {
    perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
    maxTxsPerWindow: 20, approvalThreshold: "1", expiresLedger: 0,
    allowlist: [M], merchantCaps: { [M]: "1.5" }, balance: "20",
    paused: false, revoked: false,
    owner: OWNER, agent: AGENT, vault: VAULT, token: TOKEN,
  });
  assert.equal(policyFromState({ ...vault(), state: null }), null);
});

test("dashboard: annotateFleet lints every vault and totals the findings", () => {
  const clean = vault();
  const deadTier = vault({ approval_threshold: 20_000_000n }); // == cap
  const velocity = vault({ max_txs_per_window: 2 }); // 2x2=4 < window 5
  const gone = { ...vault(), name: "gone", state: null };
  const data = fleetOf(clean, deadTier, velocity, gone);
  assert.equal(clean.lint.ok, true);
  assert.equal(clean.lint.warnings, 1); // MERCHANT_CAPS_CEILING
  assert.equal(clean.lint.summary.effectiveWindowCeilingStroops, "15000000");
  assert.deepEqual(deadTier.lint.findings.map((f) => f.code),
    ["APPROVAL_TIER_DEAD", "MERCHANT_CAPS_CEILING"]);
  assert.deepEqual(velocity.lint.findings.map((f) => f.code),
    ["WINDOW_BUDGET_UNREACHABLE", "MERCHANT_CAPS_CEILING"]);
  assert.equal(velocity.lint.summary.effectiveWindowCeilingStroops, "15000000"); // caps sum binds below velocity
  assert.equal(gone.lint, null);
  assert.equal(gone.currentPolicy, null);
  assert.equal(data.totals.lintErrors, 0);
  assert.equal(data.totals.lintWarnings, 5);
  // /api/fleet must stay JSON-serializable (no BigInt leaks via lint).
  assert.doesNotThrow(() => JSON.stringify(
    { lint: velocity.lint, currentPolicy: velocity.currentPolicy }));
});

test("dashboard: fleet card shows lint result, ceiling and a prefilled preview form", () => {
  const html = renderFleetPage(fleetOf(
    vault({ max_txs_per_window: 2, approval_threshold: 20_000_000n })));
  assert.match(html, /policy lint/);
  assert.match(html, /WINDOW_BUDGET_UNREACHABLE/);
  assert.match(html, /APPROVAL_TIER_DEAD/);
  assert.match(html, /effective window ceiling <b>1\.5 XLM<\/b>/);
  assert.match(html, /3 warning\(s\)/);
  assert.match(html, /<form[^>]*action="\/preview"/);
  assert.match(html, /name="perTxCap"[^>]*value="2"/);
  assert.match(html, /name="windowLimit"[^>]*value="5"/);
  assert.match(html, /name="allowlist"[^>]*>GACW4VKY/);
  const cleanHtml = renderFleetPage(fleetOf(vault()));
  assert.match(cleanHtml, /MERCHANT_CAPS_CEILING/);
  assert.match(cleanHtml, /effective window ceiling <b>1\.5 XLM<\/b>/);
});

test("dashboard: preview flags weakening moves and quantifies the ceiling", () => {
  const v = vault();
  const r = buildPreview(v, new URLSearchParams({
    perTxCap: "4", windowLimit: "20", approvalThreshold: "0",
    allowlist: `${M}\n${M2}`,
  }));
  assert.equal(r.diff.ok, true);
  assert.equal(r.diff.verdict.safeWithoutReview, false);
  const weak = r.diff.changes.filter((c) => c.direction === "weakening")
    .map((c) => c.field);
  assert.ok(weak.includes("perTxCap") && weak.includes("windowLimit")
    && weak.includes("approvalThreshold") && weak.includes("allowlist"),
    weak.join());
  assert.equal(r.diff.ceiling.oldXlm, "1.5"); // sole merchant capped
  assert.equal(r.diff.ceiling.newXlm, "20");
  assert.ok(Math.abs(r.diff.ceiling.ratio - 20 / 1.5) < 0.01);
  // Untouched fields carry over from the live policy, incl. sub-budgets.
  assert.equal(r.proposed.windowLedgers, 17280);
  assert.deepEqual(r.proposed.merchantCaps, { [M]: "1.5" });
  assert.equal(r.proposed.owner, OWNER);
});

test("dashboard: preview of pure tightening is safe without review", () => {
  const r = buildPreview(vault(), new URLSearchParams({
    perTxCap: "1", windowLimit: "3", approvalThreshold: "0.5",
  }));
  assert.equal(r.diff.ok, true);
  assert.ok(r.diff.changes.length >= 3);
  assert.ok(r.diff.changes.every((c) => c.direction === "tightening"));
  assert.equal(r.diff.verdict.safeWithoutReview, true);
  assert.equal(r.lint.warnings, 1); // caps ceiling survives tightening
});

test("dashboard: invalid proposal fails closed and shows proposed lint errors", () => {
  const r = buildPreview(vault(), new URLSearchParams({
    perTxCap: "9", windowLimit: "5", // window below cap: contract #10
  }));
  assert.equal(r.diff.ok, false);
  assert.equal(r.diff.verdict.level, "invalid");
  assert.equal(r.diff.verdict.safeWithoutReview, false);
  assert.ok(r.lint.errors >= 1);
  assert.ok(r.lint.findings.some(
    (f) => f.code === "WINDOW_LIMIT_BELOW_PER_TX_CAP"));
  const html = renderPreviewPage(r);
  assert.match(html, /invalid/i);
  assert.match(html, /WINDOW_LIMIT_BELOW_PER_TX_CAP/);
});

test("dashboard: preview page highlights weakening, escapes owner input", () => {
  const r = buildPreview(vault(), new URLSearchParams({
    perTxCap: "4", allowlist: `${M}\n${M2}`,
  }));
  const html = renderPreviewPage(r);
  assert.match(html, /class="change weakening"/);
  assert.match(html, /WEAKENING/);
  assert.match(html, /effective window ceiling 5 -&gt; 5 XLM|ceiling/);
  assert.match(html, /not safe without review|safeWithoutReview|review/i);
  const xss = buildPreview(vault(), new URLSearchParams({
    allowlist: `${M}\n<script>alert(1)</script>`,
  }));
  const xssHtml = renderPreviewPage(xss);
  assert.ok(!xssHtml.includes("<script>alert(1)</script>"), "raw script leaked");
  assert.match(xssHtml, /&lt;script&gt;/);
});

test("dashboard: clearing a guard in the form previews as guard removal", () => {
  const r = buildPreview(vault(), new URLSearchParams({
    maxTxsPerWindow: "", expiresLedger: "",
  }));
  const weak = r.diff.changes.filter((c) => c.direction === "weakening");
  assert.ok(weak.some((c) => c.field === "maxTxsPerWindow"),
    JSON.stringify(r.diff.changes));
});

test("dashboard: routes serve fleet JSON with lint, preview JSON, and 404s", () => {
  const data = fleetOf(vault());
  const fleet = routeRequest("/api/fleet", data);
  assert.equal(fleet.status, 200);
  const parsed = JSON.parse(fleet.body);
  assert.equal(parsed.vaults[0].lint.ok, true);
  assert.equal(parsed.vaults[0].currentPolicy.perTxCap, "2");

  const prev = routeRequest(
    `/api/preview?vault=${VAULT}&perTxCap=4&windowLimit=20`, data);
  assert.equal(prev.status, 200);
  const pj = JSON.parse(prev.body);
  assert.equal(pj.diff.verdict.safeWithoutReview, false);
  assert.equal(pj.diff.ceiling.ratio, 1); // caps sum binds: window raise alone moves nothing
  assert.equal(pj.lint.ok, true);

  const page = routeRequest(`/preview?vault=${VAULT}&perTxCap=4`, data);
  assert.equal(page.status, 200);
  assert.match(page.body, /class="change weakening"/);

  assert.equal(routeRequest("/api/preview?vault=nope", data).status, 404);
  assert.equal(routeRequest("/preview?vault=nope", data).status, 404);
  assert.equal(routeRequest("/nope", data).status, 404);
  assert.equal(routeRequest("/", data).status, 200);
});

test("dashboard: merchant sub-budgets editable in preview form, diff labels moves", () => {
  const html = renderFleetPage(fleetOf(vault()));
  assert.match(html, /name="merchantCaps"[^>]*>GACW4VKY[^<]* 1\.5</);
  assert.doesNotMatch(html, /Merchant sub-budgets and owner\/agent identity carry over/);
  const dir = (r) => r.diff.changes
    .filter((c) => c.field.startsWith("merchantCaps"))
    .map((c) => c.direction);
  const raised = buildPreview(vault(), new URLSearchParams({
    merchantCaps: `${M} 3` }));
  assert.deepEqual(raised.proposed.merchantCaps, { [M]: "3" });
  assert.deepEqual(dir(raised), ["weakening"]);
  assert.equal(raised.diff.verdict.safeWithoutReview, false);
  const lowered = buildPreview(vault(), new URLSearchParams({
    merchantCaps: `${M}=1` }));
  assert.deepEqual(dir(lowered), ["tightening"]);
  const removed = buildPreview(vault(), new URLSearchParams({
    merchantCaps: "" }));
  assert.deepEqual(removed.proposed.merchantCaps, {});
  assert.deepEqual(dir(removed), ["weakening"]); // sub-budget removal is weakening
  const added = buildPreview(vault(), new URLSearchParams({
    allowlist: `${M}\n${M2}`, merchantCaps: `${M} 1.5\n${M2},0.5` }));
  assert.deepEqual(added.proposed.merchantCaps, { [M]: "1.5", [M2]: "0.5" });
  assert.deepEqual(dir(added), ["tightening"]);
});

test("dashboard: malformed or duplicate merchantCaps lines fail closed", () => {
  for (const bad of [`${M}`, `${M} 1 extra`, `${M} 1\n${M} 2`, `not-an-address 1`]) {
    const r = buildPreview(vault(), new URLSearchParams({ merchantCaps: bad }));
    assert.equal(r.diff.ok, false, bad);
    assert.equal(r.diff.verdict.safeWithoutReview, false, bad);
    assert.ok(r.lint.errors >= 1, bad);
  }
  const selfDeal = buildPreview(vault(), new URLSearchParams({
    merchantCaps: `${AGENT} 1` }));
  assert.ok(selfDeal.lint.findings.some(
    (f) => f.code === "MERCHANT_CAP_SELF_DEALING"));
});

test("dashboard: /api/preview accepts merchantCaps and reports weakening", () => {
  const data = fleetOf(vault());
  const prev = routeRequest(
    `/api/preview?vault=${VAULT}&merchantCaps=${encodeURIComponent(`${M} 3`)}`, data);
  assert.equal(prev.status, 200);
  const pj = JSON.parse(prev.body);
  assert.deepEqual(pj.proposed.merchantCaps, { [M]: "3" });
  assert.ok(pj.diff.changes.some((c) => c.field === `merchantCaps.${M}`
    && c.direction === "weakening"));
});

const NEW_AGENT = M2; // valid G... distinct from owner/agent/vault/token
const MUXED = "MACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QAAAAAAAAAAAFLBZ2";

test("dashboard: owner/agent identity editable in preview form, rotation is weakening", () => {
  const html = renderFleetPage(fleetOf(vault()));
  assert.match(html, new RegExp(`name="owner"[^>]*value="${OWNER}"`));
  assert.match(html, new RegExp(`name="agent"[^>]*value="${AGENT}"`));
  assert.doesNotMatch(html, /identity carries over unchanged/);
  const rotated = buildPreview(vault(), new URLSearchParams({ agent: NEW_AGENT }));
  assert.equal(rotated.proposed.agent, NEW_AGENT);
  assert.equal(rotated.diff.ok, true);
  assert.deepEqual(rotated.diff.changes.map((c) => [c.field, c.direction]),
    [["agent", "weakening"]]);
  assert.equal(rotated.diff.verdict.safeWithoutReview, false);
  assert.equal(rotated.diff.verdict.worst.score, 80);
  const transferred = buildPreview(vault(), new URLSearchParams({ owner: NEW_AGENT }));
  assert.deepEqual(transferred.diff.changes.map((c) => [c.field, c.direction]),
    [["owner", "weakening"]]);
  assert.equal(transferred.diff.verdict.worst.score, 100);
  // Untouched identity (absent or resubmitted verbatim) is no change.
  assert.equal(buildPreview(vault(), new URLSearchParams({})).diff.changes.length, 0);
  assert.equal(buildPreview(vault(), new URLSearchParams(
    { owner: OWNER, agent: AGENT })).diff.changes.length, 0);
  const data = fleetOf(vault());
  const prev = routeRequest(
    `/api/preview?vault=${VAULT}&agent=${NEW_AGENT}`, data);
  const pj = JSON.parse(prev.body);
  assert.equal(pj.proposed.agent, NEW_AGENT);
  assert.ok(pj.diff.changes.some((c) => c.field === "agent"
    && c.direction === "weakening"));
});

test("dashboard: malformed/empty/collapsed/self-dealing identity fails closed", () => {
  for (const params of [
    { agent: "not-an-address" }, { agent: "" }, { owner: "  " },
    { agent: OWNER }, // identity collapse with owner
    { agent: M }, // new agent is allowlisted: self-dealing
    { owner: AGENT },
  ]) {
    const r = buildPreview(vault(), new URLSearchParams(params));
    assert.equal(r.diff.ok, false, JSON.stringify(params));
    assert.equal(r.diff.verdict.level, "invalid", JSON.stringify(params));
    assert.equal(r.diff.verdict.safeWithoutReview, false, JSON.stringify(params));
    assert.ok(r.lint.errors >= 1, JSON.stringify(params));
  }
  const xss = buildPreview(vault(), new URLSearchParams({
    agent: "<script>alert(1)</script>" }));
  const html = renderPreviewPage(xss);
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw script leaked");
  assert.match(html, /&lt;script&gt;/);
});

test("dashboard: muxed identity warns; allowlist removal tightens, bad entry fails closed", () => {
  const muxed = buildPreview(vault(), new URLSearchParams({ agent: MUXED }));
  assert.ok(muxed.lint.findings.some((f) => f.code === "ADDRESS_MUXED"
    && f.severity === "warning"));
  assert.equal(muxed.diff.ok, true); // warning only, rotation still weakening
  assert.deepEqual(muxed.diff.changes.map((c) => [c.field, c.direction]),
    [["agent", "weakening"]]);
  const removed = buildPreview(vault(), new URLSearchParams({ allowlist: "" }));
  assert.ok(removed.diff.changes.some((c) => c.field === "allowlist"
    && c.direction === "tightening"));
  const badList = buildPreview(vault(), new URLSearchParams({
    allowlist: `${M}\nnot-an-address` }));
  assert.equal(badList.diff.ok, false);
  assert.equal(badList.diff.verdict.safeWithoutReview, false);
  assert.ok(badList.lint.findings.some((f) => f.code === "ADDRESS_INVALID"));
  const muxedList = buildPreview(vault(), new URLSearchParams({
    allowlist: `${M}\n${MUXED}` }));
  assert.ok(muxedList.lint.findings.some((f) => f.code === "ADDRESS_MUXED"));
  assert.ok(muxedList.diff.changes.some((c) => c.field === "allowlist"
    && c.direction === "weakening"));
});

test("dashboard: malformed indexer state fails closed (null), never throws; fleet cache shares warm-up, retries after failure, serves stale on outage", async () => {
  for (const v of [
    { state: { policy: {} } },
    { state: { policy: { per_tx_cap: "abc", window_limit: 1n, window_ledgers: 1 } } },
    { name: "x", contractId: VAULT, asset: "XLM",
      state: { policy: { per_tx_cap: 1n, window_limit: 2n, window_ledgers: 1,
        owner: OWNER, agent: AGENT, token: TOKEN },
        allowlist: "not-an-array", merchantCaps: {}, balance: 0n } },
    { name: "x", contractId: VAULT, asset: "XLM",
      state: { policy: { per_tx_cap: 1n, window_limit: 2n, window_ledgers: 1,
        owner: OWNER, agent: AGENT, token: TOKEN },
        allowlist: [], merchantCaps: { [M]: "zz" }, balance: 0n } },
  ]) {
    assert.equal(policyFromState(v), null);
    assert.equal(buildPreview(v, {}), null);
  }

  // Fleet cache (boot warm-up) adversarial paths, fake clock/load.
  // Concurrent first requests share the one warm-up scan.
  let release, calls = 0;
  const shared = createFleetCache({ load: () => {
    calls++; return new Promise((r) => { release = () => r({ n: calls }); });
  } });
  const waiters = [shared.fleet(), shared.fleet(), shared.fleet()];
  await Promise.resolve(); // let the deferred load start
  assert.equal(calls, 1);
  release();
  const got = await Promise.all(waiters);
  assert.ok(got.every((g) => g === got[0] && g.n === 1));

  // A failed warm-up poisons nothing: the next caller retries fresh
  // (no backoff blocking an explicit first load).
  let failFirst = true;
  const retry = createFleetCache({ load: async () => {
    if (failFirst) { failFirst = false; throw new Error("RPC down"); }
    return { ok: true };
  } });
  await assert.rejects(retry.fleet(), /RPC down/);
  assert.deepEqual(await retry.fleet(), { ok: true });

  // Fresh cache: no rescan. Stale cache: served immediately while
  // one background refresh runs; the refreshed copy lands after.
  let t = 0, mode = "v1", gate = null, scans = 0, errors = 0;
  const cache = createFleetCache({ ttlMs: 1000, retryMs: 500,
    now: () => t, onError: () => { errors++; },
    load: async () => { scans++;
      if (gate) await gate;
      if (mode === "fail") throw new Error("RPC down");
      return { v: mode };
    } });
  assert.deepEqual(await cache.fleet(), { v: "v1" });
  t = 999;
  assert.deepEqual(await cache.fleet(), { v: "v1" });
  assert.equal(scans, 1); // still fresh, no rescan
  t = 2000; mode = "v2";
  let openGate; gate = new Promise((r) => { openGate = r; });
  assert.deepEqual(await cache.fleet(), { v: "v1" }); // stale, no wait
  assert.deepEqual(await cache.fleet(), { v: "v1" }); // no second scan
  await Promise.resolve();
  assert.equal(scans, 2);
  openGate(); gate = null;
  await new Promise((r) => setImmediate(r)); // background refresh lands
  assert.deepEqual(await cache.fleet(), { v: "v2" });

  // Stale + RPC outage: stale keeps serving (never a throw while
  // usable data exists), the failure is reported once, and the
  // retry backoff stops a fresh scan per page view until it lapses.
  t = 4000; mode = "fail";
  assert.deepEqual(await cache.fleet(), { v: "v2" });
  await new Promise((r) => setImmediate(r));
  assert.equal(errors, 1);
  assert.equal(scans, 3);
  assert.deepEqual(await cache.fleet(), { v: "v2" });
  await new Promise((r) => setImmediate(r));
  assert.equal(scans, 3); // backed off, RPC not hammered
  t = 4600; mode = "v3"; // backoff (500ms from t=4000) lapsed
  assert.deepEqual(await cache.fleet(), { v: "v2" }); // stale + retry starts
  await new Promise((r) => setImmediate(r));
  assert.equal(scans, 4);
  assert.deepEqual(await cache.fleet(), { v: "v3" });
});

test("dashboard: partial index is banner-labelled, totals read as lower bounds", () => {
  const dark = { ...vault(), name: "dark", state: null,
    stateError: "RPC timeout",
    denialsCoverage: { complete: false, pagesFetched: 0,
      truncated: false, error: "Horizon HTTP 503" } };
  const data = fleetOf(vault(), dark);
  data.coverage = { complete: false, stateUnavailable: 1, denialsIncomplete: 1 };
  const html = renderFleetPage(data);
  assert.match(html, /partial index/i);
  assert.match(html, /lower bound/i);
  assert.match(html, /denial history incomplete/i);
  // A complete index carries no such warning.
  const clean = fleetOf(vault());
  clean.coverage = { complete: true, stateUnavailable: 0, denialsIncomplete: 0 };
  assert.doesNotMatch(renderFleetPage(clean), /partial index/i);
});

test("dashboard listen: loopback by default, HOST opts in, bad PORT is loud", () => {
  // The console has no auth and aggregates fleet balances/policies;
  // docs say localhost, so the bind must actually be loopback —
  // Node's listen(port) alone binds every interface.
  assert.deepEqual(listenConfig({}), { host: "127.0.0.1", port: 4020 });
  assert.deepEqual(listenConfig({ PORT: "8080" }),
    { host: "127.0.0.1", port: 8080 });
  // Exposing it is an explicit operator choice, never the default.
  assert.deepEqual(listenConfig({ HOST: "0.0.0.0", PORT: "4020" }),
    { host: "0.0.0.0", port: 4020 });
  // A non-numeric PORT must not reach listen(): Node would treat
  // the string as a Unix-socket path while the log claims a URL,
  // and an out-of-range port crashes with a raw RangeError.
  for (const bad of ["abc", "99999", "-1", "40.5", " 4020x", "0"])
    assert.throws(() => listenConfig({ PORT: bad }), /PORT/, bad);
  assert.throws(() => listenConfig({ HOST: "  " }), /HOST/);
});

test("dashboard: failed event scan is banner-labelled, error escaped", () => {
  const data = fleetOf(vault());
  data.vaults[0].eventsError = "getEvents <script>alert(1)</script> 503";
  data.coverage = { complete: false, stateUnavailable: 0,
    denialsIncomplete: 0,
    eventsError: "getEvents <script>alert(1)</script> 503" };
  const html = renderFleetPage(data);
  assert.match(html, /partial index/i);
  assert.match(html, /event history incomplete/i);
  assert.match(html, /lower bound/i);
  // The RPC error is untrusted text on an unauthenticated page.
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

test("dashboard labels a denied approval request as such, not a plain denial", () => {
  const v = vault();
  v.denials = [{ kind: "denied", via: "request_spend", to: M,
    amount: 900000000n, errorCode: 5, reason: { code: "PER_TX_CAP_EXCEEDED" },
    ledger: 42, txHash: "ab".repeat(32) }];
  v.denialCount = 1;
  const html = renderFleetPage(fleetOf(v));
  assert.match(html, /denied approval request/);
  assert.match(html, /PER_TX_CAP_EXCEEDED/);
});

test("dashboard labels a refused owner approval, null amount/to do not crash", () => {
  const v = vault();
  v.denials = [{ kind: "denied", via: "approve_spend", requestId: 7,
    to: null, amount: null, errorCode: 17,
    reason: { code: "PENDING_EXPIRED" },
    ledger: 43, txHash: "cd".repeat(32) }];
  v.denialCount = 1;
  const html = renderFleetPage(fleetOf(v));
  assert.match(html, /denied owner approval #7/);
  assert.match(html, /PENDING_EXPIRED/);
});

test("dashboard labels a refused owner rejection, null amount/to do not crash", () => {
  const v = vault();
  v.denials = [{ kind: "denied", via: "reject_spend", requestId: 9,
    to: null, amount: null, errorCode: 16,
    reason: { code: "PENDING_NOT_FOUND" },
    ledger: 44, txHash: "ef".repeat(32) }];
  v.denialCount = 1;
  const html = renderFleetPage(fleetOf(v));
  assert.match(html, /denied owner rejection #9/);
  assert.match(html, /PENDING_NOT_FOUND/);
});

test("dashboard: fleet header shows spent per asset, never summed", () => {
  const data = fleetOf(vault());
  data.totals.spentByAsset = { USDC: 5000000n, XLM: 20000000n };
  const html = renderFleetPage(data);
  assert.match(html, /spent <b>0\.5 USDC<\/b> \+ <b>2 XLM<\/b>/);
  assert.doesNotMatch(html, /2\.5 (XLM|USDC)/);
  // Legacy totals without spentByAsset render no spent segment
  // rather than inventing a zero in some asset.
  assert.doesNotMatch(renderFleetPage(fleetOf(vault())), /spent <b>/);
});

test("dashboard labels refused owner admin txs, codeless pause included", () => {
  const v = vault();
  v.denials = [
    { kind: "denied", via: "set_merchant_cap", merchant: M,
      cap: 15_000_000n, to: null, amount: null, errorCode: 13,
      reason: { code: "SELF_DEALING" }, ledger: 45, txHash: "12".repeat(32) },
    { kind: "denied", via: "pause", to: null, amount: null,
      errorCode: null, reason: null, ledger: 46, txHash: "34".repeat(32) },
  ];
  v.denialCount = 2;
  const data = fleetOf(v);
  data.totals.denials = 2;
  data.totals.adminDenials = 2;
  const html = renderFleetPage(data);
  assert.match(html, /incl\. 2 refused owner admin/);
  assert.match(html, /denied owner set_merchant_cap/);
  assert.match(html, /SELF_DEALING/);
  // pause has no typed contract error: say so, never invent a code
  // and never render it as a denied spend with a payee.
  assert.match(html, /denied owner pause · no typed contract error/);
});

// An adopter who deployed their own vault must be able to point the
// console at it: the registry used to be hardcoded to the demo fleet
// (demo/vaults.json), --registry was rejected as an unknown argument,
// and TOLLGATE_REGISTRY was silently ignored — the owner operated
// (and previewed policy edits against) someone else's vaults. In an
// installed package (files: ["src"]) the demo registry is absent and
// the console silently served an empty fleet instead.
test("dashboard args: --registry / TOLLGATE_REGISTRY select the owner's fleet", () => {
  assert.deepEqual(parseDashboardArgs([], {}),
    { registryPath: null, help: false });
  assert.deepEqual(parseDashboardArgs(["--registry", "mine.json"], {}),
    { registryPath: "mine.json", help: false });
  assert.deepEqual(parseDashboardArgs(["--registry=mine.json"], {}),
    { registryPath: "mine.json", help: false });
  assert.deepEqual(
    parseDashboardArgs([], { TOLLGATE_REGISTRY: " env.json " }),
    { registryPath: "env.json", help: false });
  // argv wins over env; empty env means unset.
  assert.deepEqual(
    parseDashboardArgs(["--registry", "argv.json"],
      { TOLLGATE_REGISTRY: "env.json" }),
    { registryPath: "argv.json", help: false });
  assert.deepEqual(parseDashboardArgs([], { TOLLGATE_REGISTRY: "  " }),
    { registryPath: null, help: false });
  assert.deepEqual(parseDashboardArgs(["--help"], {}),
    { registryPath: null, help: true });
  // Fail closed, named: unknown flags and missing/flag-like values
  // must never fall back to serving the demo fleet.
  assert.throws(() => parseDashboardArgs(["--vault", VAULT], {}),
    /unknown argument: --vault/);
  assert.throws(() => parseDashboardArgs(["--registry"], {}),
    /--registry requires a value/);
  assert.throws(() => parseDashboardArgs(["--registry", "--help"], {}),
    /--registry requires a value/);
  assert.throws(() => parseDashboardArgs(["--registry="], {}),
    /--registry requires a value/);
});

test("dashboard registry: owner's file loads, malformed entries fail named", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-dash-"));
  const write = (name, body) => {
    const p = join(dir, name);
    writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
    return p;
  };
  // Minimal own-vault entry: name/asset default, never "undefined".
  const mine = write("mine.json", [{ contractId: VAULT, agent: AGENT }]);
  const [entry] = loadRegistry(mine);
  assert.equal(entry.contractId, VAULT);
  assert.equal(entry.agent, AGENT);
  assert.ok(entry.name && entry.name !== "undefined");
  assert.equal(entry.asset, "unknown");
  // Full entries pass through (demo registry shape).
  const full = write("full.json",
    [{ name: "mine", contractId: VAULT, agent: AGENT, asset: "USDC" }]);
  assert.deepEqual(loadRegistry(full),
    [{ name: "mine", contractId: VAULT, agent: AGENT, asset: "USDC" }]);
  // Every malformed shape is a named startup error, never a silent
  // fallback to the demo fleet or an empty console.
  assert.throws(() => loadRegistry(join(dir, "nope.json")),
    /registry not found/);
  assert.throws(() => loadRegistry(write("bad.json", "{nope")),
    /registry .*not valid JSON/);
  assert.throws(() => loadRegistry(write("obj.json", { contractId: VAULT })),
    /registry .*JSON array/);
  assert.throws(() => loadRegistry(write("empty.json", [])),
    /registry .*no vaults/);
  assert.throws(
    () => loadRegistry(write("noagent.json", [{ contractId: VAULT }])),
    /registry entry 1.*agent/);
  // A checksum-typo'd contract id (last char flipped) is caught by
  // StrKey validation, not discovered as a dark vault at index time.
  const typo = VAULT.slice(0, -1) + (VAULT.endsWith("A") ? "B" : "A");
  assert.throws(
    () => loadRegistry(write("typo.json",
      [{ contractId: typo, agent: AGENT }])),
    /registry entry 1.*contractId/);
  assert.throws(
    () => loadRegistry(write("dup.json",
      [{ contractId: VAULT, agent: AGENT },
       { contractId: VAULT, agent: AGENT }])),
    /registry .*duplicate/);
});

test("dashboard registry: no default registry fails loud, never empty fleet", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-dash-"));
  // Installed-package shape: no demo/vaults.json beside src/. Serving
  // an empty console silently reads as "my vault has no activity".
  assert.throws(
    () => loadRegistry(null,
      { defaultRegistryPath: join(dir, "vaults.json") }),
    /--registry|TOLLGATE_REGISTRY/);
  // Clone shape: the demo default still loads when present.
  const demo = join(dir, "vaults.json");
  writeFileSync(demo, JSON.stringify(
    [{ name: "demo", contractId: VAULT, agent: AGENT, asset: "XLM" }]));
  assert.equal(
    loadRegistry(null, { defaultRegistryPath: demo })[0].name, "demo");
});

test("dashboard: live paused/revoked state reaches policy + preview", () => {
  // policyFromState used to drop paused/revoked: a paused vault's
  // preview showed a clean live policy with a spendable ceiling and
  // no kill-switch state anywhere in current/proposed.
  const v = vault({ paused: true, revoked: false });
  const p = policyFromState(v);
  assert.equal(p.paused, true);
  assert.equal(p.revoked, false);
  const r = buildPreview(v, new URLSearchParams({ windowLimit: "3" }));
  assert.equal(r.current.paused, true);
  assert.equal(r.proposed.paused, true);
  // Carried unchanged, so no spurious kill-switch diff is invented.
  assert.ok(!r.diff.changes.some((c) => c.field === "paused"));
  // Malformed on-chain shape is state-unavailable, never truthy-coerced.
  assert.equal(policyFromState(vault({ paused: "yes" })), null);
});

test("dashboard: preview ceiling ratios never render null/Infinity/NaN", () => {
  // Live vault with empty allowlist (ceiling 0) previewing a merchant
  // add: ratio is unbounded (null), per-ledger rate likewise — the
  // page printed "(nullx, per-ledger rate Infinityx)".
  const r = buildPreview(vault({}, { allowlist: [], merchantCaps: {} }),
    new URLSearchParams({ allowlist: M }));
  assert.equal(r.diff.ceiling.oldStroops, "0");
  const html = renderPreviewPage(r);
  assert.doesNotMatch(html, /nullx|Infinityx|NaNx/);
  assert.match(html, /unbounded/);
  // Paused vault, window change only: both ceilings 0, rate was NaNx.
  const z = buildPreview(vault({ paused: true }),
    new URLSearchParams({ windowLedgers: "8640" }));
  assert.doesNotMatch(renderPreviewPage(z), /nullx|Infinityx|NaNx/);
  // A foreign/malformed diff object cannot inject markup via ratios:
  // only finite numbers render, anything else is dropped.
  const evil = structuredClone(r);
  evil.diff.ceiling.ratio = "<script>alert(1)</script>";
  evil.diff.ceiling.perLedgerRatio = "<img src=x onerror=alert(1)>";
  const evilHtml = renderPreviewPage(evil);
  assert.ok(!evilHtml.includes("<script>alert(1)</script>"));
  assert.ok(!evilHtml.includes("<img src=x"));
});
