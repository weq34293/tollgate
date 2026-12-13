// End-to-end demo on Stellar testnet:
// owner grants an agent a policy -> agent pays a merchant API (402 flow)
// -> over-cap and stranger payments are denied before signing.
import * as StellarSdk from "@stellar/stellar-sdk";
import { createPolicy } from "../src/policy.js";
import { Tollgate } from "../src/tollgate.js";
import { fundTestnet, explorerTx } from "../src/stellar.js";
import { writeFileSync } from "node:fs";

const owner = StellarSdk.Keypair.random();
const agent = StellarSdk.Keypair.random();
const merchant = StellarSdk.Keypair.random();
const stranger = StellarSdk.Keypair.random();
console.log("funding testnet accounts...");
await Promise.all([agent, merchant, stranger].map((k) => fundTestnet(k.publicKey())));
console.log("agent   ", agent.publicKey());
console.log("merchant", merchant.publicKey());

const policy = createPolicy({
  id: "demo-1", owner: owner.publicKey(), agent: agent.publicKey(),
  dailyBudget: 5, perTxCap: 2, allowlist: [merchant.publicKey()], velocityPerHour: 10,
});
const gate = new Tollgate({ policy, agentKeypair: agent });

console.log("\n1) agent pays merchant 1.5 XLM for an API call (within policy)");
const ok = await gate.pay({ to: merchant.publicKey(), amount: 1.5, note: "api-call" });
console.log("   ", JSON.stringify(ok));

console.log("\n2) agent tries 3 XLM (over per-tx cap)");
console.log("   ", JSON.stringify(await gate.pay({ to: merchant.publicKey(), amount: 3 })));

console.log("\n3) agent tries paying a stranger (not allowlisted)");
console.log("   ", JSON.stringify(await gate.pay({ to: stranger.publicKey(), amount: 0.5 })));

console.log("\n4) agent pays merchant 2 XLM, then 2 XLM again (daily budget 5)");
console.log("   ", JSON.stringify(await gate.pay({ to: merchant.publicKey(), amount: 2 })));
console.log("   ", JSON.stringify(await gate.pay({ to: merchant.publicKey(), amount: 2 })));

writeFileSync(new URL("./demo-result.json", import.meta.url), JSON.stringify({
  policy, agent: agent.publicKey(), merchant: merchant.publicKey(), spends: gate.spends,
  explorer: gate.spends.map((s) => explorerTx(s.txHash)),
}, null, 2));
console.log("\nwrote demo/demo-result.json");
