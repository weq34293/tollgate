import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";

// x402-auth opts trust (2026-12-25 probe): buildNativeX402AuthEntry
// destructured bare — unknown keys (a netwrokPassphrase typo believed
// to pick pubnet while the testnet default signed, ownerKeypair/
// signerKeypair/payer/payTo/secret believed to change who pays or
// signs) and extra arguments were silently ignored, null/undefined
// threw an unnamed destructure TypeError, a throwing getter threw
// the seed itself, a huge/checksum-typo vaultId/tokenId and any junk
// `to` (seed/ANSI/credentialed URL/huge) rode the SDK address error
// whole, a seed-string/missing agentKeypair failed unnamed, a fake
// sign() returning 64 zero bytes signed anyway, a sign() throwing
// the seed threw it whole, a non-bigint/over-i64 nonce and an
// over-u32 signatureExpirationLedger failed in raw XDR wording, a
// null nonce silently randomized, a seed/empty/ANSI
// networkPassphrase silently hashed into a wrong-network entry
// (non-strings crashed unnamed in Buffer.from), and an over-i128
// amountStroops failed in raw SDK wording. Same standaloneOpts
// snapshot + kindArg/keypairArg/seedShaped recipes as every other
// entry; everything validates before construction or signing.
// Honest fixed-nonce bytes (v1/v2), undefined optionals, the testnet
// default, G/M/C payees, i64-edge nonces, i128-max amount and
// u32-max expiration are unchanged.
const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const SEED = "S" + "B".repeat(55);
const kp = StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const to = StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9))
  .publicKey();
const base = (over = {}) => ({ vaultId: VAULT, tokenId: TOKEN, to,
  amountStroops: 2_500_000n, agentKeypair: kp,
  signatureExpirationLedger: 123_456, nonce: 42n, ...over });
const noSeed = (msg) => {
  assert.ok(!msg.includes(SEED), "seed echoed whole");
  assert.ok(!msg.includes(SEED.slice(0, 24)), "seed prefix echoed");
  assert.ok(!msg.includes("\x1b"), "ANSI echoed");
  assert.ok(!msg.includes("hunter2"), "credential echoed");
  assert.ok(msg.length < 400, `refusal unbounded: ${msg.length} chars`);
};
const refusal = (fn, pattern) => {
  try { fn(); } catch (e) {
    noSeed(e.message);
    if (pattern) assert.match(e.message, pattern);
    return e.message;
  }
  assert.fail("expected a refusal");
};

test("x402-auth honest bytes unchanged: v1/v2 fixed nonce, undefined optionals, edges", () => {
  const v1 = buildNativeX402AuthEntry(base());
  assert.equal(v1.entryXdrBase64,
    "AAAAAQAAAAEp6GJKkg14WCl2XbTFgM377zapTxOuYP6B+LHr+7kJDwAAAAAAAAAqAAHiQAAAAA0AAABA5IAAalFZbdHP3eH3aShubsfQz5EzrLqongt0ewoqbfLsrIcB4lTTpPPiUalKchkFZIOC2Rg/7NF96MRQqOYDAwAAAAAAAAABevD200OacAwp0V2CZ2IRH8yv5WLZAuqTFPF8rOvBAr8AAAAIdHJhbnNmZXIAAAADAAAAEgAAAAEp6GJKkg14WCl2XbTFgM377zapTxOuYP6B+LHr+7kJDwAAABIAAAAAAAAAAP0XJDhaoMdbZPt4zWAvodmR/ev3axPFjtcC6sg16fYYAAAACgAAAAAAAAAAAAAAAAAmJaAAAAAA");
  assert.equal(v1.payloadHashHex,
    "85,173,104,133,215,169,115,3,184,142,205,26,115,17,27,103,138,39,220,34,106,189,215,72,63,215,187,241,181,226,186,180");
  const v2 = buildNativeX402AuthEntry(base({ credentialsVersion: 2 }));
  assert.equal(v2.entryXdrBase64,
    "AAAAAgAAAAEp6GJKkg14WCl2XbTFgM377zapTxOuYP6B+LHr+7kJDwAAAAAAAAAqAAHiQAAAAA0AAABAx3nmCmhNcSAbXt+kcWRzr2s1a2rZw986B3/qBlF/tov3/FtVIUbgjJXR9hqqfNsrN2ZnzSXktkCVIy650jk2BgAAAAAAAAABevD200OacAwp0V2CZ2IRH8yv5WLZAuqTFPF8rOvBAr8AAAAIdHJhbnNmZXIAAAADAAAAEgAAAAEp6GJKkg14WCl2XbTFgM377zapTxOuYP6B+LHr+7kJDwAAABIAAAAAAAAAAP0XJDhaoMdbZPt4zWAvodmR/ev3axPFjtcC6sg16fYYAAAACgAAAAAAAAAAAAAAAAAmJaAAAAAA");
  // Undefined optionals and the explicit testnet passphrase are the
  // same bytes as the defaults.
  assert.equal(buildNativeX402AuthEntry(base({
    networkPassphrase: undefined, credentialsVersion: undefined,
  })).entryXdrBase64, v1.entryXdrBase64);
  assert.equal(buildNativeX402AuthEntry(base({
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })).entryXdrBase64, v1.entryXdrBase64);
  assert.ok(buildNativeX402AuthEntry(base({ nonce: undefined }))
    .entryXdrBase64);
  // G/M/C payees, i64-edge and negative nonces, i128-max amount,
  // u32-max expiration and a custom passphrase still build.
  const muxed = new StellarSdk.MuxedAccount(
    new StellarSdk.Account(to, "0"), "123").accountId();
  for (const over of [{ to: muxed }, { to: TOKEN }, { nonce: -1n },
    { nonce: (1n << 63n) - 1n }, { nonce: -(1n << 63n) },
    { amountStroops: (1n << 127n) - 1n },
    { signatureExpirationLedger: 4294967295 },
    { networkPassphrase: "Custom Network ; 2026" }])
    assert.ok(buildNativeX402AuthEntry(base(over)).entryXdrBase64);
});

