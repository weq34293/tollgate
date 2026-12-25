// Demo/demo-env error-echo trust: the 2026-12-24 error-echo round
// covered vault/ttl/keeper/mcp/dashboard/report, leaving demo
// scripts, demo-env, the lint/diff/deploy CLI catches, the
// simulate/intent/lint/diff ${e.message} wrappers and facilitator
// reasonOf. Probe (random throwaway seed/ANSI/bidi/credentialed
// URL, direct feed + CLI spawn): a seed pasted as an amount leaked
// its first 32 chars through amount.js showAmount into every
// wrapper, a seed merchantCaps/intent merchant key rode whole,
// demo-env validate "got" echoes and env numeric echoes carried
// the seed, parseDemoJson/lint/deploy JSON errors excerpted a seed
// prefix, readOptionalDemoJson/lint/diff/deploy read errors carried
// a seed-shaped path, facilitator reasons carried the facilitator's
// raw invalidReason/errorReason/transport text, runDeployPlan
// carried runner stderr, and demo scripts printed/recorded raw
// e.message / sim.error (merchant 502, verify-live, facilitator/
// fleet transportError, approval/native/force sim throws, usdc
// trustline). All route through the shared sanitizeErrorText
// (lint.js; its StrKey shape now also covers the 32-char amount
// prefix), JSON parse detail is dropped (V8 excerpts input), and
// honest errors stay byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  parseDemoJson, readOptionalDemoJson, validateFacilitatorDeployment,
  validateFleetRegistry, validateVaultDeployment, envInt,
} from "../src/demo-env.js";
import { simulate } from "../src/simulate.js";
import { validateIntentPolicy, checkIntent } from "../src/intent.js";
import { lintPolicy } from "../src/lint.js";
import { diffPolicies } from "../src/diff.js";
import { runDeployPlan } from "../src/deploy-vault.js";
import { payViaFacilitator } from "../src/facilitator.js";

