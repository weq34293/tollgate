// Facilitator acceptance tests against a local mock (127.0.0.1 only).
//
// Scope note, matching the real API in src/facilitator.js: the module
// exports buildFacilitatorPayment + facilitatorPost only. There is no
// verify->settle orchestrator, no /supported parser, and no typed
// error type in src — facilitatorPost returns { status, body } for
// every HTTP response (non-JSON becomes { raw }) and only transport
// errors throw. The gate/matcher helpers below therefore encode the
// caller discipline those return values must support (the demo in
// demo/facilitator-demo.js gates settle on isValid === true); these
// tests pin the client contract that makes that discipline possible,
// so a change to status/body/error shape fails here first.
import { test } from "node:test";
import assert from "node:assert";
import http from "node:http";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  buildFacilitatorPayment,
  facilitatorPost,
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

/**
 * Start a mock facilitator on 127.0.0.1 (ephemeral port).
 * `routes` maps path -> { status, body } | { status, raw }, plus
 * optional { hold, onRespond }: `hold` is a promise the response
 * waits for, `onRespond` fires when the response is attempted.
 * Every request is recorded in `seen` as { method, url, headers,
 * body } with body the raw request text; `waitSeen(path)` resolves
 * once a request to `path` has been recorded (event-based, so
 * tests never guess with fixed sleeps).
 */
async function mockFacilitator(t, routes) {
  const seen = [];
  const waiters = new Map(); // path -> [resolve]
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      for (const resolve of waiters.get(req.url) ?? []) resolve();
      waiters.delete(req.url);
      const route = routes[req.url] ?? { status: 404, body: { error: "no route" } };
      const respond = () => {
        route.onRespond?.();
        if (res.destroyed || res.writableEnded) return;
        const text = route.raw ?? JSON.stringify(route.body ?? {});
        res.writeHead(route.status ?? 200, {
          "Content-Type": route.raw ? "text/html" : "application/json",
          Connection: "close",
        });
        res.end(text);
      };
      if (route.hold) route.hold.then(respond);
      else respond();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const waitSeen = (path) =>
    seen.some((r) => r.url === path)
      ? Promise.resolve()
      : new Promise((resolve) =>
          waiters.set(path, [...(waiters.get(path) ?? []), resolve]),
        );
  return { url: `http://127.0.0.1:${server.address().port}`, seen, waitSeen };
}

// Caller gate: settle only on an HTTP-200 verify whose body says
// isValid === true (strictly). Anything else — rejection, ambiguous
// body, 5xx, non-JSON — must never reach /settle, and a transport
// error propagates before settle can be attempted.
async function verifyThenSettle({ facilitatorUrl, payment, apiKey, timeoutMs, fetchImpl }) {
  const verify = await facilitatorPost({
    facilitatorUrl,
    route: "/verify",
    ...payment,
    apiKey,
    timeoutMs,
    fetchImpl,
  });
  if (!(verify.status === 200 && verify.body?.isValid === true)) {
    return { verify, settle: null };
  }
  const settle = await facilitatorPost({
    facilitatorUrl,
    route: "/settle",
    ...payment,
    apiKey,
    timeoutMs,
    fetchImpl,
  });
  return { verify, settle };
}

test("mock: verify rejection never reaches /settle, reason preserved", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/verify": {
      status: 200,
      body: {
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_signature_expired",
        payer: VAULT,
      },
    },
    "/settle": { status: 200, body: { success: true } },
  });
  const { paymentPayload, paymentRequirements } = build();
  const { verify, settle } = await verifyThenSettle({
    facilitatorUrl: url,
    payment: { paymentPayload, paymentRequirements },
  });
  assert.equal(verify.body.isValid, false);
  assert.equal(
    verify.body.invalidReason,
    "invalid_exact_stellar_payload_signature_expired",
  );
  assert.equal(settle, null);
  assert.deepEqual(seen.map((r) => r.url), ["/verify"]);
});

test("ambiguous verify bodies (missing/string/number isValid, null, array) never settle", async () => {
  const bodies = [{}, { isValid: "true" }, { isValid: 1 }, null, [], "ok"];
  for (const body of bodies) {
    const calls = [];
    const fetchImpl = async (u) => {
      calls.push(u);
      return { status: 200, text: async () => JSON.stringify(body) };
    };
    const { paymentPayload, paymentRequirements } = build();
    const { settle } = await verifyThenSettle({
      facilitatorUrl: "http://127.0.0.1:9",
      payment: { paymentPayload, paymentRequirements },
      fetchImpl,
    });
    assert.equal(settle, null, `body ${JSON.stringify(body)} must not settle`);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].endsWith("/verify"));
  }
});

