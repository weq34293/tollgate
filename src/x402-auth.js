// Native x402 payer support: build the Soroban authorization entry an
// x402 exact payment settles with when the payer is a Tollgate vault.
//
// The entry authorizes exactly one call —
//   transfer(from = vault, to = payTo, amount)
// on the policy token — and carries the agent's ed25519 signature
// (BytesN<64>) over the host signature payload as the credentials
// signature. At settlement the token contract's require_auth(vault)
// lands in the vault's __check_auth, which verifies that signature
// against the agent account's master key and enforces the full spend
// policy (caps, allowlist, window, velocity, approval threshold)
// before any token moves. See docs/NATIVE-X402.md.
//
// This module only constructs the entry; it does not talk to a
// facilitator. Entries built here settled / were denied on testnet
// through __check_auth (demo/native-x402-deployment.json), but
// facilitator /verify + /settle acceptance of a contract-account
// payer is not yet proven live — do not claim it.
import * as StellarSdk from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";

const { xdr } = StellarSdk;

/**
 * Build a signed native-x402 authorization entry for a vault payment.
 *
 * @param {object} opts
 * @param {string} opts.vaultId   C... policy-vault contract id (payer)
 * @param {string} opts.tokenId   C... policy token contract id
 * @param {string} opts.to        merchant address (payTo)
 * @param {bigint} opts.amountStroops  exact amount in token base units
 * @param {StellarSdk.Keypair} opts.agentKeypair  agent G keypair; its
 *        master key must be the vault's configured agent
 * @param {number} opts.signatureExpirationLedger  last ledger the
 *        entry may settle at (x402 maxTimeoutSeconds, in ledgers)
 * @param {bigint} [opts.nonce]   auth nonce; random i64 by default
 * @param {string} [opts.networkPassphrase]  defaults to testnet
 * @param {1|2} [opts.credentialsVersion]  1 = legacy Address
 *        credentials (what stock x402 clients produce today);
 *        2 = AddressV2, whose payload also binds the payer address.
 *        The vault accepts both; the host computes the payload.
 * @returns {{entry: object, entryXdrBase64: string, payloadHashHex: string}}
 */
export function buildNativeX402AuthEntry({
  vaultId,
  tokenId,
  to,
  amountStroops,
  agentKeypair,
  signatureExpirationLedger,
  nonce,
  networkPassphrase = StellarSdk.Networks.TESTNET,
  credentialsVersion = 1,
}) {
  if (!vaultId?.startsWith("C")) throw new Error("vaultId must be a C... contract id");
  if (!tokenId?.startsWith("C")) throw new Error("tokenId must be a C... contract id");
  if (typeof amountStroops !== "bigint" || amountStroops <= 0n) {
    throw new Error("amountStroops must be a positive BigInt");
  }
  if (!Number.isInteger(signatureExpirationLedger) || signatureExpirationLedger <= 0) {
    throw new Error("signatureExpirationLedger must be a positive integer");
  }
  if (credentialsVersion !== 1 && credentialsVersion !== 2) {
    throw new Error("credentialsVersion must be 1 or 2");
  }
  const authNonce = nonce ?? randomNonce();

  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: StellarSdk.Address.fromString(tokenId).toScAddress(),
        functionName: "transfer",
        args: [
          StellarSdk.nativeToScVal(vaultId, { type: "address" }),
          StellarSdk.nativeToScVal(to, { type: "address" }),
          StellarSdk.nativeToScVal(amountStroops, { type: "i128" }),
        ],
      }),
    ),
    subInvocations: [],
  });

  const networkId = StellarSdk.hash(Buffer.from(networkPassphrase));
  const preimage =
    credentialsVersion === 2
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
            networkId,
            nonce: authNonce,
            signatureExpirationLedger,
            address: StellarSdk.Address.fromString(vaultId).toScAddress(),
            invocation,
          }),
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId,
            nonce: authNonce,
            signatureExpirationLedger,
            invocation,
          }),
        );
  const payloadHash = StellarSdk.hash(preimage.toXDR());
  // The vault's Signature type is BytesN<64>: the raw ed25519
  // signature over the payload hash, not the G-account
  // {public_key, signature} map.
  const signature = agentKeypair.sign(payloadHash);

  const addressCredentials = new xdr.SorobanAddressCredentials({
    address: StellarSdk.Address.fromString(vaultId).toScAddress(),
    nonce: authNonce,
    signatureExpirationLedger,
    signature: xdr.ScVal.scvBytes(signature),
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials:
      credentialsVersion === 2
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(addressCredentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(addressCredentials),
    rootInvocation: invocation,
  });
  const entryXdrBase64 = entry.toXDR("base64");
  return {
    // Round-tripped so callers get the same accessor shape a
    // facilitator decoding the base64 entry would see.
    entry: xdr.SorobanAuthorizationEntry.fromXDR(entryXdrBase64, "base64"),
    entryXdrBase64,
    payloadHashHex: payloadHash.toString("hex"),
  };
}

function randomNonce() {
  // Positive i64: auth nonces are replay keys, uniqueness is what
  // matters; keep clear of the sign bit for XDR/tooling friendliness.
  return BigInt(`0x${randomBytes(8).toString("hex")}`) & ((1n << 62n) - 1n);
}
