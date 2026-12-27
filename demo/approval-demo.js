// Human-in-the-loop approval demo against a freshly deployed vault
// (scripts/deploy-approval.sh): threshold 1 XLM, per-tx cap 2.5 XLM,
// window 5 XLM. Small spend auto-executes; a 2 XLM direct spend is
// denied #15 APPROVAL_REQUIRED on-chain (force-submitted so the failed
// tx is audit evidence); the agent queues it with request_spend, the
// owner approves and the money moves; a second request is rejected.
// Writes demo/approval-deployment.json + demo/vault-deployment.json
// (ids + tx hashes, no secrets) and registers the vault in
// demo/vaults.json so the dashboard shows the approval trail.
// Secrets via env only: TOLLGATE_OWNER_SECRET / TOLLGATE_AGENT_SECRET,
// plus TOLLGATE_CONTRACT / TOLLGATE_MERCHANT / TOLLGATE_TOKEN.
import { readTextFileBounded } from "../src/safe-read.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, approveSpend, rejectSpend, getPending, rpcFromEnv, explorerContract, submitAndConfirmTx } from "../src/vault.js";
import { guardNoArgs } from "../src/no-args.js";
import { guardJsonTree } from "../src/lint.js";
import { demoSimAssemble } from "../src/demo-sim.js";
import { assertWriteTargetNoFollow, writeFileNoFollow } from "../src/safe-write.js";
import { assertEnvPresent, needSecret, parseDemoJson, validateFleetRegistry, validateVaultDeployment } from "../src/demo-env.js";

guardNoArgs("usage: node demo/approval-demo.js  (no arguments; env: TOLLGATE_CONTRACT/MERCHANT/TOKEN/OWNER_SECRET/AGENT_SECRET, optional TOLLGATE_RPC_URL own RPC provider — running it spends testnet funds and rewrites demo evidence JSON)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
assertEnvPresent(
  ["TOLLGATE_CONTRACT", "TOLLGATE_MERCHANT", "TOLLGATE_TOKEN",
   "TOLLGATE_OWNER_SECRET", "TOLLGATE_AGENT_SECRET"],
  process.env, "see scripts/deploy-approval.sh");
const contractId = process.env.TOLLGATE_CONTRACT;
const merchant = process.env.TOLLGATE_MERCHANT;
const token = process.env.TOLLGATE_TOKEN;
// Env addresses were presence-checked only: merchant = token
// contract, contract = account, token = account and junk values
// all sailed into the RPC/spend path (and a wrong token would be
// recorded into the evidence files as fact). Kind-check named,
// before any secret is read. The fleet registry is likewise read
// and validated up front — it used to be first parsed after all
// spends landed, so a malformed registry crashed unnamed with
// the money already moved.
validateVaultDeployment({ contractId, merchant, token },
  "approval demo env (TOLLGATE_CONTRACT/TOLLGATE_MERCHANT/TOLLGATE_TOKEN)",
  { require: ["contractId", "merchant", "token"] });
const registryPath = new URL("./vaults.json", import.meta.url);
// Evidence/registry writes happen after the spends land, so preflight
// the fixed targets now: a symlinked evidence file or demo/ dir (a
// malicious checkout redirecting the write, e.g. to ~/.bashrc) refuses
// named before any secret is read or money moves.
for (const f of ["approval-deployment.json", "vault-deployment.json", "vaults.json"])
  assertWriteTargetNoFollow(new URL(`./${f}`, import.meta.url), `demo/${f}`,
    { parentMustNotBeSymlink: true });
const registry = validateFleetRegistry(parseDemoJson(
  readTextFileBounded(registryPath, "demo/vaults.json", { parentMustNotBeSymlink: true }), "demo/vaults.json"))
  .filter((v) => v.name !== "approval-agent");
const owner = needSecret("TOLLGATE_OWNER_SECRET");
const agent = needSecret("TOLLGATE_AGENT_SECRET");
if (owner.publicKey() === agent.publicKey())
  throw new Error("TOLLGATE_OWNER_SECRET and TOLLGATE_AGENT_SECRET are the same key; the approval demo must prove a separate human approver (nothing was signed or spent)");
const client = new VaultClient({ contractId, agentKeypair: agent, rpcImpl: rpc });

function must(label, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) process.exit(1);
}

