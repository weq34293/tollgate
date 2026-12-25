// VaultClient/OwnerClient constructor argument trust
// (2026-12-25 probe): both constructors destructured bare —
// unknown keys (a typo'd rpcURL believed to route to the
// operator's RPC while the public default served, a contractID
// typo constructing a client with no vault, a keypair/
// wrong-role keypair believed to sign) and extra positional
// arguments were silently ignored, array/string/number options
// constructed a junk client, a throwing field getter threw the
// seed itself, contractId accepted a seed/G address/ANSI/
// toString object/missing and only failed later unnamed (or
// rode an SDK error whole), agentKeypair/ownerKeypair accepted
// a seed string/missing/publicKey() returning or throwing a
// seed/C-address/no-sign shape, a throwing rpcImpl method
// getter threw its seed, a non-function invokeImpl constructed
// and failed unnamed at first write, and an intentPolicy
// getter threw its seed through validation. Snapshot+validate
// at construction, same recipes as standaloneOpts; honest
// wiring (explicit rpcImpl, rpcUrl, public-only agent key,
// intentPolicy, invokeImpl, undefined optionals) is unchanged.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, OwnerClient } from "../src/vault.js";

const VAULT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const KP = StellarSdk.Keypair.random();
const G = KP.publicKey();
const SEED = "S" + "A".repeat(55);
const ANSI = "\x1b[2K" + "x".repeat(5000);
const fakeRpc = { getAccount: async () => {},
  simulateTransaction: async () => {},
  sendTransaction: async () => {}, getTransaction: async () => {} };
const POLICY = { merchants: { [G]: { category: "data-api" } } };
const CLIENTS = [
  ["VaultClient", VaultClient, "agentKeypair",
   { contractId: VAULT, agentKeypair: KP, rpcImpl: fakeRpc }],
  ["OwnerClient", OwnerClient, "ownerKeypair",
   { contractId: VAULT, ownerKeypair: KP, rpcImpl: fakeRpc }],
];

function refusesClean(fn, pattern) {
  assert.throws(fn, (e) => {
    assert.match(e.message, pattern);
    assert.ok(!e.message.includes(SEED), "seed must not ride");
    assert.ok(!e.message.includes(SEED.slice(0, 32)),
      "seed prefix must not ride");
    assert.ok(!e.message.includes("\x1b"), "ANSI must not ride");
    assert.ok(e.message.length < 400, "refusal must be bounded");
    return true;
  });
}

test("honest construction unchanged: rpcImpl/rpcUrl/default/public-only/intentPolicy/invokeImpl/undefined optionals", async () => {
  const v = new VaultClient({ contractId: VAULT, agentKeypair: KP,
    rpcImpl: fakeRpc });
  assert.equal(v.contractId, VAULT);
  assert.equal(v.agentKeypair, KP);
  assert.equal(v.rpcImpl, fakeRpc);
  assert.equal(v.rpcUrl, null);
  assert.equal(v.intentPolicy, undefined);
  const https = new VaultClient({ contractId: VAULT, agentKeypair: KP,
    rpcUrl: "https://rpc.example.com/key" });
  assert.equal(https.rpcUrl, "https://rpc.example.com/key");
  // MCP wiring shape: explicit undefined optionals, public-only
  // agent (read-only mode), honest intent policy.
  const pub = StellarSdk.Keypair.fromPublicKey(G);
  const mcp = new VaultClient({ contractId: VAULT, agentKeypair: pub,
    intentPolicy: POLICY, rpcUrl: undefined });
  assert.equal(mcp.agentKeypair, pub);
  assert.equal(mcp.intentPolicy, POLICY);
  assert.equal(mcp.rpcUrl, null);
  const calls = [];
  const o = new OwnerClient({ contractId: VAULT, ownerKeypair: KP,
    invokeImpl: async (c) => { calls.push(c); return { ok: true }; } });
  assert.equal((await o.deposit("1")).ok, true);
  assert.equal(calls[0].contractId, VAULT);
  assert.equal(calls[0].signer, KP);
  const o2 = new OwnerClient({ contractId: VAULT, ownerKeypair: KP,
    rpcImpl: fakeRpc, invokeImpl: undefined });
  assert.equal(o2.rpcImpl, fakeRpc);
  assert.equal(o2.rpcUrl, null);
});

