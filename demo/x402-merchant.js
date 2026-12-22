// x402-style paid API, settled through the Tollgate vault:
//   GET /data            -> 402 + payment instructions (merchant, amount)
//   agent checks policy, spends from vault on-chain
//   GET /data + X-Payment-Tx: <hash> -> 200 + resource
// The merchant verifies the tx succeeded on testnet, that its own
// balance rose by at least the price since the quote was issued, and
// that the payment tx has never been redeemed before (single-use:
// replaying the same hash for a second resource is rejected). This
// is an x402-STYLE loop with a custom scheme, not the x402 protocol's
// exact scheme / facilitator flow.
// Denials come back structured, so the agent can self-correct.
// The agent treats the 402 quote as untrusted input, exactly as the
// offline quickstart does: it selects the payable entry with the
// shared selectQuote (tollgate-vault/XLM, positive stroop-exact
// amount) bound to this network and this vault, and refuses typed
// (INVALID_QUOTE) before any spend when none is payable — never
// pays the first entry blind.
import { createServer } from "node:http";
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { VaultClient, rpcFromEnv, explorerTx, horizonFromEnv } from "../src/vault.js";
import { selectQuote } from "../examples/buyer-quickstart.js";
import { guardNoArgs } from "../src/no-args.js";
import { needSecret, parseDemoJson, validateVaultDeployment } from "../src/demo-env.js";

guardNoArgs("usage: node demo/x402-merchant.js  (no arguments; env: TOLLGATE_AGENT_SECRET, optional TOLLGATE_RPC_URL/TOLLGATE_HORIZON_URL own RPC/Horizon providers — running it pays 0.25 XLM testnet from the vault)");

// Refuse before binding a port or fetching the merchant balance:
// missing/malformed secret is a config error, not a network result.
// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
// Deployment file validated (kinds/network, named) before the
// secret read, binding a port, or fetching the merchant balance:
// a merchant set to the token contract would otherwise be quoted
// as payTo and loadAccount'd inside the request handler.
const dep = validateVaultDeployment(parseDemoJson(
  readFileSync(new URL("./vault-deployment.json", import.meta.url), "utf8"),
  "demo/vault-deployment.json"));
const agentKeypair = needSecret("TOLLGATE_AGENT_SECRET", process.env,
  "stellar keys secret tollgate-agent");
const PRICE_XLM = "0.25";
// Own Horizon provider (TOLLGATE_HORIZON_URL), validated eagerly:
// junk refuses named instead of silently reading/submitting
// through the public endpoint.
const { horizonBase } = horizonFromEnv(process.env);
const horizon = new StellarSdk.Horizon.Server(horizonBase,
  horizonBase.startsWith("http:") ? { allowHttp: true } : undefined);

async function merchantBalance() {
  const acct = await horizon.loadAccount(dep.merchant);
  return Number(acct.balances.find((b) => b.asset_type === "native").balance);
}

let quoteBalance = null;
const redeemedTx = new Set(); // single-use payment proofs
const server = createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.url !== "/data") return send(404, { error: "not found" });
  const txHash = req.headers["x-payment-tx"];
  if (!txHash) {
    quoteBalance = await merchantBalance();
    return send(402, {
      error: "payment required",
      accepts: [{ scheme: "tollgate-vault", network: "stellar-testnet",
        vault: dep.contractId, payTo: dep.merchant, amount: PRICE_XLM, asset: "XLM" }],
    });
  }
  if (redeemedTx.has(txHash)) {
    return send(402, { error: "payment tx already redeemed (single-use)" });
  }
  const tx = await rpc.getTransaction(txHash);
  if (tx.status !== "SUCCESS") return send(402, { error: "payment tx not successful" });
  const now = await merchantBalance();
  if (quoteBalance === null || now - quoteBalance < Number(PRICE_XLM) - 1e-9) {
    return send(402, { error: "merchant balance did not rise by the price" });
  }
  redeemedTx.add(txHash);
  quoteBalance = null; // quote consumed; next purchase needs a fresh 402
  return send(200, { data: "premium agent dataset", paidTx: txHash, explorer: explorerTx(txHash) });
});
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

const vault = new VaultClient({
  contractId: dep.contractId,
  agentKeypair,
  rpcImpl: rpc,
});

console.log("1) agent requests /data");
const quoteBody = await (await fetch(`${base}/data`)).json().catch(() => null);
const quote = selectQuote(quoteBody,
  { network: "stellar-testnet", vault: dep.contractId });
if (!quote) {
  console.log("   INVALID_QUOTE: no payable tollgate-vault/XLM quote " +
    "for this network/vault in the 402; refusing before any spend");
  server.close();
  process.exit(1);
}
console.log("   402:", JSON.stringify(quote));

console.log("2) agent pays through the vault (policy enforced on-chain)");
const pay = await vault.spend({ to: quote.payTo, amountXlm: quote.amount });
console.log("  ", JSON.stringify(pay));
if (!pay.ok) { server.close(); process.exit(1); }

console.log("3) agent retries with payment proof");
const res = await fetch(`${base}/data`, { headers: { "x-payment-tx": pay.hash } });
console.log("  ", res.status, JSON.stringify(await res.json()));
server.close();
