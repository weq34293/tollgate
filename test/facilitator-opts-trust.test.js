import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { buildFacilitatorPayment, facilitatorPost, payViaFacilitator,
  validateFacilitatorUrl, facilitatorVerifyAccepted,
  facilitatorSettleVerdict } from "../src/facilitator.js";

// Facilitator-entry opts trust (2026-12-25 probe): buildFacilitator-
// Payment / facilitatorPost / payViaFacilitator destructured bare —
// unknown keys (netwrok believed to pick pubnet, an ownerKeypair
// seed believed to sign, api_key believed to authenticate while no
// Authorization header was sent, a chek typo silently skipping the
// policy gate and settling, intentPolic believed to bind purpose)
// and extra arguments were silently ignored, null threw unnamed
// while string/array misreported, a throwing getter threw the seed
// itself, payTo rode the SDK address error whole (seed/ANSI/
// credentialed URL), a seed-shaped resource/description was
// embedded in the payload sent to the facilitator, a numeric/
// object/seed-shaped apiKey was coerced into the Bearer header and
// transmitted, timeoutMs/fetchImpl junk failed unnamed (in
// payViaFacilitator only after the policy check's side effects), a
// seed/circular/getter paymentPayload was transmitted or threw its
// seed at stringify, a seed in the facilitator URL path was sent,
// junk fetch responses returned a seed-shaped status verbatim, and
// a payment amount getter could show check() one amount and sign
// another. Same standaloneOpts snapshot philosophy as the
// standalone/constructor/invoke-submit/deploy entries; everything
// validates before any signing, policy check or network call.
// Honest undefined optionals, exact requirements/body/auth header
// and verdict bytes unchanged.
const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const SEED = "S" + "B".repeat(55);
const kp = StellarSdk.Keypair.random();
const payTo = StellarSdk.Keypair.random().publicKey();
const payment = (over = {}) => ({ vaultId: VAULT, tokenId: TOKEN, payTo,
  amountStroops: 5_000_000n, agentKeypair: kp, currentLedger: 6_000_000,
  ...over });
const noSeed = (msg) => {
  assert.ok(!msg.includes(SEED), "seed echoed whole");
  assert.ok(!msg.includes(SEED.slice(0, 24)), "seed prefix echoed");
  assert.ok(!msg.includes("\x1b"), "ANSI echoed");
  assert.ok(!msg.includes("hunter2"), "credential echoed");
};
const refusal = (fn) => {
  try { fn(); } catch (e) { noSeed(e.message); return e.message; }
  assert.fail("expected a refusal");
};
const rejection = async (fn) => {
  try { await fn(); } catch (e) { noSeed(e.message); return e.message; }
  assert.fail("expected a refusal");
};
const okFetch = (calls) => async (url, init) => {
  calls?.push({ url, init });
  return { status: 200, text: async () => JSON.stringify(
    url.endsWith("/settle")
      ? { success: true, transaction: "abc123" }
      : { isValid: true }) };
};

test("facilitator honest paths unchanged: undefined optionals, exact requirements/body/verdicts", async () => {
  const built = buildFacilitatorPayment(payment({
    maxTimeoutSeconds: undefined, network: undefined,
    resource: undefined, credentialsVersion: undefined }));
  assert.deepEqual(built.paymentRequirements, {
    scheme: "exact", network: "stellar:testnet", amount: "5000000",
    asset: TOKEN, payTo, maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true } });
  assert.deepEqual(built.paymentPayload.resource, {
    url: "https://example.com/tollgate-facilitator-check",
    description: "Tollgate vault native x402 facilitator acceptance check",
    mimeType: "application/json" });
  // A partial resource (url only) still embeds exactly as given.
  assert.deepEqual(buildFacilitatorPayment(payment({
    resource: { url: "https://example.com/paid" } }))
    .paymentPayload.resource, { url: "https://example.com/paid" });
  const calls = [];
  const r = await facilitatorPost({
    facilitatorUrl: "https://facilitator.example/x402/",
    route: "/verify", paymentPayload: built.paymentPayload,
    paymentRequirements: built.paymentRequirements,
    apiKey: undefined, timeoutMs: undefined, fetchImpl: okFetch(calls) });
  assert.equal(r.status, 200);
  assert.equal(calls[0].url, "https://facilitator.example/x402/verify");
  assert.ok(!("Authorization" in calls[0].init.headers));
  assert.deepEqual(JSON.parse(calls[0].init.body).paymentRequirements,
    built.paymentRequirements);
  const supported = await facilitatorPost({
    facilitatorUrl: "https://facilitator.example", route: "/supported",
    fetchImpl: okFetch() });
  assert.equal(supported.status, 200);
  const seen = [];
  const paid = await payViaFacilitator({ payment: payment(),
    check: async (arg) => { seen.push(arg); return { ok: true }; },
    facilitatorUrl: "https://facilitator.example",
    apiKey: undefined, timeoutMs: undefined, fetchImpl: okFetch(),
    intentPolicy: undefined, intent: undefined });
  assert.equal(paid.ok, true);
  assert.deepEqual(seen, [{ to: payTo, amountStroops: 5_000_000n },
    { to: payTo, amountStroops: 5_000_000n }]);
  assert.equal(facilitatorVerifyAccepted(
    { status: 200, body: { isValid: true } }), true);
  assert.deepEqual(facilitatorSettleVerdict(
    { status: 200, body: { success: true, transaction: "abc123" } }),
    { outcome: "settled", transaction: "abc123" });
  assert.equal(validateFacilitatorUrl("https://facilitator.example/x/"),
    "https://facilitator.example/x");
});

