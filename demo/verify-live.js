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

  const okSpend = await client.checkSpend({ to: MERCHANT, amountXlm: "0.1" });
  expect("compliant 0.1 XLM to allowlisted merchant passes", okSpend.ok === true,
    okSpend.ok ? "" : okSpend.denied?.code);

  const overCap = await client.checkSpend({ to: MERCHANT, amountXlm: "100" });
  expect("100 XLM denied by contract", overCap.ok === false,
    overCap.denied ? `#${overCap.denied.errorCode} ${overCap.denied.code}` : "not denied");

  const strangerSpend = await client.checkSpend({ to: stranger, amountXlm: "0.1" });
  expect("stranger denied by contract (default-deny allowlist)",
    strangerSpend.ok === false && strangerSpend.denied?.code === "MERCHANT_NOT_ALLOWED",
    strangerSpend.denied ? `#${strangerSpend.denied.errorCode} ${strangerSpend.denied.code}` : "not denied");
}

console.log(failures === 0
  ? "\nAll live checks passed: enforcement is on-chain, verified just now."
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