// Force-submit a denied spend (same mutate-the-probe trick as
// demo/force-denials.js): simulate a compliant probe, swap the call
// args to the denied spend, submit anyway. The contract rejects
// on-chain and Horizon keeps the failed tx as evidence.
async function forceSpend(to, amountStroops, probeStroops) {
  const callOp = (dest, amt) => new StellarSdk.Contract(contractId).call(
    "spend", StellarSdk.Address.fromString(dest).toScVal(),
    StellarSdk.nativeToScVal(amt, { type: "i128" }));
  const acc = await rpc.getAccount(agent.publicKey());
  const simTx = new StellarSdk.TransactionBuilder(acc, {
    fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(callOp(merchant, probeStroops)).setTimeout(60).build();
  const sim = await rpc.simulateTransaction(simTx);
  const prepared = demoSimAssemble(simTx, sim, "probe sim failed: ");
  const tx = StellarSdk.TransactionBuilder.fromXDR(prepared.toXDR(), StellarSdk.Networks.TESTNET);
  const op = tx.operations[0];
  const args = [
    StellarSdk.Address.fromString(to).toScVal(),
    StellarSdk.nativeToScVal(amountStroops, { type: "i128" }),
  ];
  op.func.invokeContract.args = args;
  op.auth[0].rootInvocation.function.contractFn.args = args;
  // Shared submitAndConfirmTx: confirmation is only SUCCESS/FAILED
  // for the locally computed envelope hash — the RPC (possibly
  // bring-your-own via TOLLGATE_RPC_URL) returning a foreign FAILED
  // hash must not mint denied-spend evidence for someone else's tx.
  // TRY_AGAIN_LATER / send ERROR / unconfirmed throw named with
  // that local hash.
  return submitAndConfirmTx(tx, { rpcImpl: rpc, signer: agent, pollAttempts: 30 });
}

console.log(`approval vault ${contractId}`);
const evidence = { contractId, token, owner: owner.publicKey(), agent: agent.publicKey(), merchant,
  policy: { perTxCapStroops: 25000000, approvalThresholdStroops: 10000000,
    windowLimitStroops: 50000000, windowLedgers: 17280, maxTxsPerWindow: 10 },
  explorer: explorerContract(contractId) };

// 1) Small spend (0.5 XLM <= threshold) executes automatically.
const small = await client.spend({ to: merchant, amountXlm: "0.5" });
must("0.5 XLM auto spend lands", small.ok, small.hash);
evidence.autoSpendTx = small.hash;

// 2) Large direct spend (2 XLM > threshold): dry-run says #15, and a
// force-submitted tx fails on-chain with the same denial.
const dry = await client.checkSpend({ to: merchant, amountXlm: "2" });
must("2 XLM dry-run denied #15 APPROVAL_REQUIRED",
  !dry.ok && dry.denied?.code === "APPROVAL_REQUIRED",
  dry.denied ? `#${dry.denied.errorCode} ${dry.denied.code}` : "not denied");
const forced = await forceSpend(merchant, 20000000n, 5000000n);
must("2 XLM force-submitted spend fails on-chain", forced.status === "FAILED",
  `tx ${forced.hash} ledger ${forced.ledger}`);
evidence.deniedTx = forced.hash;

// 3) Agent queues the large spend; owner sees it in the pending queue.
const req = await client.requestSpend({ to: merchant, amountXlm: "2" });
must("request_spend queues 2 XLM", req.ok && req.requestId >= 1,
  `id ${req.requestId} tx ${req.hash}`);
evidence.requestTx = req.hash;
evidence.requestId = req.requestId;
const queue = await getPending({ contractId, sourceAccount: owner.publicKey(), rpcImpl: rpc });
must("pending queue shows the request",
  queue.some((r) => r.id === req.requestId && r.amountXlm === "2" && r.to === merchant),
  JSON.stringify(guardJsonTree(queue.map((r) => ({ id: r.id, amountXlm: r.amountXlm })))));

// 4) Owner approves: money moves, queue drains.
const approved = await approveSpend({ contractId, ownerKeypair: owner, id: req.requestId, rpcImpl: rpc });
must("owner approve_spend executes 2 XLM", approved.ok, approved.hash);
evidence.approveTx = approved.hash;
const afterApprove = await getPending({ contractId, sourceAccount: owner.publicKey(), rpcImpl: rpc });
must("queue empty after approval", afterApprove.length === 0);

// 5) A second large request the owner rejects: no money moves.
const req2 = await client.requestSpend({ to: merchant, amountXlm: "2" });
must("second request_spend queues", req2.ok, `id ${req2.requestId} tx ${req2.hash}`);
evidence.request2Tx = req2.hash;
evidence.request2Id = req2.requestId;
const rejected = await rejectSpend({ contractId, ownerKeypair: owner, id: req2.requestId, rpcImpl: rpc });
must("owner reject_spend removes it", rejected.ok, rejected.hash);
evidence.rejectTx = rejected.hash;
const afterReject = await getPending({ contractId, sourceAccount: owner.publicKey(), rpcImpl: rpc });
must("queue empty after rejection", afterReject.length === 0);

evidence.deployedAt = new Date().toISOString();
writeFileNoFollow(new URL("./approval-deployment.json", import.meta.url),
  JSON.stringify(guardJsonTree(evidence), null, 2) + "\n",
  "demo/approval-deployment.json", { parentMustNotBeSymlink: true });
writeFileNoFollow(new URL("./vault-deployment.json", import.meta.url), JSON.stringify(guardJsonTree({
  network: "testnet", contractId, token,
  owner: owner.publicKey(), agent: agent.publicKey(), merchant,
  policy: { ...evidence.policy, merchantCapStroops: 0 },
  explorer: evidence.explorer, deployedAt: evidence.deployedAt,
}), null, 2) + "\n", "demo/vault-deployment.json",
  { parentMustNotBeSymlink: true });
// Register for the dashboard/indexer (replace any prior approval
// vault; registry was read + validated before any spend, above).
registry.push({ name: "approval-agent", contractId, agent: agent.publicKey(), asset: "XLM", merchant });
writeFileNoFollow(registryPath, JSON.stringify(guardJsonTree(registry), null, 2) + "\n",
  "demo/vaults.json", { parentMustNotBeSymlink: true });
console.log("wrote demo/approval-deployment.json, demo/vault-deployment.json, demo/vaults.json");