test("facilitator unknown/typo/identity keys and extra arguments refuse named", async () => {
  for (const [label, fn, re] of [
    ["netwrok", () => buildFacilitatorPayment(payment(
      { netwrok: "stellar:pubnet" })), /netwrok/],
    ["ownerKeypair", () => buildFacilitatorPayment(payment(
      { ownerKeypair: SEED })), /ownerKeypair.*agentKeypair/],
    ["apiKey on build", () => buildFacilitatorPayment(payment(
      { apiKey: "k" })), /apiKey/],
    ["amount typo", () => buildFacilitatorPayment(payment(
      { amount: 5 })), /amount/],
    ["build extra", () => buildFacilitatorPayment(payment(), "x"),
      /extra arguments/],
    ["resource unknown", () => buildFacilitatorPayment(payment(
      { resource: { url: "https://e.example", zzz: 1 } })), /zzz/],
    ["validateUrl extra", () => validateFacilitatorUrl(
      "https://facilitator.example", "x"), /extra arguments/],
    ["verifyAccepted extra", () => facilitatorVerifyAccepted(
      { status: 200, body: { isValid: true } }, "x"), /extra arguments/],
    ["settleVerdict extra", () => facilitatorSettleVerdict(
      { status: 200, body: { success: false } }, "x"), /extra arguments/],
  ]) assert.match(refusal(fn), re, label);
  let calls = 0;
  const fetchImpl = async () => { calls++; return okFetch()("x"); };
  for (const [label, fn, re] of [
    ["api_key typo", () => facilitatorPost({
      facilitatorUrl: "https://facilitator.example", route: "/verify",
      paymentPayload: {}, paymentRequirements: {},
      api_key: "k", fetchImpl }), /api_key.*apiKey/],
    ["timeout typo", () => facilitatorPost({
      facilitatorUrl: "https://facilitator.example", route: "/verify",
      paymentPayload: {}, paymentRequirements: {},
      timeout: 5, fetchImpl }), /timeout/],
    ["post extra", () => facilitatorPost({
      facilitatorUrl: "https://facilitator.example", route: "/verify",
      paymentPayload: {}, paymentRequirements: {}, fetchImpl }, "x"),
      /extra arguments/],
    ["chek typo", () => payViaFacilitator({ payment: payment(),
      chek: async () => ({ ok: false }),
      facilitatorUrl: "https://facilitator.example", fetchImpl }),
      /chek.*check/],
    ["intentPolic typo", () => payViaFacilitator({ payment: payment(),
      facilitatorUrl: "https://facilitator.example", fetchImpl,
      intentPolic: { merchants: {} }, intent: { category: "x" } }),
      /intentPolic/],
    ["pay payment unknown", () => payViaFacilitator({
      payment: payment({ zzz: 1 }),
      facilitatorUrl: "https://facilitator.example", fetchImpl }), /zzz/],
    ["pay extra", () => payViaFacilitator({ payment: payment(),
      facilitatorUrl: "https://facilitator.example", fetchImpl }, "x"),
      /extra arguments/],
  ]) assert.match(await rejection(fn), re, label);
  assert.equal(calls, 0, "no network for a junk entry");
});

