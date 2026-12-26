// Spread/Set budget trust (2026-12-26 probe, 17:50 residual):
// [...raw] / {...raw} / [...new Set(raw)] / new Set(raw) sites
// classified across src/*.js. Proven direct-feed: all seven
// parse*Args (sparse length-2e8 argv densified/index-walked
// hang, custom iterator silently substituted the index shape,
// length-incrementing Proxy never converged, element flip
// crashed unnamed); dashboard policyFromState allowlist.map /
// merchantCaps entries and vaultCard events.filter (sparse /
// huge-ownKeys hang before the internal spreads), renderFleet
// vaults.map; deploy-vault allowlist/merchantCaps hand copy
// loops before lint's snapshot; notify saveState {...state} /
// [...copy.seen] before validation, normalizeWebhookByVault
// Map-entries/object/vaults, assertVaultIds for-of, runOnce
// vaults.flatMap, planNotifications assertContainer index
// loop before its length bound; ttl-keeper runKeeper
// new Set(vaults); ttl merchants/assess/report hasHole+map
// walks (Proxy has/length hang, bound checked after the walk
// or not at all). Falsified/pinned: recommend meta/b/opts
// (snapshotPolicy/snapshotObject/internal, allowlist <=64,
// Math.max over <=100k traffic counts), indexer ids/records/
// entry/tokenContractIds (snapshotArray/internal scans),
// diff/simulate/lint allowlist+merchantCaps (snapshotPolicy),
// intent allowed (const Set), mcp schema consts, vault
// DENY_REASONS/snapshotTtlOpts/internal opts, report
// base/amountFields/rows (internal/snapshotArray), ttl
// discovered.merchants (<=64) + merchantList (<=1024 after
// fix), notify internal opts.vaults/seen/fields. Fixes reuse
// snapshotArray/snapshotObject budgets; honest shapes
// byte-identical, junk iterator/huge shapes refuse named or
// label malformed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReportArgs } from "../src/report.js";
import { parseArgs as parseNotifyArgs, saveState, loadState,
  normalizeWebhookByVault, assertVaultIds, runOnce,
  planNotifications } from "../src/notify.js";
import { parseArgs as parseKeeperArgs, runKeeper }
  from "../src/ttl-keeper.js";
import { parseDashboardArgs, policyFromState, buildPreview,
  renderFleetPage } from "../src/dashboard.js";
import { parseDeployArgs, buildDeployPlan } from "../src/deploy-vault.js";
import { parseDiffArgs } from "../src/diff.js";
import { parseLintArgs } from "../src/lint.js";
import { checkVaultTtl, assessTtl, ttlReportJson } from "../src/ttl.js";

const C = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const G = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const G2 = "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW";
const sparse = (n = 200_000_000) => { const a = []; a.length = n; return a; };
const customIter = (indexShape, yields) => {
  const a = [...indexShape];
  Object.defineProperty(a, Symbol.iterator, {
    value: function* () { yield* yields; } });
  return a;
};
const infIter = (v) => customIter([v], (function* () {
  while (true) yield v; })());
const hugeKeys = (value) => new Proxy({}, {
  ownKeys: () => Array.from({ length: 200_000 }, (_, i) => "k" + i),
  getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
  get: () => value,
});
const hasProxy = (elem) => new Proxy([elem], {
  get: (t, p, r) => p === "length" ? 200_000_000 : Reflect.get(t, p, r),
  has: () => true,
  getOwnPropertyDescriptor: (t, p) => p === "length"
    ? { value: 200_000_000, writable: true, enumerable: false,
        configurable: false }
    : Reflect.getOwnPropertyDescriptor(t, p),
});

