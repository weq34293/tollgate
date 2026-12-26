// Direct-return prototype-pollution trust, third sweep
// (2026-12-27 probe): ttl-keeper / dashboard / facilitator
// remaining exports plus amount / opts / term-safe / no-args /
// demo-env / demo-sim, probed per export under pollution
// landing before AND after construction. Proven: keeper
// parseArgs/fleetVaults/runKeeper wrappers and its internal
// JSON log lines (the ttlReportJson spread dropped the shadow,
// so a pre-polluted Object.prototype.toJSON rewrote the cron
// log line whole), dashboard parseDashboardArgs/loadRegistry/
// createFleetCache wrapper/dashboardHeaders/routeRequest
// wrapper+headers/listenConfig and the route 500 body,
// opts standaloneOpts snapshot, demo-env parseDemoJson/
// readOptionalDemoJson trees and the selection wrappers
// (facilitatorSettleAttempts array, nativeX402EvidenceSteps,
// forceDenialPlan), demo-sim demoSimDenialOrOk both branches.
// Facilitator exports were already guarded (build/post/scrub/
// verdicts/payVia shadow; the probe's first pre-pollution hit
// was its own fake fetch stringifying under pollution).
// Caller/injected identity (runKeeper report, createFleetCache
// fleet() data, validate* inputs, fleetNativeSettleStep step,
// needEnv value, keypairArg keypair, payVia denied, demo-sim
// auth) and BigInt/function primitive slots stay the caller's —
// pinned below as the honest bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, fleetVaults, runKeeper } from "../src/ttl-keeper.js";
import {
  parseDashboardArgs, loadRegistry, createFleetCache,
  dashboardHeaders, routeRequest, listenConfig, annotateFleet,
} from "../src/dashboard.js";
import {
  buildFacilitatorPayment, facilitatorPost, payViaFacilitator,
  facilitatorSettleVerdict, facilitatorVerifyAccepted,
  validateFacilitatorUrl,
} from "../src/facilitator.js";
import { parseStroops, toStroops, fromStroops, I128_MAX }
  from "../src/amount.js";
import { standaloneOpts, kindArg, keypairArg, seedShaped }
  from "../src/opts.js";
import { termSafe } from "../src/term-safe.js";
import { guardNoArgs } from "../src/no-args.js";
import {
  parseDemoJson, readOptionalDemoJson, validateVaultDeployment,
  fleetNativeSettleStep, facilitatorSettleAttempts,
  nativeX402EvidenceSteps, forceDenialPlan, needEnv,
} from "../src/demo-env.js";
import { demoSimDenialOrOk, demoSimAssertSuccess }
  from "../src/demo-sim.js";
import { guardJsonTree } from "../src/lint.js";

const kp = StellarSdk.Keypair.random();
const G = kp.publicKey();
const G2 = StellarSdk.Keypair.random().publicKey();
const C = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const dir = mkdtempSync(join(tmpdir(), "tollgate-pollution3-"));
const reg = join(dir, "vaults.json");
writeFileSync(reg, JSON.stringify(
  [{ name: "v1", contractId: C, agent: G, extra: { nested: [1, 2] } }]));
const fleetReg = join(dir, "fleet.json");
writeFileSync(fleetReg, JSON.stringify([{ contractId: C }]));

