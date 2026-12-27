// JS client against the live testnet vault: structured denials an agent
// can act on, then a compliant spend that lands on-chain.
// Usage: TOLLGATE_KEEP_LIVE=1 bash scripts/deploy-testnet.sh
//        TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) node demo/vault-demo.js
import { readTextFileBounded } from "../src/safe-read.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, explorerTx, explorerContract, rpcFromEnv } from "../src/vault.js";
import { guardNoArgs } from "../src/no-args.js";
import { needSecret, parseDemoJson, validateVaultDeployment } from "../src/demo-env.js";

guardNoArgs("usage: node demo/vault-demo.js  (no arguments; env: TOLLGATE_AGENT_SECRET, optional TOLLGATE_RPC_URL own RPC provider — running it spends 0.5 XLM testnet from the vault)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
// Deployment file validated (kinds/network, named) before the
// secret read or any RPC: a merchant set to the token contract or
// a missing field refuses here, not as an unnamed SDK error after
// step 1. The shipped deployment has no stranger field, so the
// stranger denial uses a fresh random account unless one is named.
const dep = validateVaultDeployment(parseDemoJson(
  readTextFileBounded(new URL("./vault-deployment.json", import.meta.url), "demo/vault-deployment.json", { parentMustNotBeSymlink: true }),
  "demo/vault-deployment.json"));
const stranger = dep.stranger ?? StellarSdk.Keypair.random().publicKey();
const agent = needSecret("TOLLGATE_AGENT_SECRET", process.env,
  "stellar keys secret tollgate-agent");
const vault = new VaultClient({ contractId: dep.contractId, agentKeypair: agent, rpcImpl: rpc });

console.log("vault", dep.contractId, explorerContract(dep.contractId));
console.log("\n1) check 3 XLM (over cap) -> structured denial, no tx sent");
console.log("  ", JSON.stringify(await vault.checkSpend({ to: dep.merchant, amountXlm: "3" })));
console.log("\n2) spend to stranger -> structured denial");
console.log("  ", JSON.stringify(await vault.spend({ to: stranger, amountXlm: "0.5" })));
console.log("\n3) spend 0.5 XLM to merchant (within policy) -> on-chain");
const ok = await vault.spend({ to: dep.merchant, amountXlm: "0.5" });
console.log("  ", JSON.stringify(ok), ok.ok ? explorerTx(ok.hash) : "");
