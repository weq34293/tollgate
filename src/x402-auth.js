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
import { checkStrKey, echoArg, shadowPollution } from "./lint.js";
import { standaloneOpts, kindArg, keypairArg, seedShaped }
  from "./opts.js";

const { xdr } = StellarSdk;

/** x402-auth opts discipline (2026-12-25 probe): this entry
 *  destructured bare — unknown keys (a netwrokPassphrase typo
 *  believed to pick pubnet while the testnet default signed,
 *  ownerKeypair/signerKeypair/payer/payTo/secret believed to
 *  change who pays or signs) and extra arguments were silently
 *  ignored, null/undefined threw an unnamed destructure
 *  TypeError, a throwing getter threw the seed itself, a
 *  huge/checksum-typo vaultId/tokenId and any junk `to`
 *  (seed/ANSI/credentialed URL/huge) rode the SDK address error
 *  whole, a seed-string/missing agentKeypair failed unnamed, a
 *  fake sign() returning 64 zero bytes signed anyway, a sign()
 *  throwing the seed threw it whole, a non-bigint/over-i64 nonce
 *  and an over-u32 signatureExpirationLedger failed in raw XDR
 *  wording, a null nonce silently randomized, a seed/empty/ANSI
 *  networkPassphrase silently hashed into a wrong-network entry
 *  (non-strings crashed unnamed in Buffer.from), and an
 *  over-i128 amountStroops failed in raw SDK wording. Same
 *  standaloneOpts snapshot + kindArg/keypairArg/seedShaped
 *  recipes as every other entry; everything validates before
 *  construction or signing, and the produced signature must
 *  verify against the declared agent key. Honest fixed-nonce
 *  bytes (v1/v2), undefined optionals, the testnet default,
 *  G/M/C payees, i64-edge nonces, i128-max amount and u32-max
 *  expiration are unchanged. */
const NAME = "buildNativeX402AuthEntry";
const FIELDS = ["vaultId", "tokenId", "to", "amountStroops",
  "agentKeypair", "signatureExpirationLedger", "nonce",
  "networkPassphrase", "credentialsVersion"];
const U32_MAX = 4294967295;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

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
export function buildNativeX402AuthEntry(opts, ...rest) {
  const snap = standaloneOpts(NAME, opts, FIELDS, rest, {
    ownerKeypair: "the signer is agentKeypair (the vault agent)",
    signerKeypair: "the signer is agentKeypair (the vault agent)",
    secret: "pass agentKeypair, never a raw seed",
    seed: "pass agentKeypair, never a raw seed",
    payer: "the payer is vaultId (the vault contract)",
    from: "the payer is vaultId (the vault contract)",
    payTo: "the field is to",
    merchant: "the field is to",
    vault: "the field is vaultId",
    token: "the field is tokenId",
    amount: "the field is amountStroops (exact BigInt base units)",
    network: "the field is networkPassphrase",
  });
  const vaultId = kindArg(NAME, "vaultId", snap.vaultId,
    "contract", "contract address (C...)");
  const tokenId = kindArg(NAME, "tokenId", snap.tokenId,
    "contract", "contract address (C...)");
  const to = snap.to;
  if (typeof to !== "string" || to === "")
    throw new Error(`${NAME} argument to must be an address ` +
      `string (G.../M.../C...)`);
  const toChecked = checkStrKey(to);
  if (toChecked.kind === "secret")
    throw new Error(`${NAME} argument to must be an address ` +
      `(G.../M.../C...), not a secret seed (S...): value not echoed`);
  if (toChecked.error)
    throw new Error(`${NAME} argument to ${echoArg(to)} ` +
      `is not a valid Stellar address (G.../M.../C...)`);
  const amountStroops = snap.amountStroops;
  if (typeof amountStroops !== "bigint" || amountStroops <= 0n) {
    throw new Error("amountStroops must be a positive BigInt");
  }
  if (amountStroops > (1n << 127n) - 1n)
    throw new Error("amountStroops exceeds i128 range");
  const agentKeypair = keypairArg(NAME, snap.agentKeypair,
    "agentKeypair");
  let canSign;
  try {
    canSign = typeof agentKeypair.canSign === "function"
      ? agentKeypair.canSign() : true;
  } catch { canSign = false; }
  if (!canSign)
    throw new Error(`${NAME} argument agentKeypair must be a ` +
      `signing keypair (secret key available); a public-only ` +
      `keypair cannot sign — value not echoed`);
  const signatureExpirationLedger = snap.signatureExpirationLedger;
  if (!Number.isInteger(signatureExpirationLedger) || signatureExpirationLedger <= 0) {
    throw new Error("signatureExpirationLedger must be a positive integer");
  }
  if (signatureExpirationLedger > U32_MAX)
    throw new Error("signatureExpirationLedger must be a u32 ledger sequence");
  const credentialsVersion = snap.credentialsVersion === undefined
    ? 1 : snap.credentialsVersion;
  if (credentialsVersion !== 1 && credentialsVersion !== 2) {
    throw new Error("credentialsVersion must be 1 or 2");
  }
  if (snap.nonce !== undefined
      && (typeof snap.nonce !== "bigint"
        || snap.nonce < I64_MIN || snap.nonce > I64_MAX))
    throw new Error("nonce must be a BigInt in i64 range " +
      "(-9223372036854775808..9223372036854775807)");
  const authNonce = snap.nonce === undefined
    ? randomNonce() : snap.nonce;
  const networkPassphrase = snap.networkPassphrase === undefined
    ? StellarSdk.Networks.TESTNET : snap.networkPassphrase;
  if (typeof networkPassphrase !== "string"
      || networkPassphrase === "" || networkPassphrase.length > 256
      || CONTROL.test(networkPassphrase)
      || seedShaped(networkPassphrase))
    throw new Error(`${NAME} argument networkPassphrase must be a ` +
      `non-empty string without control characters (and never a ` +
      `Stellar secret seed); value not echoed`);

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
  let signature;
  try {
    signature = agentKeypair.sign(payloadHash);
  } catch {
    throw new Error(`${NAME} argument agentKeypair sign() failed; ` +
      `value not echoed`);
  }
  if (!(signature instanceof Uint8Array) || signature.length !== 64)
    throw new Error(`${NAME} argument agentKeypair must return a ` +
      `64-byte signature (BytesN<64>); value not echoed`);
  // A fake/wrong-key sign() must not mint an entry the vault will
  // only reject at settlement: the signature has to verify
  // against the declared agent key before anything is returned.
  let verified = false;
  try {
    verified = StellarSdk.Keypair
      .fromPublicKey(agentKeypair.publicKey())
      .verify(payloadHash, signature);
  } catch { verified = false; }
  if (!verified)
    throw new Error(`${NAME} argument agentKeypair signature does ` +
      `not verify against its publicKey(); value not echoed`);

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
  // Direct-return guard (2026-12-27 probe): shadow the wrapper
  // we built; entry is an SDK XDR identity value (its own
  // toJSON tree is not ours to shadow — entryXdrBase64 is the
  // wire form).
  return shadowPollution({
    // Round-tripped so callers get the same accessor shape a
    // facilitator decoding the base64 entry would see.
    entry: xdr.SorobanAuthorizationEntry.fromXDR(entryXdrBase64, "base64"),
    entryXdrBase64,
    payloadHashHex: Buffer.from(payloadHash).toString("hex"),
  });
}

function randomNonce() {
  // Positive i64: auth nonces are replay keys, uniqueness is what
  // matters; keep clear of the sign bit for XDR/tooling friendliness.
  return BigInt(`0x${randomBytes(8).toString("hex")}`) & ((1n << 62n) - 1n);
}