test("spread budget: parse*Args family bounds argv, honest parses unchanged", () => {
  // Honest pins first.
  assert.deepEqual(parseReportArgs(["--format", "csv"]),
    { format: "csv", out: null, registry: null });
  assert.equal(parseNotifyArgs(["--once"], {}).once, true);
  assert.equal(parseKeeperArgs(["--check"], {}).check, true);
  assert.deepEqual(parseDashboardArgs(["--registry", "r.json"], {}),
    { registryPath: "r.json", help: false });
  assert.equal(parseDeployArgs(["p.json"]).file, "p.json");
  assert.deepEqual(parseDiffArgs(["a.json", "b.json"]),
    { oldFile: "a.json", newFile: "b.json", json: false, strict: false });
  assert.equal(parseLintArgs(["p.json"]).file, "p.json");
  const parsers = [
    [(a) => parseReportArgs(a), /parseReportArgs argument argv/],
    [(a) => parseNotifyArgs(a, {}), /parseArgs argument argv/],
    [(a) => parseKeeperArgs(a, {}), /parseArgs argument argv/],
    [(a) => parseDashboardArgs(a, {}), /parseDashboardArgs argument argv/],
    [(a) => parseDeployArgs(a), /parseDeployArgs argument argv/],
    [(a) => parseDiffArgs(a), /parseDiffArgs argument argv/],
    [(a) => parseLintArgs(a), /parseLintArgs argument argv/],
  ];
  for (const [parse, re] of parsers) {
    assert.throws(() => parse(sparse()), re);
    // Iterator shape is not the index shape downstream checks.
    assert.throws(() => parse(customIter([123], ["--help"])), re);
  }
  // Element flip between typeof scan and parse: snapshot parses.
  let n = 0;
  const flip = [];
  Object.defineProperty(flip, "0", { enumerable: true,
    get: () => (++n <= 1 ? "--registry" : 123) });
  flip.length = 2; flip[1] = "x.json";
  // The snapshot value is the parsed value: read once as the
  // flag, never re-read as the flipped junk.
  assert.deepEqual(parseDashboardArgs(flip, {}),
    { registryPath: "x.json", help: false });
  assert.equal(n, 1);
});

const dashVault = (over = {}) => ({
  name: "v", contractId: C, asset: "XLM",
  state: { policy: { per_tx_cap: 1n, window_limit: 2n, window_ledgers: 10,
      approval_threshold: 0n, owner: G, agent: G2 },
    allowlist: [G], merchantCaps: { [G]: 1n }, balance: 0n },
  ...over,
});

test("spread budget: dashboard state/history/fleet bounds, honest preview unchanged", () => {
  const honest = buildPreview(dashVault(), {});
  assert.deepEqual(honest.current.allowlist, [G]);
  assert.deepEqual(honest.proposed.allowlist, [G]);
  const sparseAllow = dashVault();
  sparseAllow.state = { ...sparseAllow.state, allowlist: sparse() };
  assert.equal(policyFromState(sparseAllow), null);
  const hugeCaps = dashVault();
  hugeCaps.state = { ...hugeCaps.state, merchantCaps: hugeKeys(1n) };
  assert.equal(policyFromState(hugeCaps), null);
  const page = renderFleetPage({ vaults: [{ name: "v", asset: "XLM",
    contractId: C, events: sparse(), denials: [], spendCount: 0,
    spentTotal: 0n, denialCount: 0, pendingCount: 0 }], totals: {} });
  assert.match(page, /history malformed/);
  assert.match(renderFleetPage({ vaults: sparse(), totals: {} }),
    /fleet data malformed/);
});

test("spread budget: deploy policy containers bounded before lint", () => {
  const policy = { owner: G, agent: G2, token: C, perTxCap: "1",
    windowLimit: "2", windowLedgers: 10,
    allowlist: ["GCCL2Q5OUO3EEWLTYI3DZNJNWEFMAAGN46RPDLDVPN34Z4W2YNNTUCLC",
      "GCCL2Q5OUO3EEWLTYI3DZNJNWEFMAAGN46RPDLDVPN34Z4W2YNNTUCLC"],
    merchantCaps: {} };
  const plan = buildDeployPlan(policy, { source: "owner1" });
  assert.match(JSON.stringify(plan.commands), /set_allowlist/);
  assert.throws(() => buildDeployPlan(
    { ...policy, allowlist: sparse() }, { source: "owner1" }),
    /allowlist must be a readable array/);
  assert.throws(() => buildDeployPlan(
    { ...policy, merchantCaps: hugeKeys("1") }, { source: "owner1" }),
    /merchantCaps must be a readable object/);
});