test("x402-auth opts shape: unknown/identity/extra/non-object/getter refuse named", () => {
  refusal(() => buildNativeX402AuthEntry(base({
    netwrokPassphrase: StellarSdk.Networks.PUBLIC })),
    /unknown buildNativeX402AuthEntry argument netwrokPassphrase/);
  refusal(() => buildNativeX402AuthEntry(base({ ownerKeypair: kp })),
    /ownerKeypair is not accepted: the signer is agentKeypair/);
  refusal(() => buildNativeX402AuthEntry(base({ signerKeypair: kp })),
    /signerKeypair is not accepted: the signer is agentKeypair/);
  for (const k of ["payer", "from", "payTo", "secret", "seed",
    "network", "amount", "vault", "token", "merchant"])
    refusal(() => buildNativeX402AuthEntry(base({ [k]: to })),
      new RegExp(`${k} is not accepted`));
  refusal(() => buildNativeX402AuthEntry(base(), "extra"),
    /extra arguments are not accepted/);
  for (const junk of [null, undefined, [], "hello", 42])
    refusal(() => buildNativeX402AuthEntry(junk),
      /buildNativeX402AuthEntry arguments must be an object/);
  const throwing = base();
  Object.defineProperty(throwing, "amountStroops", {
    enumerable: true, get() { throw new Error(SEED); } });
  refusal(() => buildNativeX402AuthEntry(throwing),
    /argument amountStroops must be readable; value not echoed/);
});

test("x402-auth addresses: seed/ANSI/URL/huge/junk refuse named, never echoed", () => {
  for (const field of ["vaultId", "tokenId", "to"]) {
    refusal(() => buildNativeX402AuthEntry(base({ [field]: SEED })),
      new RegExp(`argument ${field} must be .*not a secret seed`));
    for (const junk of ["\x1b[31m" + SEED,
      "https://user:hunter2@example.com/x", "C" + "A".repeat(5000),
      123, { toString: () => SEED }, VAULT.slice(0, -1) + "A", ""])
      refusal(() => buildNativeX402AuthEntry(base({ [field]: junk })),
        new RegExp(`argument ${field}`));
  }
  // A G account in a contract slot refuses by kind, named.
  refusal(() => buildNativeX402AuthEntry(base({ vaultId: to })),
    /argument vaultId .* is not a valid contract address/);
  refusal(() => buildNativeX402AuthEntry(base({ tokenId: to })),
    /argument tokenId .* is not a valid contract address/);
});

test("x402-auth agentKeypair junk refuses named; fake sign never signs", () => {
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: SEED })),
    /argument agentKeypair must be a Stellar keypair/);
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: undefined })),
    /argument agentKeypair must be a Stellar keypair/);
  refusal(() => buildNativeX402AuthEntry(base({
    agentKeypair: StellarSdk.Keypair.fromPublicKey(kp.publicKey()) })),
    /argument agentKeypair must be a signing keypair/);
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: {
    publicKey: () => SEED, sign: (h) => kp.sign(h) } })),
    /argument agentKeypair must be a Stellar keypair/);
  // A fake sign() whose bytes do not verify against the declared
  // agent key must not produce an entry.
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: {
    publicKey: () => kp.publicKey(), sign: () => Buffer.alloc(64) } })),
    /argument agentKeypair signature does not verify/);
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: {
    publicKey: () => kp.publicKey(), sign: () => SEED } })),
    /argument agentKeypair must return a 64-byte signature/);
  refusal(() => buildNativeX402AuthEntry(base({ agentKeypair: {
    publicKey: () => kp.publicKey(),
    sign: () => { throw new Error(SEED); } } })),
    /argument agentKeypair sign\(\) failed; value not echoed/);
});

test("x402-auth nonce: non-bigint/null/over-i64 refuse named", () => {
  for (const junk of [42, "42", null, 1n << 63n, -(1n << 63n) - 1n, {}])
    refusal(() => buildNativeX402AuthEntry(base({ nonce: junk })),
      /nonce must be a BigInt in i64 range/);
});

test("x402-auth networkPassphrase: junk/seed/empty/control refuse named", () => {
  for (const junk of [123, null, SEED, "", "\x1b[31mnet",
    { toString: () => "x" }, "A".repeat(5000)])
    refusal(() => buildNativeX402AuthEntry(base({
      networkPassphrase: junk })),
      /argument networkPassphrase must be a non-empty string/);
});

test("x402-auth numeric bounds refuse named; existing messages kept", () => {
  refusal(() => buildNativeX402AuthEntry(base({
    signatureExpirationLedger: 4294967296 })),
    /signatureExpirationLedger must be a u32 ledger sequence/);
  refusal(() => buildNativeX402AuthEntry(base({
    amountStroops: 1n << 127n })), /amountStroops exceeds i128 range/);
  refusal(() => buildNativeX402AuthEntry(base({ amountStroops: 0n })),
    /^amountStroops must be a positive BigInt$/);
  refusal(() => buildNativeX402AuthEntry(base({ amountStroops: 5 })),
    /^amountStroops must be a positive BigInt$/);
  refusal(() => buildNativeX402AuthEntry(base({
    signatureExpirationLedger: 0 })),
    /^signatureExpirationLedger must be a positive integer$/);
  for (const junk of [3, "1", null, 1n, { valueOf: () => 1 }])
    refusal(() => buildNativeX402AuthEntry(base({
      credentialsVersion: junk })),
      /^credentialsVersion must be 1 or 2$/);
});
