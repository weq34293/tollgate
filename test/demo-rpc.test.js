// Demo entry points honor TOLLGATE_RPC_URL like the clients, MCP,
// operate tools and deploy scripts already do. Before this, every
// RPC-touching demo/*.js imported the module-level public `rpc`
// (or built a VaultClient with no rpc wiring): an operator who set
// their own provider still simulated/submitted/read through the
// rate-limited public testnet endpoint, silently — and a junk value
// was never refused, the demo just walked past it to the secret /
// env checks. Explorer links in demo evidence were also hand-rolled
// stellar.expert literals instead of the shared explorerTx /
// explorerContract helpers, so the display domain had five copies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Every demo that touches Soroban RPC. usdc-setup.js is Horizon-only
// (already wired via horizonFromEnv) and deliberately excluded.
const DEMOS = [
  "demo/approval-demo.js",
  "demo/facilitator-demo.js",
  "demo/fleet-native-demo.js",
  "demo/force-denials.js",
  "demo/native-x402-demo.js",
  "demo/vault-demo.js",
  "demo/verify-live.js",
  "demo/x402-merchant.js",
];

test("demos honor TOLLGATE_RPC_URL: junk refused named before secrets/network, wiring static-guarded", () => {
  // Junk (plaintext, key in path) refuses named at startup, value
  // never echoed, before any secret is read or network call made.
  for (const demo of DEMOS) {
    const r = spawnSync(process.execPath, [demo], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        PATH: process.env.PATH,
        TOLLGATE_RPC_URL: "http://rpc.example.com/SECRETKEY123",
      },
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    assert.notEqual(r.status, 0, `${demo} must refuse junk RPC`);
    assert.match(out, /TOLLGATE_RPC_URL/, `${demo}: ${out}`);
    assert.ok(!out.includes("SECRETKEY123"), `${demo} echoed the value`);
  }

  for (const demo of DEMOS) {
    const src = readFileSync(demo, "utf8");
    // Resolved from env, never the bare public default import.
    assert.match(src, /rpcFromEnv\(process\.env\)/, demo);
    assert.doesNotMatch(src, /import \{[^}]*\brpc\b[^}]*\} from "\.\.\/src\/vault\.js"/,
      `${demo} still imports the public rpc default`);
    // Usage line names the optional own-provider env.
    assert.match(src, /guardNoArgs\("[^"]*TOLLGATE_RPC_URL/, demo);
    // Explorer display links come from the shared helpers, not
    // hand-rolled domain literals.
    assert.doesNotMatch(src, /stellar\.expert/, demo);
    // Every VaultClient construction routes through the env RPC.
    for (const m of src.matchAll(/new VaultClient\(\{([\s\S]*?)\}\)/g)) {
      assert.match(m[1], /rpcImpl/, `${demo} VaultClient without rpcImpl`);
    }
  }
  // approval-demo's owner helpers route through the same server.
  const approval = readFileSync("demo/approval-demo.js", "utf8");
  for (const fn of ["getPending", "approveSpend", "rejectSpend"]) {
    for (const m of approval.matchAll(new RegExp(`${fn}\\(\\{([^}]*)\\}\\)`, "g"))) {
      assert.match(m[1], /rpcImpl/, `approval ${fn} without rpcImpl`);
    }
  }
});
