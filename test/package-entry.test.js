// The integration surface must be importable as a package, not only
// by relative path inside a clone. Before this: package.json had
// only "main": "src/vault.js" — no exports map, no types — so
// `import "tollgate"` failed outright (ERR_MODULE_NOT_FOUND, also
// for a git-dependency install), simulate/lint/diff/recommend/
// facilitator were unreachable from the package root, and a
// TypeScript agent got no declarations for any of it. The curated
// root + subpath exports below are the public API; the deep
// tollgate/src/*.js paths stay exported so existing relative/deep
// imports keep working.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const ROOT_EXPORTS = [
  // vault client + typed denials
  "VaultClient", "OwnerClient", "DENY_REASONS", "SOROBAN_RPC", "rpc",
  "invokeContract", "extractContractErrorCode", "rotateAgent",
  "setMerchantCap", "getMerchantCap", "approveSpend", "rejectSpend",
  "getPending", "explorerTx", "explorerContract",
  "toStroops", "fromStroops", "parseStroops", "I128_MIN", "I128_MAX",
  // offline policy tooling
  "simulate", "lintPolicy", "checkStrKey", "fmtStroops",
  "diffPolicies", "recommendPolicy",
  // native x402 / facilitator buyer path
  "buildNativeX402AuthEntry", "buildFacilitatorPayment",
  "validateFacilitatorUrl", "facilitatorPost", "payViaFacilitator",
  "ESTIMATED_LEDGER_SECONDS",
  // deploy your own policy
  "buildDeployPlan", "renderDeployScript", "runDeployPlan",
];

test("package root import exposes the curated public API and it works", async () => {
  const api = await import("tollgate");
  for (const name of ROOT_EXPORTS)
    assert.ok(name in api, `tollgate root export missing: ${name}`);
  // Not just present: the offline path runs through the root import.
  const r = api.simulate(
    { perTxCap: "1", windowLimit: "5", windowLedgers: 100,
      allowlist: ["GMERCHANT"] },
    [{ to: "GMERCHANT", amount: "0.5", ledger: 10 },
     { to: "GSTRANGER", amount: "0.5", ledger: 11 }]);
  assert.equal(r.allowed, 1);
  assert.equal(r.denied, 1);
  assert.equal(api.toStroops("1.5"), 15000000n);
  assert.equal(api.DENY_REASONS[15].code, "APPROVAL_REQUIRED");
});

test("subpath exports resolve, deep src paths stay working", async () => {
  const sim = await import("tollgate/simulate");
  assert.equal(typeof sim.simulate, "function");
  const lint = await import("tollgate/lint");
  assert.equal(typeof lint.lintPolicy, "function");
  const diff = await import("tollgate/diff");
  assert.equal(typeof diff.diffPolicies, "function");
  const rec = await import("tollgate/recommend");
  assert.equal(typeof rec.recommendPolicy, "function");
  const fac = await import("tollgate/facilitator");
  assert.equal(typeof fac.payViaFacilitator, "function");
  const auth = await import("tollgate/x402-auth");
  assert.equal(typeof auth.buildNativeX402AuthEntry, "function");
  // Back-compat: the deep path the README/examples used still resolves
  // to the same module instance as the root export.
  const deep = await import("tollgate/src/vault.js");
  const api = await import("tollgate");
  assert.equal(deep.VaultClient, api.VaultClient);
});

test("types entry exists and declares every root export (no drift)", () => {
  const pkg = JSON.parse(readFileSync(
    new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.types, "package.json must declare a types entry");
  assert.equal(pkg.exports?.["."]?.types, pkg.types,
    "exports['.'].types must match the top-level types entry");
  const dtsUrl = new URL("../" + pkg.types.replace(/^\.\//, ""),
    import.meta.url);
  assert.ok(existsSync(dtsUrl), `types file missing: ${pkg.types}`);
  const dts = readFileSync(dtsUrl, "utf8");
  for (const name of ROOT_EXPORTS)
    assert.match(dts, new RegExp(
      `export\\s+(declare\\s+)?(class|function|const)\\s+${name}\\b`),
      `index.d.ts must declare root export: ${name}`);
});
