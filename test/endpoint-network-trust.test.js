// Endpoint network discipline (JS + shell, same rule): Tollgate
// signs testnet only (passphrase hardcoded), so an endpoint that
// provably serves another network is never an honest config —
// it is a misconfiguration or a hijacked env var silently reading
// mainnet state as testnet fact (Horizon denial history, RPC
// simulations). Such hosts refuse named, value never echoed,
// instead of warning: a library-constructor warning would be
// invisible or corrupt MCP's stdout protocol, and the existing
// endpoint philosophy is already "junk refuses named at startup".
// Unknown hosts stay allowed untouched: an operator's own
// provider / self-hosted private testnet node is a trust decision
// and is indistinguishable by name from a lookalike
// (testnet.evil.com), so refusing by name would break BYO
// endpoints without stopping a hostile one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  assertRpcUrl, assertHorizonUrl, rpcUrlFromEnv, horizonUrlFromEnv,
} from "../src/vault.js";
import { validateFacilitatorUrl } from "../src/facilitator.js";

const REFUSE = [
  // Official SDF hosts that are not the three testnet endpoints.
  "https://horizon.stellar.org",
  "https://horizon-futurenet.stellar.org",
  "https://soroban-futurenet.stellar.org",
  "https://stellar.org",
  // Case / trailing-dot / port spellings of the same host.
  "https://HORIZON.STELLAR.ORG.",
  "https://horizon.stellar.org:443/x",
  // Provider hosts naming another network as a DNS label token.
  "https://mainnet.sorobanrpc.com",
  "https://soroban-mainnet.example.com/rpc",
  "https://mainnet-rpc.example.com",
  "https://horizon-pubnet.example.com",
  "https://futurenet.example.com",
];

const ACCEPT = [
  // The three official testnet endpoints (the defaults).
  "https://soroban-testnet.stellar.org",
  "https://horizon-testnet.stellar.org",
  "https://friendbot.stellar.org",
  // Own provider / self-hosted node: name proves nothing either way.
  "https://rpc.example.com/key",
  "https://rpc-testnet.example.com",
  "https://testnet.evil.com",
  "https://evil-testnet.com",
  "https://203.0.113.10:8000",
  "http://127.0.0.1:8000",
  "http://localhost:8000",
  // Network words outside the host, or inside a longer label,
  // are provider path/key material, not a network claim.
  "https://rpc.example.com/mainnet",
  "https://notmainnet.example.com",
];

test("JS endpoints: provably non-testnet hosts refuse named, value not echoed", () => {
  for (const u of REFUSE) {
    for (const [label, f] of [["rpcUrl", assertRpcUrl],
                              ["horizonUrl", assertHorizonUrl]]) {
      assert.throws(() => f(u),
        new RegExp(`${label} points at a non-testnet Stellar host`),
        `${label} ${u} must refuse`);
    }
  }
  // Env surfaces name the env var; provider key never echoed.
  for (const [name, f] of [["TOLLGATE_RPC_URL", rpcUrlFromEnv],
                           ["TOLLGATE_HORIZON_URL", horizonUrlFromEnv]]) {
    assert.throws(
      () => f({ [name]: "https://mainnet.example.com/SECRETKEY123" }),
      (e) => e.message.includes(name)
        && e.message.includes("non-testnet Stellar host")
        && !e.message.includes("SECRETKEY123"));
  }
});

test("JS endpoints: honest hosts accepted byte-identical", () => {
  for (const u of ACCEPT) {
    assert.equal(assertRpcUrl(u), u, u);
    assert.equal(assertHorizonUrl(u), u, u);
  }
  // Facilitator base: payload network is pinned stellar:testnet,
  // but a mainnet-named facilitator would still receive the
  // apiKey and signed payload — same refusal, same wording.
  for (const u of REFUSE) {
    assert.throws(() => validateFacilitatorUrl(u),
      /facilitatorUrl points at a non-testnet Stellar host/, u);
  }
  assert.equal(validateFacilitatorUrl("https://x402.org/facilitator"),
    "https://x402.org/facilitator");
  assert.equal(rpcUrlFromEnv({}), undefined);
  assert.equal(horizonUrlFromEnv({}), undefined);
});

function probe(env) {
  return spawnSync("bash", ["-c",
    'source scripts/lib-endpoints.sh && ' +
    'printf "rpc_args=[%s] friendbot=[%s]\\n" ' +
    '"${TOLLGATE_RPC_ARGS[*]:-}" "$TOLLGATE_FRIENDBOT"'],
    { encoding: "utf8", env: { ...process.env, ...env } });
}

test("shell endpoints: same non-testnet rule for RPC and friendbot", () => {
  for (const u of REFUSE) {
    const r = probe({ TOLLGATE_RPC_URL: u });
    assert.notEqual(r.status, 0, `RPC ${u} must refuse`);
    assert.match(r.stderr,
      /TOLLGATE_RPC_URL points at a non-testnet Stellar host/);
    const fb = probe({ TOLLGATE_FRIENDBOT_URL: u });
    assert.notEqual(fb.status, 0, `friendbot ${u} must refuse`);
    assert.match(fb.stderr,
      /TOLLGATE_FRIENDBOT_URL points at a non-testnet Stellar host/);
  }
  // Key in path never echoed on refusal.
  const keyed = probe({
    TOLLGATE_RPC_URL: "https://horizon.stellar.org/SECRETKEY123" });
  assert.notEqual(keyed.status, 0);
  assert.ok(!keyed.stderr.includes("SECRETKEY123"));
  assert.ok(!keyed.stdout.includes("SECRETKEY123"));
  // Honest hosts and unset defaults unchanged.
  for (const u of ACCEPT) {
    const r = probe({ TOLLGATE_RPC_URL: u });
    assert.equal(r.status, 0, `${u}: ${r.stderr}`);
    assert.ok(r.stdout.includes(`--rpc-url ${u}`), r.stdout);
  }
  const unset = probe({});
  assert.equal(unset.status, 0, unset.stderr);
  assert.match(unset.stdout,
    /rpc_args=\[\] friendbot=\[https:\/\/friendbot\.stellar\.org\]/);
});
