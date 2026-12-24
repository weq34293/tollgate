// Force-submit denied spends so denials exist on-chain as failed txs.
// Normal clients simulate first and never submit a denial — good for fees,
// invisible to indexers. An owner who wants an audit trail (or a demo that
// proves enforcement) can submit anyway: the contract rejects on-chain and
// Horizon records the failed transaction with the typed error.
// Secrets via env: TOLLGATE_SECRET_<NAME> per registry entry name uppercased.
// Run by scripts/deploy-fleet.sh after the fleet's compliant spends land;
// approval-agent's #15 denial is forced by demo/approval-demo.js instead.
import * as StellarSdk from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { rpcFromEnv, submitAndConfirmTx } from "../src/vault.js";
import { guardNoArgs } from "../src/no-args.js";
import { sanitizeErrorText } from "../src/lint.js";
import { assertEnvPresent, needSecret, parseDemoJson, validateFleetRegistry, forceDenialPlan } from "../src/demo-env.js";

guardNoArgs("usage: node demo/force-denials.js  (no arguments; env: TOLLGATE_SECRET_<NAME> per fleet entry, optional TOLLGATE_RPC_URL own RPC provider — running it submits denied spends on-chain, fees apply)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
const STRANGER = "GBWNYY5C6Y3ZD46TOOBLF7ZL2KUPGPTD63KRYIEH3YIHN3TEZHMDA4B6";
// Denied attempts per fleet agent (amounts in base units). Each probe is
// a compliant spend to the allowlisted merchant in the fleet's final
// state (deploy-fleet.sh leaves probe room on purpose); the assembled
// probe tx is mutated into the denied spend before submitting.
const attemptsFor = (merchant) => ({
  // cap 2, spent 1.5/5: 3 breaks the per-tx cap (#5), stranger is
  // not allowlisted (#6).
  "research-agent": [
    { label: "#5 per-tx cap", to: merchant, amount: 30000000n, probe: 10000000n },
    { label: "#6 stranger", to: STRANGER, amount: 5000000n, probe: 10000000n },
  ],
  // cap 0.5, spent 0.8/1: another 0.4 breaks the window (#7) while a
  // 0.1 probe still fits.
  "shopping-agent": [
    { label: "#7 window budget", to: merchant, amount: 4000000n, probe: 1000000n },
  ],
  // USDC cap 5, spent 10/12: 6 breaks the per-tx cap (#5), 5 fits the
  // cap but breaks the window (#7); a 1 USDC probe still fits.
  "api-agent": [
    { label: "#5 per-tx cap", to: merchant, amount: 60000000n, probe: 10000000n },
    { label: "#7 window budget", to: merchant, amount: 50000000n, probe: 10000000n },
  ],
  // cap 2, window 5, merchant sub-budget 1.5, spent 1.0: another 1 XLM
  // fits cap and global window (2/5) but breaks only the merchant
  // sub-budget (#14).
  "capped-agent": [
    { label: "#14 merchant sub-budget", to: merchant, amount: 10000000n, probe: 1000000n },
  ],
});

async function forceSpend({ contractId, signer, merchant, to, amount, probe }) {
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
  }).addOperation(callOp(merchant, probe)).setTimeout(60).build();
  const sim = await rpc.simulateTransaction(simTx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error("probe sim failed: " + sanitizeErrorText(sim.error));
  const prepared = StellarSdk.rpc.assembleTransaction(simTx, sim).build();
  const tx = StellarSdk.TransactionBuilder.fromXDR(prepared.toXDR(), StellarSdk.Networks.TESTNET);
  const op = tx.operations[0];
  const args = [
    StellarSdk.Address.fromString(to).toScVal(),
    StellarSdk.nativeToScVal(amount, { type: "i128" }),
  ];
  op.func.invokeContract.args = args;
  op.auth[0].rootInvocation.function.contractFn.args = args;
  // Shared submitAndConfirmTx: confirmation is only SUCCESS/FAILED
  // for the locally computed envelope hash — the RPC (possibly
  // bring-your-own via TOLLGATE_RPC_URL) returning a foreign FAILED
  // hash must not mint denied-spend evidence for someone else's tx.
  // TRY_AGAIN_LATER / send ERROR / unconfirmed throw named with
  // that local hash.
  return submitAndConfirmTx(tx, { rpcImpl: rpc, signer, pollAttempts: 30 });
}

// Registry validated (kinds, names) and the plan checked before
// any secret: malformed/non-array crashed unnamed, and entries
// without merchant / with unknown or missing names filtered out
// silently, so a registry matching nothing exited 0 having
// submitted no denied spend.
const registry = validateFleetRegistry(parseDemoJson(
  readFileSync(new URL("./vaults.json", import.meta.url), "utf8"),
  "demo/vaults.json"));
const secretEnvFor = (entry) =>
  "TOLLGATE_SECRET_" + entry.name.replace(/-/g, "_").toUpperCase();
const planned = forceDenialPlan(registry, attemptsFor);
// Preflight every secret before the first fee-spending submission:
// discovering a missing secret mid-loop would leave half the fleet
// forced and half not, with fees already spent.
assertEnvPresent(planned.map(({ entry }) => secretEnvFor(entry)),
  process.env, "one secret per fleet entry; see header of demo/force-denials.js");
const signers = new Map(planned.map(({ entry }) =>
  [entry.name, needSecret(secretEnvFor(entry))]));
for (const { entry, attempts } of planned) {
  const merchant = entry.merchant;
  const signer = signers.get(entry.name);
  for (const attempt of attempts) {
    const r = await forceSpend({ contractId: entry.contractId, signer, merchant, ...attempt });
    console.log(entry.name, attempt.label, "denied spend submitted:", r.status,
      "ledger", r.ledger, "tx", r.hash);
    if (r.status !== "FAILED") {
      console.error(entry.name, attempt.label, "was NOT denied on-chain");
      process.exit(1);
    }
  }
}