const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = `\x1b[31m${SECRET}\x1b[0m \u202e https://user:hunter2pw@rpc.example/key`;
const clean = (s, label) => {
  s = String(s);
  assert.ok(!s.includes(SECRET), `${label}: seed echoed`);
  assert.ok(!s.includes(SECRET.slice(0, 32)), `${label}: seed prefix echoed`);
  assert.ok(!s.includes(SECRET.slice(0, 10)), `${label}: seed excerpt echoed`);
  assert.ok(!s.includes("hunter2pw"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(s), `${label}: ANSI/bidi echoed`);
};
const refusal = (fn) => {
  try { fn(); } catch (e) { return e.message; }
  assert.fail("expected a throw");
};
const BASE = { perTxCap: "1", windowLimit: "2", windowLedgers: 10, allowlist: [] };

test("demo-env: parse/read/validate/env echoes sanitized, honest exact", () => {
  clean(refusal(() => parseDemoJson(SECRET, "demo/x.json")), "parseDemoJson");
  assert.equal(refusal(() => parseDemoJson("{bad", "demo/x.json")),
    "demo/x.json is not valid JSON; fix or regenerate it before running the demo");
  const dir = mkdtempSync(join(tmpdir(), "tollgate-demo-echo-"));
  writeFileSync(join(dir, "f"), "x");
  clean(refusal(() => readOptionalDemoJson(
    pathToFileURL(join(dir, "f", SECRET)), "demo/x.json")), "readOptional");
  clean(refusal(() => validateFacilitatorDeployment(
    { contractId: VAULT, token: TOKEN, merchant: SECRET, agent: MERCHANT })),
    "validateFacilitator merchant");
  clean(refusal(() => validateFacilitatorDeployment(
    { network: EVIL, contractId: VAULT, token: TOKEN, merchant: MERCHANT, agent: MERCHANT })),
    "validateFacilitator network");
  clean(refusal(() => validateFleetRegistry([
    { name: SECRET, contractId: VAULT, agent: MERCHANT },
    { name: SECRET, contractId: VAULT, agent: MERCHANT }])), "fleet name");
  clean(refusal(() => envInt("TIMEOUT_MS", 5, { env: { TIMEOUT_MS: SECRET } })),
    "envInt got");
  // Honest validation error byte-identical.
  assert.equal(refusal(() => validateVaultDeployment(
    { contractId: VAULT, merchant: "junk" })),
    "demo/vault-deployment.json is not a usable vault deployment: " +
    "merchant must be a valid account (G...) StrKey, got \"junk\"; " +
    "fix or regenerate it before running the demo (nothing was signed or settled)");
});

test("simulate/intent wrappers: amount prefix and seed keys sanitized, honest exact", () => {
  clean(refusal(() => simulate({ ...BASE, perTxCap: SECRET }, [])), "sim amount");
  clean(refusal(() => simulate({ ...BASE, merchantCaps: { [SECRET]: "x" } }, [])),
    "sim caps key");
  clean(refusal(() => simulate({ ...BASE, paused: EVIL }, [])), "sim bool got");
  clean(refusal(() => validateIntentPolicy(
    { merchants: { [SECRET]: { category: "x", maxAmount: "zz" } } })), "intent key");
  clean(refusal(() => validateIntentPolicy(
    { merchants: { [MERCHANT]: { category: "x", maxAmount: SECRET } } })),
    "intent maxAmount");
  clean(refusal(() => validateIntentPolicy(
    { merchants: { [MERCHANT]: { category: "x", hosts: [EVIL] } } })), "intent host");
  const denied = checkIntent(
    { merchants: { [MERCHANT]: { category: "data", hosts: ["api.example.com"] } } },
    { to: MERCHANT, amount: "0.1",
      intent: { category: "data", resourceUrl: EVIL } });
  clean(JSON.stringify(denied), "intent resourceUrl deny");
  assert.equal(refusal(() => simulate({ ...BASE, perTxCap: "abc" }, [])),
    "policy.perTxCap: amount abc is not a valid XLM amount");
  assert.equal(refusal(() => validateIntentPolicy(
    { merchants: { GDATA: { category: "x", maxAmount: "abc" } } })),
    "intentPolicy.merchants.GDATA.maxAmount: amount abc is not a valid XLM amount");
});

test("lint/diff: findings, errors and changes sanitized, honest exact", () => {
  clean(JSON.stringify(lintPolicy({ ...BASE, perTxCap: SECRET }).findings),
    "lint amount");
  clean(JSON.stringify(lintPolicy(
    { ...BASE, merchantCaps: { [SECRET]: "1" } }).findings), "lint caps key");
  clean(JSON.stringify(lintPolicy({ ...BASE, windowLedgers: SECRET }).findings),
    "lint showValue");
  // Allowlist/owner seed was already clean (secret-kind branch).
  clean(JSON.stringify(lintPolicy({ ...BASE, allowlist: [SECRET] }).findings),
    "lint allowlist seed");
  clean(JSON.stringify(diffPolicies({ ...BASE, perTxCap: SECRET }, BASE).errors),
    "diff amount");
  clean(JSON.stringify(diffPolicies(
    { ...BASE, merchantCaps: { [SECRET]: "x" } }, BASE).errors), "diff caps key");
  // Text surfaces only: structured old/new/address extras return the
  // caller's own policy values by design.
  clean(diffPolicies(BASE, { ...BASE, owner: SECRET }).changes
    .map((c) => `${c.field}: ${c.detail}`).join("\n"), "diff owner change");
  assert.equal(lintPolicy({ ...BASE, perTxCap: "abc" }).findings[0].message,
    "perTxCap: amount abc is not a valid XLM amount");
  assert.deepEqual(diffPolicies({ ...BASE, perTxCap: "abc" }, BASE).errors, [
    "old.perTxCap: amount abc is not a valid XLM amount",
    "old policy lint AMOUNT_NOT_IN_STROOPS (perTxCap): " +
      "perTxCap: amount abc is not a valid XLM amount",
  ]);
});

test("facilitator reasonOf/network sanitized, honest reason exact", async () => {
  const payment = () => ({
    vaultId: VAULT, tokenId: TOKEN,
    payTo: StellarSdk.Keypair.random().publicKey(),
    amountStroops: 5_000_000n, agentKeypair: StellarSdk.Keypair.random(),
    currentLedger: 6_000_000,
  });
  const resp = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  const run = (fetchImpl, extra = {}) => payViaFacilitator({
    payment: payment(), facilitatorUrl: "https://facilitator.example",
    fetchImpl, ...extra });
  let r = await run(async () => resp(200, { isValid: false, invalidReason: EVIL }));
  clean(r.reason, "verify reason");
  let n = 0;
  r = await run(async () => { n++; if (n === 1) return resp(200, { isValid: true });
    throw new Error(EVIL); });
  clean(r.reason, "settle transport reason");
  n = 0;
  r = await run(async () => { n++;
    return n === 1 ? resp(200, { isValid: true })
      : resp(200, { success: false, errorReason: EVIL }); });
  clean(r.reason, "settle refused reason");
  await assert.rejects(
    () => run(async () => resp(200, { isValid: true }),
      { payment: { ...payment(), network: EVIL } }),
    (e) => (clean(e.message, "network"), true));
  r = await run(async () => resp(200, { isValid: false, invalidReason: "expired" }));
  assert.equal(r.reason, "expired");
});

test("deploy plan runner/output sanitized, honest exact", async () => {
  await assert.rejects(
    () => runDeployPlan({ commands: [{ label: "deploy", argv: ["x"] }] },
      async () => { throw new Error(EVIL); }),
    (e) => (clean(e.message, "runner throw"), true));
  await assert.rejects(
    () => runDeployPlan({ commands: [{ label: "deploy", argv: ["x"] }] },
      async () => { throw Object.create(null); }),
    (e) => e.message ===
      "deploy step deploy failed before a vault id was returned: unknown error");
  await assert.rejects(
    () => runDeployPlan({ commands: [{ label: "deploy", argv: ["x"] }] },
      async () => EVIL),
    (e) => (clean(e.message, "runner output"), true));
  await assert.rejects(
    () => runDeployPlan({ commands: [{ label: "deploy", argv: ["x"] }] },
      async () => { throw new Error("stellar CLI not found"); }),
    (e) => e.message === "deploy step deploy failed before a vault id was " +
      "returned: stellar CLI not found");
});

test("lint/diff/deploy CLI catches sanitized, honest missing-file exact", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-cli-echo-"));
  const seedFile = join(dir, `${SECRET}.json`);
  writeFileSync(seedFile, SECRET);
  const good = join(dir, "good.json");
  writeFileSync(good, JSON.stringify(BASE));
  for (const [label, args] of [
    ["lint seed path", ["src/lint.js", join(dir, SECRET)]],
    ["lint seed content", ["src/lint.js", seedFile]],
    ["lint unknown seed arg", ["src/lint.js", `--${SECRET}`]],
    ["diff seed content", ["src/diff.js", seedFile, good]],
    ["diff seed path", ["src/diff.js", join(dir, SECRET), good]],
    ["deploy seed content", ["src/deploy-vault.js", seedFile]],
    ["deploy seed path", ["src/deploy-vault.js", join(dir, SECRET)]],
  ]) {
    const r = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(r.status, 2, label);
    clean(r.stdout + r.stderr, label);
  }
  const missing = join(dir, "nope.json");
  const r = spawnSync(process.execPath, ["src/lint.js", missing],
    { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.equal(r.stderr,
    `ENOENT: no such file or directory, open '${missing}'\n`);
});

test("demo scripts route error text through sanitizeErrorText", () => {
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const merchant = src("demo/x402-merchant.js");
  assert.match(merchant, /merchant verification failed: \$\{sanitizeErrorText\(e\)\}/);
  assert.match(merchant, /retry fetch failed: \$\{sanitizeErrorText\(errorCauseOf\(e\) \?\? e\)\}/);
  const verify = src("demo/verify-live.js");
  assert.ok(!/e\?\.message|e\.message/.test(verify),
    "verify-live still echoes raw e.message");
  assert.match(verify, /sanitizeErrorText\(e\)/);
  for (const p of ["demo/facilitator-demo.js", "demo/fleet-native-demo.js"])
    assert.match(src(p), /Error = sanitizeErrorText\(e\)/, p);
  // Sim answers route through src/demo-sim.js (isSimError /
  // assertSimSuccess / simResultNative, sim.error string-only):
  // no demo script touches sim.error / sim.result or the bare SDK
  // isSimulationError itself any more.
  for (const p of ["demo/approval-demo.js", "demo/native-x402-demo.js",
    "demo/force-denials.js", "demo/verify-live.js",
    "demo/fleet-native-demo.js"]) {
    assert.ok(!/sim\.error(?![A-Za-z])|sim\.result|isSimulationError/.test(src(p)),
      `${p} still reads the sim answer bare`);
    assert.match(src(p), /from "..\/src\/demo-sim\.js"/, p);
  }
  assert.match(src("demo/usdc-setup.js"), /sanitizeErrorText\(/);
  assert.ok(!/e\.message/.test(src("demo/usdc-setup.js")));
});
