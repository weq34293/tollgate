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
import { readFileSync, existsSync, mkdtempSync, symlinkSync,
  statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  // deterministic intent binding
  "checkIntent", "withIntentGate", "validateIntentPolicy",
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

// The MCP server is the agent-native install surface: an MCP client
// config should be `npx -y --package=github:weq34293/tollgate
// tollgate-mcp`, not a relative src/mcp.js path that only resolves
// when the client's cwd happens to be a clone. That needs a package
// "bin", a shebang + exec bit on the target, and a main guard that
// survives npm's bin symlink (node_modules/.bin/tollgate-mcp ->
// ../tollgate/src/mcp.js): argv[1] is the symlink, import.meta.url
// is the real path, so a naive equality guard exits 0 silently and
// the client sees a dead server.
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "package-entry-test", version: "0" } } })
  + "\n";

function assertServes(label, command, args) {
  const r = spawnSync(command, args,
    { input: INIT, encoding: "utf8", timeout: 15000,
      env: { ...process.env, TOLLGATE_VAULT: "",
        TOLLGATE_AGENT_SECRET: "", TOLLGATE_AGENT_PUBLIC: "",
        TOLLGATE_INTENT_POLICY: "" } });
  assert.equal(r.status, 0, `${label}: exit ${r.status} ${r.stderr}`);
  const reply = JSON.parse(r.stdout.trim().split("\n")[0]);
  assert.equal(reply.result.serverInfo.name, "tollgate",
    `${label}: no initialize reply, stdout=${r.stdout}`);
}

test("package bin tollgate-mcp is declared, shebanged, executable", () => {
  const pkg = JSON.parse(readFileSync(
    new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.bin?.["tollgate-mcp"], "src/mcp.js",
    "package.json must declare bin tollgate-mcp -> src/mcp.js");
  const target = new URL("../src/mcp.js", import.meta.url);
  assert.match(readFileSync(target, "utf8"), /^#!\/usr\/bin\/env node\n/,
    "src/mcp.js must start with a node shebang");
  assert.ok(statSync(target).mode & 0o111,
    "src/mcp.js must carry the exec bit");
  assertServes("direct exec", fileURLToPath(target), []);
});

test("MCP server serves when launched through a bin symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-bin-"));
  const link = join(dir, "tollgate-mcp");
  symlinkSync(fileURLToPath(new URL("../src/mcp.js", import.meta.url)),
    link);
  // Both shapes npm produces: node <symlink> and direct exec of it.
  assertServes("node symlink", process.execPath, [link]);
  assertServes("exec symlink", link, []);
});

// The README advertises the subpaths and TypeScript declarations
// together, but only the root export carried a "types" condition:
// a strict TypeScript adopter importing tollgate/intent (or /lint,
// /facilitator, ...) got implicit any (TS7016) for exactly the
// surfaces the docs push. Every curated subpath must ship a .d.ts
// declaring its module's full runtime export surface, so a new
// export cannot silently ship untyped.
test("every subpath export ships types declaring its full surface", async () => {
  const pkg = JSON.parse(readFileSync(
    new URL("../package.json", import.meta.url), "utf8"));
  const subpaths = Object.entries(pkg.exports).filter(([key]) =>
    key !== "." && key !== "./package.json" && !key.includes("*"));
  assert.ok(subpaths.length >= 8, "expected the curated subpaths");
  for (const [key, entry] of subpaths) {
    assert.equal(typeof entry, "object",
      `${key} must be a conditions object with types, got ${JSON.stringify(entry)}`);
    assert.ok(entry.types, `${key} must declare a types condition`);
    assert.ok(entry.default, `${key} must keep a default condition`);
    const dtsUrl = new URL("../" + entry.types.replace(/^\.\//, ""),
      import.meta.url);
    assert.ok(existsSync(dtsUrl), `${key} types file missing: ${entry.types}`);
    const dts = readFileSync(dtsUrl, "utf8");
    const mod = await import("tollgate" + key.slice(1));
    for (const name of Object.keys(mod))
      assert.match(dts, new RegExp(
        `export\\s+(declare\\s+)?(class|function|const)\\s+${name}\\b` +
        `|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`),
        `${entry.types} must declare ${key} export: ${name}`);
  }
});
