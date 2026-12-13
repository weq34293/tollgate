// Force-submit denied spends so denials exist on-chain as failed txs.
// Normal clients simulate first and never submit a denial — good for fees,
// invisible to indexers. An owner who wants an audit trail (or a demo that
// proves enforcement) can submit anyway: the contract rejects on-chain and
// Horizon records the failed transaction with the typed error.
// Secrets via env: TOLLGATE_SECRET_<NAME> per registry entry name uppercased.
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { rpc } from "../src/vault.js";

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const STRANGER = "GBWNYY5C6Y3ZD46TOOBLF7ZL2KUPGPTD63KRYIEH3YIHN3TEZHMDA4B6";
// One over-cap attempt per fleet agent (amounts in base units).
const ATTEMPTS = {
  "research-agent": { to: MERCHANT, amount: 30000000n, probe: 10000000n },
  "shopping-agent": { to: STRANGER, amount: 1000000n, probe: 1000000n },
  "api-agent": { to: MERCHANT, amount: 60000000n, probe: 10000000n },
};

async function forceSpend({ contractId, signer, to, amount, probe }) {
  const callOp = (dest, amt) => new StellarSdk.Contract(contractId).call(
    "spend", StellarSdk.Address.fromString(dest).toScVal(),
    StellarSdk.nativeToScVal(amt, { type: "i128" }));
  // Simulate+assemble a compliant probe spend, then mutate the assembled
  // transaction's call args (and the auth entry, which binds exact args)
  // to the denied spend. Footprint/auth/fee stay valid; the contract
  // itself rejects on-chain, leaving a failed tx as audit evidence.
  const acc = await rpc.getAccount(signer.publicKey());
  const simTx = new StellarSdk.TransactionBuilder(acc, {
    fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(callOp(MERCHANT, probe)).setTimeout(60).build();
  const sim = await rpc.simulateTransaction(simTx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error("probe sim failed: " + sim.error);
  const prepared = StellarSdk.rpc.assembleTransaction(simTx, sim).build();
  const tx = StellarSdk.TransactionBuilder.fromXDR(prepared.toXDR(), StellarSdk.Networks.TESTNET);
  const op = tx.operations[0];
  const args = [
    StellarSdk.Address.fromString(to).toScVal(),
    StellarSdk.nativeToScVal(amount, { type: "i128" }),
  ];
  op.func.invokeContract.args = args;
  op.auth[0].rootInvocation.function.contractFn.args = args;
  tx.sign(signer);
  const sent = await rpc.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("send rejected: " + JSON.stringify(sent.errorResult).slice(0, 200));
  for (let i = 0; i < 30; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status !== "NOT_FOUND") return { hash: sent.hash, status: got.status, ledger: got.ledger };
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("not confirmed: " + sent.hash);
}

const registry = JSON.parse(readFileSync(new URL("./vaults.json", import.meta.url), "utf8"));
for (const entry of registry) {
  const attempt = ATTEMPTS[entry.name];
  if (!attempt) continue;
  const secret = process.env["TOLLGATE_SECRET_" + entry.name.replace(/-/g, "_").toUpperCase()];
  if (!secret) { console.log(entry.name, "no secret env, skipped"); continue; }
  const signer = StellarSdk.Keypair.fromSecret(secret);
  const r = await forceSpend({ contractId: entry.contractId, signer, ...attempt });
  console.log(entry.name, "denied spend submitted:", r.status, "ledger", r.ledger, "tx", r.hash);
}
