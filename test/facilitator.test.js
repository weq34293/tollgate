import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  buildFacilitatorPayment,
  facilitatorPost,
  ESTIMATED_LEDGER_SECONDS,
} from "../src/facilitator.js";

const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";

function build(overrides = {}) {
  const agentKeypair = StellarSdk.Keypair.random();
  const payTo = StellarSdk.Keypair.random().publicKey();
  const built = buildFacilitatorPayment({
    vaultId: VAULT,
    tokenId: TOKEN,
    payTo,
    amountStroops: 5_000_000n,
    agentKeypair,
    currentLedger: 6_000_000,
    ...overrides,
  });
  return { ...built, agentKeypair, payTo };
}

test("requirements follow the exact-on-Stellar v2 shape", () => {
  const { paymentRequirements, paymentPayload, payTo } = build();
  assert.deepEqual(paymentRequirements, {
    scheme: "exact",
    network: "stellar:testnet",
    amount: "5000000",
    asset: TOKEN,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true },
  });
  assert.equal(paymentPayload.x402Version, 2);
  assert.deepEqual(paymentPayload.accepted, paymentRequirements);
});

test("payload transaction: one unsigned transfer invoke, vault-payer auth entry", () => {
  const { paymentPayload, agentKeypair, payTo } = build();
  const tx = StellarSdk.TransactionBuilder.fromXDR(
    paymentPayload.payload.transaction,
    StellarSdk.Networks.TESTNET,
  );
  assert.equal(tx.source, agentKeypair.publicKey());
  assert.equal(tx.signatures.length, 0, "envelope must be unsigned");
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0];
  assert.equal(op.type, "invokeHostFunction");
  const invoke = op.func.invokeContract;
  assert.equal(
    StellarSdk.Address.fromScAddress(invoke.contractAddress).toString(),
    TOKEN,
  );
  assert.equal(invoke.functionName.toString(), "transfer");
  const args = invoke.args.map((a) => StellarSdk.scValToNative(a));
  assert.deepEqual(args, [VAULT, payTo, 5_000_000n]);
  assert.equal(op.auth.length, 1);
  const creds = op.auth[0].credentials.address;
  assert.equal(StellarSdk.Address.fromScAddress(creds.address).toString(), VAULT);
  // BytesN<64> signature: scvBytes of 64 bytes, not a G-account map.
  assert.equal(creds.signature.type, "scvBytes");
  assert.equal(Buffer.from(creds.signature.bytes.toBytes()).length, 64);
});

test("auth expiration sits inside the scheme window", () => {
  const currentLedger = 6_000_000;
  const maxTimeoutSeconds = 300;
  const { signatureExpirationLedger } = build({ currentLedger, maxTimeoutSeconds });
  const bound =
    currentLedger + Math.ceil(maxTimeoutSeconds / ESTIMATED_LEDGER_SECONDS);
  assert.ok(signatureExpirationLedger > currentLedger);
  assert.ok(signatureExpirationLedger <= bound);
});

test("facilitatorPost sends the v2 body and bearer key, parses JSON", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, text: async () => JSON.stringify({ isValid: true, payer: VAULT }) };
  };
  const { paymentPayload, paymentRequirements } = build();
  const r = await facilitatorPost({
    facilitatorUrl: "https://facilitator.example/x402/testnet/",
    route: "/verify",
    paymentPayload,
    paymentRequirements,
    apiKey: "test-key-not-a-secret",
    fetchImpl,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { isValid: true, payer: VAULT });
  assert.equal(calls[0].url, "https://facilitator.example/x402/testnet/verify");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-key-not-a-secret");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.x402Version, 2);
  assert.deepEqual(sent.paymentRequirements, paymentRequirements);
  assert.equal(sent.paymentPayload.payload.transaction, paymentPayload.payload.transaction);
});

test("facilitatorPost surfaces a rejection body verbatim", async () => {
  const fetchImpl = async () => ({
    status: 200,
    text: async () =>
      JSON.stringify({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_event_not_transfer",
        payer: VAULT,
      }),
  });
  const { paymentPayload, paymentRequirements } = build();
  const r = await facilitatorPost({
    facilitatorUrl: "https://facilitator.example",
    route: "/verify",
    paymentPayload,
    paymentRequirements,
    fetchImpl,
  });
  assert.equal(r.body.isValid, false);
  assert.equal(
    r.body.invalidReason,
    "invalid_exact_stellar_payload_event_not_transfer",
  );
});

test("facilitatorPost rejects unknown routes without calling fetch", async () => {
  let called = false;
  await assert.rejects(
    facilitatorPost({
      facilitatorUrl: "https://facilitator.example",
      route: "/admin",
      paymentPayload: {},
      paymentRequirements: {},
      fetchImpl: async () => {
        called = true;
      },
    }),
    /unknown facilitator route/,
  );
  assert.equal(called, false);
});

test("facilitatorPost refuses plaintext http to a non-loopback host (apiKey + signed payload never in clear)", async () => {
  let called = false;
  await assert.rejects(
    facilitatorPost({
      facilitatorUrl: "http://facilitator.example",
      route: "/settle",
      paymentPayload: {},
      paymentRequirements: {},
      apiKey: "secret-key",
      fetchImpl: async () => { called = true; },
    }),
    /https/,
  );
  assert.equal(called, false);
});

test("facilitatorPost rejects URLs that would misroute or leak credentials, without echoing the value", async () => {
  for (const facilitatorUrl of [
    "https://facilitator.example?tenant=1", // route would land in the query string
    "https://facilitator.example/#frag",
    "https://user:hunter2@facilitator.example", // userinfo credentials
    "ftp://facilitator.example",
    "facilitator.example", // not a URL at all
    "",
  ]) {
    let called = false;
    await assert.rejects(
      facilitatorPost({
        facilitatorUrl,
        route: "/verify",
        paymentPayload: {},
        paymentRequirements: {},
        fetchImpl: async () => { called = true; },
      }),
      (e) => /facilitatorUrl/.test(e.message) && !e.message.includes("hunter2"),
      facilitatorUrl,
    );
    assert.equal(called, false, facilitatorUrl);
  }
});

test("facilitatorPost still allows http loopback (local mock) and normalizes trailing slashes", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { status: 200, text: async () => JSON.stringify({ isValid: true }) };
  };
  for (const facilitatorUrl of [
    "http://127.0.0.1:9//",
    "http://localhost:9/",
    "http://[::1]:9",
    "https://facilitator.example/x402/testnet//",
  ]) {
    const r = await facilitatorPost({
      facilitatorUrl, route: "/verify",
      paymentPayload: {}, paymentRequirements: {}, fetchImpl,
    });
    assert.equal(r.status, 200, facilitatorUrl);
  }
  assert.deepEqual(calls, [
    "http://127.0.0.1:9/verify",
    "http://localhost:9/verify",
    "http://[::1]:9/verify",
    "https://facilitator.example/x402/testnet/verify",
  ]);
});
