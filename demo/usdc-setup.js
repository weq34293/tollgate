// USDC (SEP-41) testnet setup: trustlines + issuer funding.
// Uses a test issuer so the whole flow is reproducible by judges with one
// script; the vault only sees a SEP-41 token contract, so pointing it at
// Circle's USDC SAC on mainnet is a config change, not a code change.
// Secrets arrive via env (stellar keys secret ...), never written to disk.
import * as StellarSdk from "@stellar/stellar-sdk";
import { guardNoArgs } from "../src/no-args.js";
import { sanitizeErrorText, guardJsonTree } from "../src/lint.js";
import { assertEnvPresent, needSecret, optionalSecret } from "../src/demo-env.js";
import { horizonFromEnv } from "../src/vault.js";

guardNoArgs("usage: node demo/usdc-setup.js  (no arguments; env: TOLLGATE_USDC_ISSUER_SECRET/OWNER_SECRET/MERCHANT, optional TOLLGATE_HORIZON_URL own Horizon provider — running it submits trustline + mint transactions)");

assertEnvPresent(
  ["TOLLGATE_USDC_ISSUER_SECRET", "TOLLGATE_OWNER_SECRET", "TOLLGATE_MERCHANT"],
  process.env, "see scripts/deploy-fleet.sh");
// Validate the optional merchant secret up front too: malformed must
// fail named before the owner trustline tx, not after it.
const merchantKeypair = optionalSecret("TOLLGATE_MERCHANT_SECRET");
// Own Horizon provider (TOLLGATE_HORIZON_URL), validated eagerly:
// junk refuses named instead of silently reading/submitting
// through the public endpoint.
const { horizonBase } = horizonFromEnv(process.env);
const horizon = new StellarSdk.Horizon.Server(horizonBase,
  horizonBase.startsWith("http:") ? { allowHttp: true } : undefined);
const issuer = needSecret("TOLLGATE_USDC_ISSUER_SECRET");
const owner = needSecret("TOLLGATE_OWNER_SECRET");
const merchantPub = process.env.TOLLGATE_MERCHANT;
export const usdcAsset = new StellarSdk.Asset("USDC", issuer.publicKey());

async function submit(kp, build) {
  const account = await horizon.loadAccount(kp.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  });
  build(tx);
  const built = tx.setTimeout(60).build();
  built.sign(kp);
  return horizon.submitTransaction(built);
}

async function trustline(kp) {
  try {
    const r = await submit(kp, (tx) => tx.addOperation(
      StellarSdk.Operation.changeTrust({ asset: usdcAsset })));
    console.log(`trustline ${kp.publicKey().slice(0, 8)}… tx ${r.hash}`);
  } catch (e) {
    const codes = e?.response?.data?.extras?.result_codes;
    console.log(`trustline ${kp.publicKey().slice(0, 8)}… already set or failed: ${codes ? sanitizeErrorText(JSON.stringify(guardJsonTree(codes))) : sanitizeErrorText(e)}`);
  }
}

await trustline(owner);
// Merchant trustline needs the merchant key; passed in for the demo fleet.
if (merchantKeypair) {
  await trustline(merchantKeypair);
}
const mint = await submit(issuer, (tx) => tx.addOperation(StellarSdk.Operation.payment({
  destination: owner.publicKey(), asset: usdcAsset, amount: "100",
})));
console.log(`issuer funded owner 100 USDC tx ${mint.hash}`);
console.log(JSON.stringify(guardJsonTree({ issuer: issuer.publicKey(), merchant: merchantPub, mintTx: mint.hash })));