test("mock: verify 5xx is returned (not thrown) with status+body, and never settles", async (t) => {
  // Even a 500 whose body claims isValid must not settle: the caller
  // needs the HTTP status, so facilitatorPost must surface it rather
  // than throw or swallow it.
  const { url, seen } = await mockFacilitator(t, {
    "/verify": { status: 500, body: { isValid: true, error: "boom" } },
    "/settle": { status: 200, body: { success: true } },
  });
  const { paymentPayload, paymentRequirements } = build();
  const { verify, settle } = await verifyThenSettle({
    facilitatorUrl: url,
    payment: { paymentPayload, paymentRequirements },
  });
  assert.equal(verify.status, 500);
  assert.deepEqual(verify.body, { isValid: true, error: "boom" });
  assert.equal(settle, null);
  assert.deepEqual(seen.map((r) => r.url), ["/verify"]);
});

test("mock: non-JSON verify response becomes { raw } (truncated) and never settles", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/verify": { status: 502, raw: `<html>${"x".repeat(2000)}</html>` },
    "/settle": { status: 200, body: { success: true } },
  });
  const { paymentPayload, paymentRequirements } = build();
  const { verify, settle } = await verifyThenSettle({
    facilitatorUrl: url,
    payment: { paymentPayload, paymentRequirements },
  });
  assert.equal(verify.status, 502);
  assert.equal(typeof verify.body.raw, "string");
  assert.equal(verify.body.raw.length, 500, "raw body is truncated to 500 chars");
  assert.equal(verify.body.isValid, undefined);
  assert.equal(settle, null);
  assert.deepEqual(seen.map((r) => r.url), ["/verify"]);
});

test("mock: verify timeout throws a recognizable abort error and never settles", async (t) => {
  // Deterministic synchronization, no fixed sleeps. The previous
  // version raced a 50ms client timeout against connection setup:
  // under parallel load the abort tore the connection down before
  // the server recorded /verify, so `seen` stayed [] no matter how
  // long the test slept afterwards (28/48 failures at 16-way
  // parallelism, always actual []). Here the server holds its
  // /verify response on a gate, and the fetch wrapper propagates
  // facilitatorPost's timeout abort to the real fetch only after
  // the server has recorded /verify — whichever happens first,
  // timeout or request arrival, the outcome is the same.
  let releaseVerify;
  const hold = new Promise((r) => (releaseVerify = r));
  let markResponded;
  const responded = new Promise((r) => (markResponded = r));
  const { url, seen, waitSeen } = await mockFacilitator(t, {
    "/verify": { status: 200, body: { isValid: true }, hold, onRespond: markResponded },
    "/settle": { status: 200, body: { success: true } },
  });
  const seenVerify = waitSeen("/verify");
  const fetchImpl = (u, opts) => {
    const ctl = new AbortController();
    const propagate = () =>
      seenVerify.then(() => ctl.abort(opts.signal.reason));
    if (opts.signal.aborted) propagate();
    else opts.signal.addEventListener("abort", propagate, { once: true });
    return fetch(u, { ...opts, signal: ctl.signal });
  };
  const { paymentPayload, paymentRequirements } = build();
  await assert.rejects(
    verifyThenSettle({
      facilitatorUrl: url,
      payment: { paymentPayload, paymentRequirements },
      timeoutMs: 50,
      fetchImpl,
    }),
    (e) => e.name === "TimeoutError" || e.name === "AbortError",
  );
  // Release the held (now late) verify response and wait until the
  // server actually attempts it; even then no /settle may appear.
  releaseVerify();
  await responded;
  assert.deepEqual(seen.map((r) => r.url), ["/verify"]);
});

test("transport error from fetch propagates unchanged and never settles", async () => {
  const calls = [];
  const boom = new TypeError("fetch failed");
  const fetchImpl = async (u) => {
    calls.push(u);
    throw boom;
  };
  const { paymentPayload, paymentRequirements } = build();
  await assert.rejects(
    verifyThenSettle({
      facilitatorUrl: "http://127.0.0.1:9",
      payment: { paymentPayload, paymentRequirements },
      fetchImpl,
    }),
    (e) => e === boom,
  );
  assert.equal(calls.length, 1);
});