test("spread budget: notify state/webhook/ids/runOnce/container bounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-spread-"));
  const path = join(dir, "state.json");
  const honest = { version: 1, vaults: { [C]: { seen: ["requested:1"],
    seeded: true } } };
  saveState(path, honest);
  assert.deepEqual(loadState(path), honest);
  assert.match(readFileSync(path, "utf8"), /requested:1/);
  const badState = /notify state must be/;
  assert.throws(() => saveState(path, { version: 1, vaults: { [C]:
    { seen: sparse(), seeded: true } } }), badState);
  assert.throws(() => saveState(path, { version: 1, vaults: { [C]:
    { seen: infIter("requested:1"), seeded: true } } }), badState);
  assert.throws(() => saveState(path, hugeKeys(1)), badState);
  const map = new Map([[C, "https://example.com/hook"]]);
  assert.deepEqual(normalizeWebhookByVault(map, [C]),
    { [C]: "https://example.com/hook" });
  map.entries = function* () {
    while (true) yield [C, "https://example.com/hook"]; };
  assert.deepEqual(normalizeWebhookByVault(map, [C]),
    { [C]: "https://example.com/hook" });
  assert.throws(() => normalizeWebhookByVault(hugeKeys("https://x.test")),
    /webhookByVault must be a readable object/);
  assert.throws(() => normalizeWebhookByVault({}, infIter(C)),
    /vaults must be a readable array/);
  assert.throws(() => assertVaultIds(infIter(C)),
    /vault id must be a readable array/);
  assert.deepEqual(assertVaultIds([C]), [C]);
  await assert.rejects(runOnce({ vaults: sparse(), statePath: path }),
    /runOnce vaults must be/);
  assert.throws(() => planNotifications({ vault: C, events: sparse(),
    pending: [], vaultState: null }),
    /planNotifications events must be an array of at most 100000/);
});

test("spread budget: ttl-keeper runKeeper vaults bounded, dedupe unchanged", async () => {
  const seen = [];
  const out = await runKeeper({ vaults: [C, C], check: true,
    log: () => {}, checkImpl: async ({ contractId }) => {
      seen.push(contractId);
      return { summary: { healthy: true }, entries: [] };
    } });
  assert.equal(out.healthy, true);
  assert.deepEqual(seen, [C]);
  await assert.rejects(runKeeper({ vaults: sparse(), check: true }),
    /runKeeper vaults must be a readable array/);
  await assert.rejects(runKeeper({ vaults: infIter(C), check: true }),
    /runKeeper vaults must be a readable array/);
});

test("spread budget: ttl merchants/assess/report walks bounded", async () => {
  assert.deepEqual(assessTtl(
    [{ kind: "instance", liveUntilLedgerSeq: null }],
    { latestLedger: 1, thresholdLedgers: 1 })[0].status,
    "archived-or-absent");
  assert.deepEqual(ttlReportJson({ entries:
    [{ kind: "instance", status: "ok" }] }).entries,
    [{ kind: "instance", status: "ok" }]);
  await assert.rejects(checkVaultTtl({ contractId: C,
    merchants: hasProxy(G) }), /merchants must (be an array|name at most)/);
  assert.throws(() => assessTtl(hasProxy(
    { kind: "instance", liveUntilLedgerSeq: null }),
    { latestLedger: 1, thresholdLedgers: 1 }),
    /assessTtl entries must be an array/);
  assert.throws(() => ttlReportJson({ entries: hasProxy(
    { kind: "instance", status: "ok" }) }),
    /ttl report entries must be/);
});
