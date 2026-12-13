// Judge verification, zero setup: no keys, no Rust, no Stellar CLI.
// Reads the live fleet vaults on Stellar testnet and dry-runs spends
// against the deployed contracts via check_spend simulation. The
// contract itself answers: compliant spend passes, over-cap and
// stranger spends are denied with typed codes. Nothing is signed,
// no money moves.
//
//   npm install && npm run verify-live
import { readFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, explorerContract } from "../src/vault.js";

const fleet = JSON.parse(readFileSync(new URL("./vaults.json", import.meta.url)));
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
// Also verify the latest deploy-testnet.sh vault (demo/vault-deployment.json)
// when it is not already a fleet member, so a fresh deploy of the current
// contract code is what judges check — not only the older fleet vaults.
try {
  const dep = JSON.parse(readFileSync(new URL("./vault-deployment.json", import.meta.url)));
  if (dep.contractId && !fleet.some((f) => f.contractId === dep.contractId)) {
    fleet.push({ name: "latest-deployment", contractId: dep.contractId,
      agent: dep.agent, asset: "XLM", merchant: dep.merchant, checkRevoked: true });
  }
} catch { /* no deployment record: fleet only */ }
const stranger = StellarSdk.Keypair.random().publicKey();

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}

for (const v of fleet.filter((f) => f.asset === "XLM")) {
  const client = new VaultClient({
    contractId: v.contractId,
    agentKeypair: StellarSdk.Keypair.fromPublicKey(v.agent),
  });
  console.log(`\n${v.name}  ${explorerContract(v.contractId)}`);
  const merchant = v.merchant ?? MERCHANT;

  const okSpend = await client.checkSpend({ to: merchant, amountXlm: "0.1" });
  // A deployment record left by a full deploy-testnet.sh run ends revoked
  // by design; that is a completed demo, not a verification failure.
  if (v.checkRevoked && !okSpend.ok && okSpend.denied?.code === "REVOKED") {
    console.log("SKIP  latest deployment was revoked by the deploy demo (expected)");
    continue;
  }
  expect("compliant 0.1 XLM to allowlisted merchant passes", okSpend.ok === true,
    okSpend.ok ? "" : okSpend.denied?.code);

  const overCap = await client.checkSpend({ to: merchant, amountXlm: "100" });
  expect("100 XLM denied by contract", overCap.ok === false,
    overCap.denied ? `#${overCap.denied.errorCode} ${overCap.denied.code}` : "not denied");

  if (v.name === "latest-deployment") {
    const selfPay = await client.checkSpend({ to: v.agent, amountXlm: "0.1" });
    expect("agent paying itself denied (self-dealing guard)",
      selfPay.ok === false && selfPay.denied?.code === "SELF_DEALING",
      selfPay.denied ? `#${selfPay.denied.errorCode} ${selfPay.denied.code}` : "not denied");
  }

  const strangerSpend = await client.checkSpend({ to: stranger, amountXlm: "0.1" });
  expect("stranger denied by contract (default-deny allowlist)",
    strangerSpend.ok === false && strangerSpend.denied?.code === "MERCHANT_NOT_ALLOWED",
    strangerSpend.denied ? `#${strangerSpend.denied.errorCode} ${strangerSpend.denied.code}` : "not denied");
}

console.log(failures === 0
  ? "\nAll live checks passed: enforcement is on-chain, verified just now."
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