test("mock: verify ok -> settle sends byte-identical body, same auth, success parsed", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/verify": { status: 200, body: { isValid: true, payer: VAULT } },
    "/settle": {
      status: 200,
      body: {
        success: true,
        transaction: "a".repeat(64),
        network: "stellar:testnet",
        payer: VAULT,
      },
    },
  });
  const { paymentPayload, paymentRequirements } = build();
  const { verify, settle } = await verifyThenSettle({
    facilitatorUrl: `${url}/`,
    payment: { paymentPayload, paymentRequirements },
    apiKey: "test-key-not-a-secret",
  });
  assert.equal(verify.body.isValid, true);
  assert.equal(settle.status, 200);
  assert.equal(settle.body.success, true);
  assert.equal(settle.body.network, "stellar:testnet");
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), [
    "POST /verify",
    "POST /settle",
  ]);
  // The settled payment is exactly the verified payment: same raw
  // request bytes, so payload/requirements cannot drift between calls.
  assert.equal(seen[1].body, seen[0].body);
  const sent = JSON.parse(seen[1].body);
  assert.deepEqual(sent.paymentRequirements, paymentRequirements);
  assert.deepEqual(sent.paymentPayload, paymentPayload);
  for (const r of seen) {
    assert.equal(r.headers.authorization, "Bearer test-key-not-a-secret");
    assert.match(r.headers["content-type"], /application\/json/);
  }
});

test("mock: settle failure is surfaced verbatim, exactly one attempt (no silent retry)", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/verify": { status: 200, body: { isValid: true, payer: VAULT } },
    "/settle": {
      status: 200,
      body: { success: false, errorReason: "invalid_exact_stellar_payload_fee_too_low" },
    },
  });
  const { paymentPayload, paymentRequirements } = build();
  const { settle } = await verifyThenSettle({
    facilitatorUrl: url,
    payment: { paymentPayload, paymentRequirements },
  });
  assert.equal(settle.body.success, false);
  assert.equal(
    settle.body.errorReason,
    "invalid_exact_stellar_payload_fee_too_low",
  );
  assert.deepEqual(seen.map((r) => r.url), ["/verify", "/settle"]);
});

test("mock: without an apiKey no Authorization header is sent", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/verify": { status: 200, body: { isValid: true } },
  });
  const { paymentPayload, paymentRequirements } = build();
  await facilitatorPost({
    facilitatorUrl: url,
    route: "/verify",
    paymentPayload,
    paymentRequirements,
  });
  assert.equal(seen[0].headers.authorization, undefined);
});

// Caller-side /supported predicate (src has no parser): a facilitator
// is usable only if some kind is exact on stellar:testnet at v2.
const supportsExactTestnet = (body) =>
  Array.isArray(body?.kinds) &&
  body.kinds.some(
    (k) =>
      k?.x402Version === 2 &&
      k?.scheme === "exact" &&
      k?.network === "stellar:testnet",
  );

test("mock: /supported is a bodyless GET; exact stellar:testnet kind is found among others", async (t) => {
  const { url, seen } = await mockFacilitator(t, {
    "/supported": {
      status: 200,
      body: {
        kinds: [
          { x402Version: 2, scheme: "exact", network: "stellar:pubnet" },
          { x402Version: 2, scheme: "upto", network: "stellar:testnet" },
          {
            x402Version: 2,
            scheme: "exact",
            network: "stellar:testnet",
            extra: { areFeesSponsored: true },
          },
        ],
        extensions: [],
        signers: { "stellar:*": ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"] },
      },
    },
  });
  const r = await facilitatorPost({
    facilitatorUrl: url,
    route: "/supported",
    apiKey: "test-key-not-a-secret",
  });
  assert.equal(r.status, 200);
  assert.equal(supportsExactTestnet(r.body), true);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].body, "", "GET /supported must not carry a body");
  assert.equal(seen[0].headers.authorization, "Bearer test-key-not-a-secret");
});

test("mock: /supported without exact stellar:testnet (or non-JSON) does not match", async (t) => {
  const cases = [
    {
      route: {
        status: 200,
        body: {
          kinds: [
            { x402Version: 2, scheme: "exact", network: "stellar:pubnet" },
            { x402Version: 1, scheme: "exact", network: "stellar:testnet" },
            { x402Version: 2, scheme: "upto", network: "stellar:testnet" },
          ],
        },
      },
    },
    { route: { status: 200, body: { kinds: [] } } },
    { route: { status: 503, raw: "service unavailable" } },
  ];
  for (const { route } of cases) {
    const { url } = await mockFacilitator(t, { "/supported": route });
    const r = await facilitatorPost({ facilitatorUrl: url, route: "/supported" });
    assert.equal(supportsExactTestnet(r.body), false, JSON.stringify(route));
  }
});