test("facilitator non-object shapes and throwing getters refuse named; payment snapshot binds check to signed amount", async () => {
  for (const [label, fn] of [
    ["build null", () => buildFacilitatorPayment(null)],
    ["build string", () => buildFacilitatorPayment("x")],
    ["build array", () => buildFacilitatorPayment([])],
    ["build getter", () => { const p = payment();
      Object.defineProperty(p, "payTo",
        { get() { throw new Error(SEED); } });
      return buildFacilitatorPayment(p); }],
    ["resource getter", () => buildFacilitatorPayment(payment(
      { resource: { get url() { throw new Error(SEED); } } }))],
  ]) assert.match(refusal(fn), /buildFacilitatorPayment/, label);
  // Unknown-key getters are never read.
  const withUnknownGetter = payment();
  Object.defineProperty(withUnknownGetter, "zzz",
    { enumerable: true, get() { throw new Error(SEED); } });
  assert.match(refusal(() =>
    buildFacilitatorPayment(withUnknownGetter)), /zzz/);
  for (const [label, fn] of [
    ["post null", () => facilitatorPost(null)],
    ["post string", () => facilitatorPost("x")],
    ["post getter", () => facilitatorPost({
      facilitatorUrl: "https://facilitator.example", route: "/verify",
      paymentPayload: {}, paymentRequirements: {},
      get apiKey() { throw new Error(SEED); } })],
    ["pay null", () => payViaFacilitator(null)],
    ["pay string", () => payViaFacilitator("x")],
    ["pay getter", () => payViaFacilitator({ payment: payment(),
      facilitatorUrl: "https://facilitator.example",
      get apiKey() { throw new Error(SEED); } })],
    ["pay payment getter", () => { const p = payment();
      Object.defineProperty(p, "payTo",
        { get() { throw new Error(SEED); } });
      return payViaFacilitator({ payment: p,
        facilitatorUrl: "https://facilitator.example" }); }],
  ]) assert.match(await rejection(fn),
    /facilitatorPost|payViaFacilitator/, label);
  // A mutating amount getter cannot show check() one amount and
  // sign another: the entry snapshots the payment once.
  let reads = 0;
  const p = payment();
  Object.defineProperty(p, "amountStroops",
    { get: () => (++reads === 1 ? 1n : 999_999_999n) });
  const seen = [];
  const calls = [];
  const r = await payViaFacilitator({ payment: p,
    check: async ({ amountStroops }) => {
      seen.push(amountStroops); return { ok: true }; },
    facilitatorUrl: "https://facilitator.example",
    fetchImpl: okFetch(calls) });
  assert.equal(r.ok, true);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.paymentRequirements.amount, String(seen[0]),
    "checked amount is the signed amount");
});

test("build field shapes refuse named before signing, seed never echoed or embedded", () => {
  for (const [label, over, re] of [
    ["vaultId seed", { vaultId: SEED }, /vaultId/],
    ["vaultId G", { vaultId: payTo }, /vaultId/],
    ["vaultId checksum", { vaultId: "C" + "B".repeat(55) }, /vaultId/],
    ["tokenId seed", { tokenId: SEED }, /tokenId/],
    ["payTo seed", { payTo: SEED }, /payTo/],
    ["payTo ANSI seed", { payTo: "\x1b[31m" + SEED }, /payTo/],
    ["payTo credentialed URL",
      { payTo: "https://u:hunter2@x.example" }, /payTo/],
    ["payTo object", { payTo: { toString: () => SEED } }, /payTo/],
    ["amount string", { amountStroops: SEED }, /amountStroops/],
    ["amount zero", { amountStroops: 0n }, /amountStroops/],
    ["amount i128+", { amountStroops: 2n ** 127n }, /amountStroops/],
    ["agentKeypair seed", { agentKeypair: SEED }, /agentKeypair/],
    ["agentKeypair missing", { agentKeypair: undefined }, /agentKeypair/],
    ["agentKeypair public-only",
      { agentKeypair: StellarSdk.Keypair.fromPublicKey(kp.publicKey()) },
      /agentKeypair/],
    ["agentKeypair pub seed", { agentKeypair: {
      publicKey: () => SEED, sign: () => Buffer.alloc(64) } },
      /agentKeypair/],
    ["agentKeypair sign throws", { agentKeypair: {
      publicKey: () => kp.publicKey(),
      sign: () => { throw new Error(SEED); } } }, /agentKeypair/],
    ["currentLedger huge", { currentLedger: 2 ** 40 }, /currentLedger/],
    ["maxTimeout overflow", { maxTimeoutSeconds: 2 ** 40 },
      /maxTimeoutSeconds|currentLedger/],
    ["credentialsVersion string", { credentialsVersion: "1" },
      /credentialsVersion/],
    ["network seed", { network: SEED }, /network/],
    ["resource seed string", { resource: SEED }, /resource/],
    ["resource null", { resource: null }, /resource/],
    ["resource seed description", { resource: {
      url: "https://e.example", description: SEED } }, /resource/],
    ["resource credentialed url", { resource: {
      url: "https://u:hunter2@e.example/paid" } }, /resource/],
    ["resource url seed", { resource: {
      url: "https://e.example/" + SEED } }, /resource/],
    ["resource url junk", { resource: { url: 42 } }, /resource/],
  ]) assert.match(refusal(() => buildFacilitatorPayment(payment(over))),
    re, label);
});