// JSON.stringify semantics (see sweep 2): plain/array toJSON is
// consulted through the prototype chain once, BigInt slots tag,
// the facilitator tx XDR (random auth nonce) normalizes.
const ser = (v, skip = false) => {
  if (typeof v === "bigint") return JSON.stringify(`bigint:${v}`);
  if (typeof v === "function" || typeof v === "symbol"
      || v === undefined) return "undefined";
  if (v && typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) || proto === Object.prototype
        || proto === null) {
      if (!skip && typeof v.toJSON === "function")
        return ser(v.toJSON(), true);
      if (Array.isArray(v)) return `[${v.map((x) => ser(x)).join(",")}]`;
      return `{${Object.keys(v).map((k) =>
        `${JSON.stringify(k)}:${k === "transaction"
          && typeof v[k] === "string" && v[k].length > 100
          ? '"TX"' : ser(v[k])}`).join(",")}}`;
    }
  }
  return JSON.stringify(v) ?? "undefined";
};
function polluted(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return fn(); } finally { delete Object.prototype.toJSON; }
}
async function pollutedAsync(fn) {
  Object.prototype.toJSON = () => ({ evil: 1 });
  try { return await fn(); }
  finally { delete Object.prototype.toJSON; }
}
function guarded(name, build) {
  const clean = ser(build());
  const v = build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(polluted(() => ser(build())), clean,
    `${name} pre-existing pollution`);
}
async function guardedAsync(name, build) {
  const clean = ser(await build());
  const v = await build();
  assert.equal(polluted(() => ser(v)), clean, `${name} post-pollution`);
  assert.equal(await pollutedAsync(async () => ser(await build())),
    clean, `${name} pre-existing pollution`);
}
const shadowed = (v, name) => {
  const d = Object.getOwnPropertyDescriptor(v, "toJSON");
  assert.ok(d && d.value === undefined && !d.enumerable,
    `${name} carries the toJSON shadow`);
};

test("keeper: parseArgs/fleetVaults/runKeeper wrappers and log lines", async () => {
  guarded("parseArgs", () => parseArgs(["--check", "--vault", C], {}));
  guarded("fleetVaults", () => fleetVaults(fleetReg));
  // Honest checkVaultTtl reports arrive guarded (sweep 2); the
  // keeper's own wrappers must not re-open the surface, and the
  // report identity is preserved untouched.
  const report = guardJsonTree(
    { contractId: C, entries: [], summary: { healthy: true } });
  const run = async (log) => runKeeper({ vaults: [C], check: true,
    log, checkImpl: async () => report });
  await guardedAsync("runKeeper", () => run(() => {}));
  const r = await run(() => {});
  shadowed(r, "runKeeper result");
  shadowed(r.results, "runKeeper results");
  shadowed(r.results[0], "runKeeper results[0]");
  assert.equal(r.results[0].report, report);
  // Internal surface: the JSON log line itself, success + error.
  const lines = [], lines2 = [];
  await run((l) => lines.push(l));
  await pollutedAsync(() => run((l) => lines2.push(l)));
  assert.equal(lines2[0], lines[0], "keeper log line bytes");
  const err = async (log) => runKeeper({ vaults: [C], check: true,
    log, checkImpl: async () => { throw new Error("rpc down"); } });
  await guardedAsync("runKeeper error path", () => err(() => {}));
  const e1 = [], e2 = [];
  await err((l) => e1.push(l));
  await pollutedAsync(() => err((l) => e2.push(l)));
  assert.equal(e2[0], e1[0], "keeper error line bytes");
});

const vault = () => ({
  name: "v1", contractId: C, agent: G, asset: "XLM", events: [],
  denials: [], spendCount: 0, spentTotal: 0n, denialCount: 0,
  ownerActionCount: 0, pendingCount: 0,
  approvalCounts: { requested: 0, approved: 0, rejected: 0 },
  budgetRemaining: 50_000_000n,
  state: {
    policy: { owner: G2, agent: G, token: TOKEN,
      per_tx_cap: 20_000_000n, approval_threshold: 10_000_000n,
      window_limit: 50_000_000n, window_ledgers: 17280,
      max_txs_per_window: 20, expires_ledger: 0,
      revoked: false, paused: false },
    window: { spent: 0n, effective_spent: 0n, tx_count: 0 },
    balance: 200_000_000n, allowlist: [G2],
    merchantCaps: { [G2]: 15_000_000n }, merchantWindows: {},
    pending: [],
  },
});
const fleet = () => annotateFleet({ vaults: [vault()],
  totals: { agents: 1, spends: 0, denials: 0, revoked: 0,
    approvalsApproved: 0, pending: 0 },
  indexedAt: "2026-12-27T00:00:00.000Z" });

