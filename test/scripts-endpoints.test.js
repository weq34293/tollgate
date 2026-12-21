// Deploy scripts honor the same endpoint discipline as the JS
// clients. Before this, scripts/deploy-*.sh (now shipped in the npm
// tarball) called the stellar CLI with only `--network testnet` and
// curled a hardcoded friendbot: an operator who set
// TOLLGATE_RPC_URL for their own provider still deployed/invoked
// through the rate-limited public RPC, silently — the same
// silently-ignored-config failure the JS side already fixed.
// scripts/lib-endpoints.sh validates TOLLGATE_RPC_URL /
// TOLLGATE_FRIENDBOT_URL (https; http loopback only; junk refused
// named, value never echoed) and yields --rpc-url args only when
// set, so unset keeps the public default byte-for-byte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DEPLOY = [
  "scripts/deploy-testnet.sh",
  "scripts/deploy-fleet.sh",
  "scripts/deploy-approval.sh",
  "scripts/deploy-native-x402.sh",
];

function probe(env) {
  return spawnSync("bash", ["-c",
    'source scripts/lib-endpoints.sh && ' +
    'printf "rpc_args=[%s] friendbot=[%s]\\n" ' +
    '"${TOLLGATE_RPC_ARGS[*]:-}" "$TOLLGATE_FRIENDBOT"'],
    { encoding: "utf8", env: { ...process.env, ...env } });
}

test("deploy scripts: own RPC/friendbot env wired, junk refused named, unset keeps public defaults", () => {
  // Unset / empty / whitespace: no --rpc-url args (stellar CLI public
  // testnet default exactly), friendbot default unchanged.
  for (const env of [{}, { TOLLGATE_RPC_URL: "" }, { TOLLGATE_RPC_URL: "  " }]) {
    const r = probe(env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout,
      /rpc_args=\[\] friendbot=\[https:\/\/friendbot\.stellar\.org\]/);
  }
  // Own https provider (trimmed) becomes --rpc-url; friendbot override.
  const own = probe({
    TOLLGATE_RPC_URL: " https://rpc.example.com/key ",
    TOLLGATE_FRIENDBOT_URL: "https://friendbot.example.com",
  });
  assert.equal(own.status, 0, own.stderr);
  assert.match(own.stdout,
    /rpc_args=\[--rpc-url https:\/\/rpc\.example\.com\/key\] friendbot=\[https:\/\/friendbot\.example\.com\]/);
  // Loopback http (local quickstart node) allowed, like the clients.
  const local = probe({ TOLLGATE_RPC_URL: "http://127.0.0.1:8000" });
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /--rpc-url http:\/\/127\.0\.0\.1:8000/);
  // Junk refuses named, value (provider key) never echoed.
  for (const [name, bad] of [
    ["TOLLGATE_RPC_URL", "http://rpc.example.com/SECRETKEY123"],
    ["TOLLGATE_RPC_URL", "not a url"],
    ["TOLLGATE_FRIENDBOT_URL", "http://friendbot.example.com/SECRETKEY123"],
  ]) {
    const r = probe({ [name]: bad });
    assert.notEqual(r.status, 0, `${name}=${bad} must refuse`);
    assert.match(r.stderr, new RegExp(name));
    assert.ok(!r.stderr.includes("SECRETKEY123"), "value never echoed");
    assert.ok(!r.stdout.includes("SECRETKEY123"), "value never echoed");
  }
  // Every deploy script sources the lib, passes the args to its
  // network-touching stellar calls, and hardcodes no endpoint.
  for (const f of DEPLOY) {
    const s = readFileSync(f, "utf8");
    assert.match(s, /source scripts\/lib-endpoints\.sh/, f);
    assert.match(s, /TOLLGATE_RPC_ARGS/, f);
    assert.ok(!s.includes("friendbot.stellar.org"), `${f} friendbot via lib`);
    assert.ok(!/http:\/\//.test(s), `${f} no plaintext http`);
    for (const line of s.split("\n")) {
      if (/stellar contract (deploy|invoke|asset deploy)/.test(line)) {
        assert.match(line, /TOLLGATE_RPC_ARGS/, `${f}: ${line.trim()}`);
      }
    }
  }
});
