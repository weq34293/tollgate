// JS client against the live testnet vault: structured denials an agent
// can act on, then a compliant spend that lands on-chain.
// Usage: TOLLGATE_KEEP_LIVE=1 bash scripts/deploy-testnet.sh
//        TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) node demo/vault-demo.js
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { VaultClient, explorerTx, explorerContract } from "../src/vault.js";
import { guardNoArgs } from "../src/no-args.js";

guardNoArgs("usage: node demo/vault-demo.js  (no arguments; env: TOLLGATE_AGENT_SECRET — running it spends 0.5 XLM testnet from the vault)");

const dep = JSON.parse(readFileSync(new URL("./vault-deployment.json", import.meta.url)));
const secret = process.env.TOLLGATE_AGENT_SECRET;
if (!secret) throw new Error("set TOLLGATE_AGENT_SECRET (stellar keys secret tollgate-agent)");
const agent = StellarSdk.Keypair.fromSecret(secret);
const vault = new VaultClient({ contractId: dep.contractId, agentKeypair: agent });

console.log("vault", dep.contractId, explorerContract(dep.contractId));
console.log("\n1) check 3 XLM (over cap) -> structured denial, no tx sent");
console.log("  ", JSON.stringify(await vault.checkSpend({ to: dep.merchant, amountXlm: "3" })));
console.log("\n2) spend to stranger -> structured denial");
console.log("  ", JSON.stringify(await vault.spend({ to: dep.stranger, amountXlm: "0.5" })));
console.log("\n3) spend 0.5 XLM to merchant (within policy) -> on-chain");
const ok = await vault.spend({ to: dep.merchant, amountXlm: "0.5" });
console.log("  ", JSON.stringify(ok), ok.ok ? explorerTx(ok.hash) : "");