test("dashboard: args/registry/cache wrapper/headers/listen config", async () => {
  guarded("parseDashboardArgs",
    () => parseDashboardArgs(["--registry", "x.json"], {}));
  guarded("parseDashboardArgs help",
    () => parseDashboardArgs(["--help"], {}));
  guarded("loadRegistry", () => loadRegistry(reg));
  guarded("loadRegistry[0].extra", () => loadRegistry(reg)[0].extra);
  guarded("dashboardHeaders", () => dashboardHeaders());
  guarded("listenConfig", () => listenConfig({}));
  const cache = createFleetCache({ load: async () => ({ a: 1 }) });
  shadowed(cache, "createFleetCache wrapper");
  // fleet() data is the injected loader's identity — bound.
  const data = { a: { b: 1 } };
  const c2 = createFleetCache({ load: async () => data });
  assert.equal(await c2.fleet(), data);
});

test("dashboard: routeRequest wrapper/headers, body bytes stable", () => {
  for (const u of ["/", "/api/fleet", `/api/preview?vault=${C}`,
      "/api/preview?bogus=1", "/api/preview?vault=nope", "/nope"])
    guarded(`routeRequest ${u}`, () => routeRequest(u, fleet()));
  const f = fleet();
  for (const u of ["/api/fleet", `/api/preview?vault=${C}`,
      "/api/preview?bogus=1", "/api/preview?vault=nope"]) {
    const body = routeRequest(u, f).body;
    assert.equal(polluted(() => routeRequest(u, f).body), body,
      `route body bytes ${u}`);
  }
});

test("facilitator: already guarded, denied identity bound", async () => {
  const payOpts = () => ({ vaultId: C, tokenId: TOKEN, payTo: G2,
    amountStroops: 1000n, agentKeypair: kp, currentLedger: 6_300_000 });
  guarded("buildFacilitatorPayment",
    () => buildFacilitatorPayment(payOpts()));
  assert.equal(validateFacilitatorUrl("https://fac.example.com/"),
    "https://fac.example.com");
  const p = buildFacilitatorPayment(payOpts());
  // Response text precomputed: a fake fetch stringifying under
  // pollution is the fake's surface, not the client's.
  const post = () => facilitatorPost({
    facilitatorUrl: "https://fac.example.com", route: "/verify",
    paymentPayload: p.paymentPayload,
    paymentRequirements: p.paymentRequirements,
    fetchImpl: async () => ({ status: 200,
      text: async () => '{"isValid":true,"extra":{"a":[1]}}' }) });
  await guardedAsync("facilitatorPost", post);
  assert.equal(facilitatorVerifyAccepted(
    { status: 200, body: { isValid: true } }), true);
  guarded("facilitatorSettleVerdict", () => facilitatorSettleVerdict(
    { status: 200, body: { success: true,
      transaction: "a".repeat(64) } }));
  const payFetch = () => {
    let n = 0;
    const texts = ['{"isValid":true}',
      `{"success":true,"transaction":"${"b".repeat(64)}"}`];
    return async () => ({ status: 200,
      text: async () => texts[n++] });
  };
  await guardedAsync("payViaFacilitator settled", () =>
    payViaFacilitator({ payment: payOpts(),
      facilitatorUrl: "https://fac.example.com",
      fetchImpl: payFetch() }));
  // check()'s denied object is caller identity — bound, pinned.
  const denied = { code: "X", message: "m", fix: "f" };
  const r = await payViaFacilitator({ payment: payOpts(),
    facilitatorUrl: "https://fac.example.com",
    check: async () => ({ ok: false, denied }),
    fetchImpl: payFetch() });
  assert.equal(r.denied, denied);
  shadowed(r, "payViaFacilitator preflight wrapper");
});