test("post apiKey/timeout/fetch/payload shapes refuse before any network call", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return okFetch()("x"); };
  const base = { facilitatorUrl: "https://facilitator.example",
    route: "/verify", paymentPayload: {}, paymentRequirements: {},
    fetchImpl };
  const circular = {}; circular.self = circular;
  for (const [label, over, re] of [
    ["apiKey number", { apiKey: 42 }, /apiKey/],
    ["apiKey object", { apiKey: { toString: () => SEED } }, /apiKey/],
    ["apiKey seed-shaped", { apiKey: SEED }, /apiKey/],
    ["apiKey empty", { apiKey: "" }, /apiKey/],
    ["apiKey CRLF", { apiKey: "k\r\nX-Evil: 1" }, /apiKey/],
    ["timeoutMs zero", { timeoutMs: 0 }, /timeoutMs/],
    ["timeoutMs NaN", { timeoutMs: NaN }, /timeoutMs/],
    ["timeoutMs string", { timeoutMs: "5" }, /timeoutMs/],
    ["timeoutMs negative", { timeoutMs: -1 }, /timeoutMs/],
    ["fetchImpl string", { fetchImpl: "x" }, /fetchImpl/],
    ["fetchImpl null", { fetchImpl: null }, /fetchImpl/],
    ["payload seed string", { paymentPayload: SEED }, /paymentPayload/],
    ["payload circular", { paymentPayload: circular }, /paymentPayload/],
    ["payload BigInt", { paymentPayload: { x: 1n } }, /paymentPayload/],
    ["payload getter", { paymentPayload: {
      get x() { throw new Error(SEED); } } }, /paymentPayload/],
    ["payload seed nested", { paymentPayload: { note: SEED } },
      /paymentPayload/],
    ["requirements array", { paymentRequirements: [] },
      /paymentRequirements/],
    ["supported with payload", { route: "/supported" }, /supported/],
    ["url seed path",
      { facilitatorUrl: "https://facilitator.example/" + SEED },
      /facilitatorUrl/],
    ["url control char",
      { facilitatorUrl: "https://facilitator.example/\tx" },
      /facilitatorUrl/],
  ]) assert.match(await rejection(() => facilitatorPost(
    { ...base, ...over })), re, label);
  assert.equal(calls, 0, "no network for junk post opts");
  // Junk fetch responses refuse named instead of returning a
  // seed-shaped status / crashing unnamed.
  for (const [label, impl] of [
    ["returns null", async () => null],
    ["no text", async () => ({ status: 200 })],
    ["status seed", async () => ({ status: SEED, text: async () => "{}" })],
    ["text non-string", async () => ({ status: 200, text: async () => 42 })],
    ["text throws seed", async () => ({ status: 200,
      text: async () => { throw new Error(SEED); } })],
  ]) assert.match(await rejection(() => facilitatorPost(
    { ...base, fetchImpl: impl })), /facilitatorPost/, label);
});

test("pay validates every entry shape before check or network; verdicts fail closed on junk", async () => {
  let checks = 0, calls = 0;
  const check = async () => { checks++; return { ok: true }; };
  const fetchImpl = async () => { calls++; return okFetch()("x"); };
  const base = { payment: payment(), check,
    facilitatorUrl: "https://facilitator.example", fetchImpl };
  for (const [label, over, re] of [
    ["fetchImpl junk", { fetchImpl: "x" }, /fetchImpl/],
    ["apiKey seed", { apiKey: SEED }, /apiKey/],
    ["timeoutMs NaN", { timeoutMs: NaN }, /timeoutMs/],
    ["payment payTo seed", { payment: payment({ payTo: SEED }) }, /payTo/],
    ["payment string", { payment: "x" }, /payment/],
    ["intent unknown key", {
      intentPolicy: { merchants: { [payTo]: { category: "api" } } },
      intent: { category: "api", zzz: 1 } }, /zzz|intent/],
    ["intent getter", {
      intentPolicy: { merchants: { [payTo]: { category: "api" } } },
      intent: { get category() { throw new Error(SEED); } } }, /intent/],
  ]) assert.match(await rejection(() => payViaFacilitator(
    { ...base, ...over })), re, label);
  assert.equal(checks, 0, "policy check never ran for junk entry");
  assert.equal(calls, 0, "facilitator never contacted for junk entry");
  // Verdict helpers on untrusted responses: throwing getters and
  // seed-shaped transaction evidence fail closed, never echo.
  assert.equal(facilitatorVerifyAccepted(
    { get status() { throw new Error(SEED); }, body: { isValid: true } }),
    false);
  assert.deepEqual(facilitatorSettleVerdict(
    { status: 200, get body() { throw new Error(SEED); } }),
    { outcome: "unknown" });
  assert.deepEqual(facilitatorSettleVerdict(
    { status: 200, body: { success: true, transaction: SEED } }),
    { outcome: "unknown" });
});