test("mock: empty and non-object JSON bodies are preserved, not coerced", async (t) => {
  const { url } = await mockFacilitator(t, {
    "/verify": { status: 204, raw: "" },
    "/settle": { status: 200, raw: JSON.stringify([{ success: true }]) },
  });
  const { paymentPayload, paymentRequirements } = build();
  const empty = await facilitatorPost({
    facilitatorUrl: url,
    route: "/verify",
    paymentPayload,
    paymentRequirements,
  });
  assert.equal(empty.status, 204);
  assert.deepEqual(empty.body, { raw: "" });
  const array = await facilitatorPost({
    facilitatorUrl: url,
    route: "/settle",
    paymentPayload,
    paymentRequirements,
  });
  assert.deepEqual(array.body, [{ success: true }]);
});

test("build rejects invalid amount/ledger/timeout/addresses locally, before any network", () => {
  const bad = [
    [{ amountStroops: 0n }, /positive BigInt/],
    [{ amountStroops: -1n }, /positive BigInt/],
    [{ amountStroops: 5_000_000 }, /positive BigInt/],
    [{ currentLedger: 0 }, /currentLedger/],
    [{ currentLedger: 6_000_000.5 }, /currentLedger/],
    [{ maxTimeoutSeconds: 0 }, /maxTimeoutSeconds/],
    [{ maxTimeoutSeconds: -30 }, /maxTimeoutSeconds/],
    [{ vaultId: StellarSdk.Keypair.random().publicKey() }, /vaultId/],
    [{ tokenId: StellarSdk.Keypair.random().publicKey() }, /tokenId/],
    [{ credentialsVersion: 3 }, /credentialsVersion/],
  ];
  for (const [overrides, pattern] of bad) {
    assert.throws(() => build(overrides), pattern, JSON.stringify(Object.keys(overrides)));
  }
  assert.throws(() => build({ payTo: "not-an-address" }));
});

test("requirements, accepted, tx transfer and auth invocation all agree on amount/asset/payTo", () => {
  // Mismatch is impossible by construction; pin that for non-default
  // values so a refactor cannot desync requirements from the signed
  // transfer the facilitator actually settles.
  const payTo = StellarSdk.Keypair.random().publicKey();
  const { paymentPayload, paymentRequirements } = build({
    payTo,
    amountStroops: 1n,
    maxTimeoutSeconds: 60,
    resource: { url: "https://example.com/paid", description: "d", mimeType: "text/plain" },
  });
  assert.equal(paymentRequirements.amount, "1");
  assert.equal(paymentRequirements.asset, TOKEN);
  assert.equal(paymentRequirements.payTo, payTo);
  assert.deepEqual(paymentPayload.accepted, paymentRequirements);
  assert.equal(paymentPayload.resource.url, "https://example.com/paid");

  const tx = StellarSdk.TransactionBuilder.fromXDR(
    paymentPayload.payload.transaction,
    StellarSdk.Networks.TESTNET,
  );
  const op = tx.operations[0];
  assert.equal(
    StellarSdk.Address.fromScAddress(op.func.invokeContract.contractAddress).toString(),
    TOKEN,
  );
  assert.deepEqual(
    op.func.invokeContract.args.map((a) => StellarSdk.scValToNative(a)),
    [VAULT, payTo, 1n],
  );
  const authInvoke = op.auth[0].rootInvocation.function.contractFn;
  assert.equal(
    StellarSdk.Address.fromScAddress(authInvoke.contractAddress).toString(),
    TOKEN,
  );
  assert.equal(authInvoke.functionName.toString(), "transfer");
  assert.deepEqual(
    authInvoke.args.map((a) => StellarSdk.scValToNative(a)),
    [VAULT, payTo, 1n],
  );
});

test("short maxTimeoutSeconds keeps expiration strictly after currentLedger", () => {
  const { signatureExpirationLedger } = build({
    currentLedger: 6_000_000,
    maxTimeoutSeconds: 5,
  });
  assert.equal(signatureExpirationLedger, 6_000_001);
});