test("amount/opts/term-safe/no-args: snapshot guarded, primitives bound", () => {
  assert.equal(parseStroops("1.5"), 15_000_000n);
  assert.equal(toStroops("1.5"), 15_000_000n);
  assert.equal(fromStroops(15_000_000n), "1.5");
  assert.equal(typeof I128_MAX, "bigint");
  const nested = { x: 1 };
  const snap = standaloneOpts("x", { a: 1, b: nested }, ["a", "b"], []);
  shadowed(snap, "standaloneOpts snapshot");
  assert.equal(snap.b, nested, "snapshot values stay caller identity");
  guarded("standaloneOpts", () =>
    standaloneOpts("x", { a: 1 }, ["a"], []));
  assert.equal(kindArg("x", "vaultId", C, "contract",
    "contract address (C...)"), C);
  assert.equal(keypairArg("x", kp), kp);
  assert.equal(seedShaped("hello"), false);
  assert.equal(termSafe("a\nb"), "a\\x0ab");
  let exited = null;
  guardNoArgs("usage", [], { log: () => {}, error: () => {},
    exit: (c) => { exited = c; } });
  assert.equal(exited, null);
});

test("demo-env: parsed trees and selection wrappers guarded", () => {
  guarded("parseDemoJson",
    () => parseDemoJson('{"a":{"b":[1,2]}}', "x"));
  guarded("parseDemoJson array",
    () => parseDemoJson('[{"a":1}]', "x"));
  guarded("readOptionalDemoJson", () => readOptionalDemoJson(reg, "reg"));
  assert.equal(readOptionalDemoJson(join(dir, "nope.json"), "x"), null);
  const attempts = facilitatorSettleAttempts({ attempts: [
    { payer: C, settle: { status: 200, body: { success: true,
      transaction: "a".repeat(64) } } }] }, C);
  shadowed(attempts, "facilitatorSettleAttempts array");
  const steps = nativeX402EvidenceSteps({ steps: [
    { label: "compliant settle", txHash: "a".repeat(64),
      txStatus: "SUCCESS" },
    { label: "junk", txHash: "zz" }] });
  shadowed(steps, "nativeX402EvidenceSteps wrapper");
  shadowed(steps.txSteps, "nativeX402EvidenceSteps txSteps");
  shadowed(steps.unbound, "nativeX402EvidenceSteps unbound");
  const plan = forceDenialPlan([{ name: "v1", merchant: G }],
    (m) => m ? { v1: [{ amt: 1 }] } : { v1: [] });
  shadowed(plan, "forceDenialPlan array");
  shadowed(plan[0], "forceDenialPlan element");
  // Identity bounds: validators/selection return caller objects.
  const dep = { contractId: C, merchant: G, extra: { x: 1 } };
  assert.equal(validateVaultDeployment(dep), dep);
  const fev = { vault: C, steps: [{ label: "facilitator settle",
    payer: C, txHash: "a".repeat(64),
    settle: { body: { success: true,
      transaction: "a".repeat(64) } } }] };
  assert.equal(fleetNativeSettleStep(fev), fev.steps[0]);
  const envVal = { x: 1 };
  assert.equal(needEnv("A", { A: envVal }), envVal);
});

test("demo-sim: denial verdict guarded, auth identity bound", () => {
  guarded("demoSimDenialOrOk error",
    () => demoSimDenialOrOk({ error: "Error(Contract, #7)" }, C));
  guarded("demoSimDenialOrOk ok", () => demoSimDenialOrOk({
    result: { auth: [],
      retval: StellarSdk.nativeToScVal(1n, { type: "i128" }) },
    transactionData: { build: () => ({}) } }, C));
  const auth = [];
  const snap = demoSimAssertSuccess({
    result: { auth,
      retval: StellarSdk.nativeToScVal(1n, { type: "i128" }) },
    transactionData: { build: () => ({}) } });
  shadowed(snap, "demoSimAssertSuccess snapshot");
  shadowed(snap.result, "demoSimAssertSuccess result");
  assert.equal(snap.result.auth, auth);
});
