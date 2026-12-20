// USDC (SEP-41) testnet setup: trustlines + issuer funding.
// Uses a test issuer so the whole flow is reproducible by judges with one
// script; the vault only sees a SEP-41 token contract, so pointing it at
// Circle's USDC SAC on mainnet is a config change, not a code change.
// Secrets arrive via env (stellar keys secret ...), never written to disk.
import * as StellarSdk from "@stellar/stellar-sdk";
import { guardNoArgs } from "../src/no-args.js";

guardNoArgs("usage: node demo/usdc-setup.js  (no arguments; env: TOLLGATE_USDC_ISSUER_SECRET/OWNER_SECRET/MERCHANT — running it submits trustline + mint transactions)");

const horizon = new StellarSdk.Horizon.Server("https://horizon-testnet.stellar.org");
const issuer = StellarSdk.Keypair.fromSecret(process.env.TOLLGATE_USDC_ISSUER_SECRET);
const owner = StellarSdk.Keypair.fromSecret(process.env.TOLLGATE_OWNER_SECRET);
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
    console.log(`trustline ${kp.publicKey().slice(0, 8)}… already set or failed: ${e?.response?.data?.extras?.result_codes ?? e.message}`);
  }
}

await trustline(owner);
// Merchant trustline needs the merchant key; passed in for the demo fleet.
if (process.env.TOLLGATE_MERCHANT_SECRET) {
  await trustline(StellarSdk.Keypair.fromSecret(process.env.TOLLGATE_MERCHANT_SECRET));
}
const mint = await submit(issuer, (tx) => tx.addOperation(StellarSdk.Operation.payment({
  destination: owner.publicKey(), asset: usdcAsset, amount: "100",
})));
console.log(`issuer funded owner 100 USDC tx ${mint.hash}`);
console.log(JSON.stringify({ issuer: issuer.publicKey(), merchant: merchantPub, mintTx: mint.hash }));