test("unknown/typo/identity keys refuse named on both constructors, unknown getter unread", () => {
  for (const [name, C, kpField, base] of CLIENTS) {
    const wrongRole = kpField === "agentKeypair"
      ? "ownerKeypair" : "agentKeypair";
    for (const extra of [{ rpcURL: "https://rpc.example.com" },
        { contractID: VAULT }, { keypair: KP },
        { signerKeypair: KP }, { [wrongRole]: KP },
        { bogus: 1 }, { [SEED]: 1 }]) {
      refusesClean(() => new C({ ...base, ...extra }),
        new RegExp(`${name} constructor argument`));
    }
    // Typo'd contractId alone: no vault at all, still refused.
    refusesClean(() => new C({ ...base, contractId: undefined,
      contractID: VAULT }), /unknown .* argument/);
    let read = false;
    refusesClean(() => new C({ ...base,
      get bogus() { read = true; throw new Error(SEED); } }),
      /unknown .* argument/);
    assert.equal(read, false, "unknown-key getter must not be read");
  }
});

test("extra arguments and non-object options refuse named on both", () => {
  for (const [name, C, , base] of CLIENTS) {
    refusesClean(() => new C(base, { contractId: VAULT }),
      new RegExp(`${name} constructor takes one argument`));
    for (const bad of [null, undefined, [VAULT, KP], VAULT, 42]) {
      refusesClean(() => new C(bad),
        new RegExp(`${name} constructor arguments must be an object`));
    }
  }
});

test("throwing known-field getter and unreadable options refuse named, seed not thrown", () => {
  for (const [name, C, , base] of CLIENTS) {
    refusesClean(() => new C({ ...base,
      get contractId() { throw new Error(SEED); } }),
      new RegExp(`${name} constructor argument contractId must be readable`));
    const proxy = new Proxy({ ...base },
      { ownKeys() { throw new Error(SEED); } });
    refusesClean(() => new C(proxy),
      new RegExp(`${name} constructor arguments must be a readable object`));
  }
});

test("contractId kind-checked (C...) at construction on both", () => {
  for (const [name, C, , base] of CLIENTS) {
    for (const bad of [SEED, G, ANSI, { toString: () => SEED },
        undefined, "", 42]) {
      refusesClean(() => new C({ ...base, contractId: bad }),
        new RegExp(`${name} constructor argument contractId`));
    }
  }
});

test("agent/owner keypair shape-checked at construction on both", () => {
  for (const [name, C, kpField, base] of CLIENTS) {
    for (const bad of [SEED, undefined, null, G,
        { publicKey: () => SEED, sign: () => {} },
        { publicKey: () => { throw new Error(SEED); },
          sign: () => {} },
        { publicKey: () => VAULT, sign: () => {} },
        { publicKey: () => G },
        { sign: () => {} }]) {
      refusesClean(() => new C({ ...base, [kpField]: bad }),
        new RegExp(`${name} constructor argument ${kpField}`));
    }
  }
});

test("rpc wiring, invokeImpl and intentPolicy shapes refuse named; honest refusals byte-preserved", () => {
  for (const [name, C, kpField, base] of CLIENTS) {
    refusesClean(() => new C({ ...base, rpcImpl:
      { get getAccount() { throw new Error(SEED); } } }),
      new RegExp(`${name} constructor argument rpcImpl must be readable`));
    // Pre-existing resolveRpc refusals pass through unchanged.
    assert.throws(() => new C({ contractId: VAULT, [kpField]: KP,
      rpcUrl: "http://rpc.example.com/provider-key-123" }),
      (e) => /^rpcUrl must/.test(e.message)
        && !e.message.includes("provider-key-123"));
    assert.throws(() => new C({ ...base,
      rpcUrl: "https://rpc.example.com" }),
      /pass rpcUrl or rpcImpl, not both/);
    assert.throws(() => new C({ ...base, rpcImpl: {} }),
      /rpcImpl must be a Soroban RPC server/);
  }
  for (const bad of ["x", null, {}, 42]) {
    refusesClean(() => new OwnerClient({ contractId: VAULT,
      ownerKeypair: KP, invokeImpl: bad }),
      /OwnerClient constructor argument invokeImpl must be a function/);
  }
  assert.throws(() => new OwnerClient({ contractId: VAULT,
    ownerKeypair: KP, rpcUrl: "https://rpc.example.com",
    invokeImpl: async () => ({ ok: true }) }), /invokeImpl/);
  refusesClean(() => new VaultClient({ contractId: VAULT,
    agentKeypair: KP, rpcImpl: fakeRpc, intentPolicy: null }),
    /intent policy must be an object/);
  refusesClean(() => new VaultClient({ contractId: VAULT,
    agentKeypair: KP, rpcImpl: fakeRpc,
    intentPolicy: { get merchants() { throw new Error(SEED); } } }),
    /VaultClient constructor argument intentPolicy must be readable/);
  // Honest malformed-policy refusal keeps its named bytes.
  assert.throws(() => new VaultClient({ contractId: VAULT,
    agentKeypair: KP, rpcImpl: fakeRpc,
    intentPolicy: { merchants: { [G]: { category: "x",
      hosts: ["https://api.example.com"] } } } }), /hosts/);
});
