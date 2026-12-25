import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";

const { xdr } = StellarSdk;
const VAULT = "CAU6QYSKSIGXQWBJOZO3JRMAZX566NVJJ4J24YH6QH4LD273XEEQ67AM";
const TOKEN = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";

function build(overrides = {}) {
  const agentKeypair = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random().publicKey();
  const built = buildNativeX402AuthEntry({
    vaultId: VAULT,
    tokenId: TOKEN,
    to: merchant,
    amountStroops: 2_500_000n,
    agentKeypair,
    signatureExpirationLedger: 123_456,
    nonce: 42n,
    ...overrides,
  });
  return { ...built, agentKeypair, merchant };
}

/** Independently recompute the host payload hash from a decoded entry. */
function payloadHashOf(entry, credentialsVersion) {
  const creds =
    credentialsVersion === 2
      ? entry.credentials.addressV2
      : entry.credentials.address;
  const networkId = StellarSdk.hash(Buffer.from(StellarSdk.Networks.TESTNET));
  const preimage =
    credentialsVersion === 2
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
            networkId,
            nonce: creds.nonce,
            signatureExpirationLedger: creds.signatureExpirationLedger,
            address: creds.address,
            invocation: entry.rootInvocation,
          }),
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId,
            nonce: creds.nonce,
            signatureExpirationLedger: creds.signatureExpirationLedger,
            invocation: entry.rootInvocation,
          }),
        );
  return StellarSdk.hash(preimage.toXDR());
}

for (const credentialsVersion of [1, 2]) {
  test(`native x402 entry v${credentialsVersion}: exact transfer, vault payer, agent signature verifies`, () => {
    const { entryXdrBase64, payloadHashHex, agentKeypair, merchant } =
      build({ credentialsVersion });
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryXdrBase64, "base64");
    const creds =
      credentialsVersion === 2
        ? entry.credentials.addressV2
        : entry.credentials.address;

    // Payer is the vault contract, not the agent account.
    assert.equal(StellarSdk.Address.fromScAddress(creds.address).toString(), VAULT);
    assert.equal(creds.nonce, 42n);
    assert.equal(creds.signatureExpirationLedger, 123_456);

    // Root invocation is exactly transfer(vault, merchant, amount)
    // on the policy token — the shape __check_auth accepts (#19 else).
    const fn = entry.rootInvocation.function.contractFn;
    assert.equal(StellarSdk.Address.fromScAddress(fn.contractAddress).toString(), TOKEN);
    assert.equal(fn.functionName.toString(), "transfer");
    assert.deepEqual(entry.rootInvocation.subInvocations, []);
    const [from, to, amount] = fn.args;
    assert.equal(StellarSdk.scValToNative(from), VAULT);
    assert.equal(StellarSdk.scValToNative(to), merchant);
    assert.equal(StellarSdk.scValToNative(amount), 2_500_000n);

    // Signature is the raw 64-byte ed25519 signature by the agent key
    // over the host payload hash (the vault's BytesN<64> type).
    const signature = StellarSdk.scValToNative(creds.signature);
    assert.equal(signature.length, 64);
    const payloadHash = payloadHashOf(entry, credentialsVersion);
    assert.equal(Buffer.from(payloadHash).toString("hex"), payloadHashHex);
    assert.match(payloadHashHex, /^[0-9a-f]{64}$/);
    assert.ok(agentKeypair.verify(payloadHash, signature));
    // A different key (e.g. the owner) does not verify.
    assert.ok(!StellarSdk.Keypair.random().verify(payloadHash, signature));
  });
}

test("native x402 entry: changing payee or amount invalidates the signature", () => {
  const { entry, agentKeypair } = build();
  const signature = StellarSdk.scValToNative(entry.credentials.address.signature);
  // Rebuild the same entry paying someone else; the old signature
  // must not verify against the new payload (exact-scheme binding).
  const other = build({ agentKeypair });
  const otherHash = payloadHashOf(other.entry, 1);
  assert.ok(!agentKeypair.verify(otherHash, signature));
});

test("native x402 entry: input validation is loud", () => {
  const agentKeypair = StellarSdk.Keypair.random();
  const base = {
    vaultId: VAULT,
    tokenId: TOKEN,
    to: StellarSdk.Keypair.random().publicKey(),
    amountStroops: 1n,
    agentKeypair,
    signatureExpirationLedger: 100,
  };
  assert.throws(() => buildNativeX402AuthEntry({ ...base, vaultId: agentKeypair.publicKey() }));
  assert.throws(() => buildNativeX402AuthEntry({ ...base, amountStroops: 0n }));
  assert.throws(() => buildNativeX402AuthEntry({ ...base, amountStroops: 5 }));
  assert.throws(() => buildNativeX402AuthEntry({ ...base, signatureExpirationLedger: 0 }));
  assert.throws(() => buildNativeX402AuthEntry({ ...base, credentialsVersion: 3 }));
});

test("native x402 entry: default nonce is a fresh positive i64", () => {
  const a = build({ nonce: undefined });
  const b = build({ nonce: undefined });
  const na = a.entry.credentials.address.nonce;
  const nb = b.entry.credentials.address.nonce;
  assert.ok(na > 0n && nb > 0n && na !== nb);
});
