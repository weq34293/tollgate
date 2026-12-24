// Native x402 (__check_auth) live evidence on Stellar testnet.
//
// The vault is the x402 exact payer: the agent signs ONE authorization
// entry for transfer(from = vault, to = merchant, amount) on the policy
// token (src/x402-auth.js, legacy Address credentials — the shape stock
// x402 clients produce), and a settler submits it. Here the settler is
// the merchant account itself playing the facilitator's settlement
// role; no third-party facilitator /verify + /settle is involved, and
// none is claimed (see docs/NATIVE-X402.md). What this proves on-chain:
//
//   1. a compliant 0.5 XLM payment settles through __check_auth and is
//      accounted in the vault window exactly once;
//   2. an over-cap 3 XLM payment is denied by the auth layer (#5) —
//      first in enforce-mode simulation (the facilitator /verify
//      equivalent), then force-submitted as a failed tx;
//   3. a 1.5 XLM payment over the 1 XLM approval threshold is denied
//      by the auth layer (#15) the same way — native x402 is the
//      automatic tier only, large payments queue via request_spend;
//   4. a stranger payee is denied in simulation (#6, default-deny
//      allowlist) without any tx;
//   5. denials record nothing: window spent / vault balance afterwards
//      reflect only the compliant payment.
//
// Run via scripts/deploy-native-x402.sh (deploys a fresh vault on the
// current wasm, funds + allowlists, then runs this). Secrets via env,
// never written to disk; evidence (ids + tx hashes only) is written
// incrementally to demo/native-x402-deployment.json so a mid-run
// failure cannot lose hashes already on-chain.
import { writeFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { rpcFromEnv, DENY_REASONS, fromStroops, explorerTx, explorerContract, submitAndConfirmTx, decodeSimAmount, decodeWindowState } from "../src/vault.js";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";
import { extractContractErrorCode } from "../src/indexer.js";
import { guardNoArgs } from "../src/no-args.js";
import { sanitizeErrorText } from "../src/lint.js";
import { assertEnvPresent, needSecret } from "../src/demo-env.js";

guardNoArgs("usage: node demo/native-x402-demo.js  (no arguments; env: TOLLGATE_VAULT/TOKEN/MERCHANT/OWNER/STRANGER/AGENT_SECRET/SETTLER_SECRET, optional TOLLGATE_RPC_URL own RPC provider — running it settles and force-denies testnet payments)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
const { xdr } = StellarSdk;
assertEnvPresent(
  ["TOLLGATE_VAULT", "TOLLGATE_TOKEN", "TOLLGATE_OWNER", "TOLLGATE_MERCHANT",
   "TOLLGATE_STRANGER", "TOLLGATE_AGENT_SECRET", "TOLLGATE_SETTLER_SECRET"],
  process.env, "see scripts/deploy-native-x402.sh");
const VAULT = process.env.TOLLGATE_VAULT;
const TOKEN = process.env.TOLLGATE_TOKEN;
const OWNER = process.env.TOLLGATE_OWNER;
const MERCHANT = process.env.TOLLGATE_MERCHANT;
const STRANGER = process.env.TOLLGATE_STRANGER;
const agentKeypair = needSecret("TOLLGATE_AGENT_SECRET");
const settlerKeypair = needSecret("TOLLGATE_SETTLER_SECRET");

const evidence = {
  network: "testnet",
  contractId: VAULT,
  token: TOKEN,
  owner: OWNER,
  agent: agentKeypair.publicKey(),
  merchant: MERCHANT,
  settler: settlerKeypair.publicKey(),
  settlerRole: "merchant account submitting the signed auth entry directly (facilitator settlement role); no third-party facilitator /verify+/settle yet",
  credentials: "legacy Address (x402 exact shape)",
  policy: {
    perTxCapStroops: 20000000,
    approvalThresholdStroops: 10000000,
    windowLimitStroops: 50000000,
    windowLedgers: 17280,
    maxTxsPerWindow: 10,
    depositStroops: 100000000,
  },
  wasmSha256: process.env.TOLLGATE_WASM_SHA256 ?? null,
  explorer: explorerContract(VAULT),
  deployedAt: new Date().toISOString(),
  steps: [],
};
const evidenceUrl = new URL("./native-x402-deployment.json", import.meta.url);
const save = () => writeFileSync(evidenceUrl, JSON.stringify(evidence, null, 2) + "\n");
save();

const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const i128 = (v) => StellarSdk.nativeToScVal(v, { type: "i128" });

async function readCall(method, args = []) {
  const account = await rpc.getAccount(MERCHANT);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(VAULT).call(method, ...args))
    .setTimeout(60).build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(sanitizeErrorText(sim.error));
  return StellarSdk.scValToNative(sim.result.retval);
}

// One x402 exact payment tx: settler-sourced invoke of
// token.transfer(vault -> to, amount) carrying the agent-signed auth
// entry for exactly that call. The vault's __check_auth is the only
// thing that can authorize the debit.
async function buildPaymentTx({ to, amountStroops, nonce }) {
  const latest = await rpc.getLatestLedger();
  const { entry } = buildNativeX402AuthEntry({
    vaultId: VAULT, tokenId: TOKEN, to, amountStroops, agentKeypair,
    signatureExpirationLedger: latest.sequence + 100, nonce,
  });
  const account = await rpc.getAccount(settlerKeypair.publicKey());
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: StellarSdk.Address.fromString(TOKEN).toScAddress(),
      functionName: "transfer",
      args: [addr(VAULT), addr(to), i128(amountStroops)],
    }));
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.invokeHostFunction({ func, auth: [entry] }))
    .setTimeout(120).build();
  return { tx, entry };
}

function simDenialCode(sim) {
  const fromEvents = extractContractErrorCode(sim.events ?? sim.diagnosticEvents, VAULT);
  if (fromEvents != null) return fromEvents;
  const m = String(sim.error ?? "").match(/Error\(Contract, #(\d+)\)/);
  return m ? Number(m[1]) : null;
}

// Enforce-mode simulation: the host actually runs __check_auth against
// the signed entry (recording mode would not). This is the check a
// facilitator's /verify performs before settlement.
async function simulatePayment(opts) {
  const { tx } = await buildPaymentTx(opts);
  const sim = await rpc.simulateTransaction(tx, undefined, "enforce");
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    return { ok: false, errorCode: simDenialCode(sim), error: sanitizeErrorText(sim.error) };
  }
  return { ok: true };
}

// Submission goes through the shared submitAndConfirmTx: the RPC
// (possibly bring-your-own via TOLLGATE_RPC_URL) is untrusted for
// evidence, so confirmation is only SUCCESS/FAILED for the locally
// computed hash of the signed envelope — never the hash the RPC
// returns, which could name a foreign tx. TRY_AGAIN_LATER / send
// ERROR / unconfirmed throw named with that local hash.
async function submitAndPoll(tx) {
  const r = await submitAndConfirmTx(tx, { rpcImpl: rpc, signer: settlerKeypair });
  return {
    ...r,
    errorCode: extractContractErrorCode(r.diagnosticEventsXdr ?? r.diagnosticEvents, VAULT),
  };
}

// Settle a compliant payment: enforce-simulate, assemble (existing
// auth entry is preserved by assembleTransaction), settler signs the
// envelope, submit.
async function settlePayment({ to, amountStroops }) {
  const { tx } = await buildPaymentTx({ to, amountStroops });
  const sim = await rpc.simulateTransaction(tx, undefined, "enforce");
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`compliant payment denied in simulation: ${sanitizeErrorText(sim.error)}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  return submitAndPoll(prepared);
}

// Force-submit a denied payment so the auth-layer denial exists
// on-chain as a failed tx. Assemble a compliant probe (same nonce, so
// the auth-nonce footprint key matches; probe is simulated only, never
// submitted, so the nonce is unconsumed), then swap in the denied
// call args + its own agent-signed entry. Footprint keys are identical
// (same vault/merchant/token); the contract denies inside
// __check_auth before any token moves.
async function forceDeniedPayment({ to, amountStroops }) {
  const nonce = BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`)
    & ((1n << 62n) - 1n);
  const probe = await buildPaymentTx({ to: MERCHANT, amountStroops: 1000000n, nonce });
  const sim = await rpc.simulateTransaction(probe.tx, undefined, "enforce");
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`probe payment denied in simulation: ${sanitizeErrorText(sim.error)}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(probe.tx, sim).build();
  const denied = await buildPaymentTx({ to, amountStroops, nonce });
  const tx = StellarSdk.TransactionBuilder.fromXDR(prepared.toXDR(), StellarSdk.Networks.TESTNET);
  const op = tx.operations[0];
  op.func.invokeContract.args = [addr(VAULT), addr(to), i128(amountStroops)];
  // Replace the auth entry in place: assigning op.auth is ignored by
  // envelope serialization, which would submit the probe's entry
  // against the denied call args ("Unauthorized function call").
  op.auth.length = 0;
  op.auth.push(denied.entry);
  // Assert the serialized envelope really carries the denied entry
  // before submitting, so a silent mutation miss cannot fake a denial.
  const envelope = StellarSdk.TransactionBuilder.fromXDR(tx.toXDR(), StellarSdk.Networks.TESTNET);
  const carried = envelope.operations[0].auth[0];
  const carriedAmount = StellarSdk.scValToNative(
    carried.rootInvocation.function.contractFn.args[2]);
  if (BigInt(carriedAmount) !== amountStroops) {
    throw new Error(`auth entry mutation lost: envelope carries ${carriedAmount}, want ${amountStroops}`);
  }
  return submitAndPoll(tx);
}

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}
const codeLabel = (n) => (n != null && DENY_REASONS[n] ? `#${n} ${DENY_REASONS[n].code}` : `#${n}`);

// 1. Compliant 0.5 XLM: verify-simulation passes, settlement lands.
{
  const amount = 5000000n;
  const sim = await simulatePayment({ to: MERCHANT, amountStroops: amount });
  expect("enforce-sim compliant 0.5 XLM passes __check_auth", sim.ok === true,
    sim.ok ? "" : codeLabel(sim.errorCode));
  const r = await settlePayment({ to: MERCHANT, amountStroops: amount });
  expect("compliant 0.5 XLM settles through __check_auth", r.status === "SUCCESS",
    `tx ${r.hash} ledger ${r.ledger}`);
  evidence.steps.push({
    label: "compliant settle", to: MERCHANT, amountXlm: fromStroops(amount),
    simulation: { ok: sim.ok }, txHash: r.hash, txStatus: r.status, ledger: r.ledger,
    explorer: explorerTx(r.hash),
  });
  save();
}

// 2/3. Over-cap 3 XLM (#5) and over-threshold 1.5 XLM (#15): denied in
// enforce-simulation, then force-submitted as failed txs.
for (const { label, amount, code } of [
  { label: "over-cap", amount: 30000000n, code: 5 },
  { label: "over-approval-threshold", amount: 15000000n, code: 15 },
]) {
  const sim = await simulatePayment({ to: MERCHANT, amountStroops: amount });
  expect(`enforce-sim ${label} ${fromStroops(amount)} XLM denied ${codeLabel(code)}`,
    sim.ok === false && sim.errorCode === code, codeLabel(sim.errorCode));
  const r = await forceDeniedPayment({ to: MERCHANT, amountStroops: amount });
  expect(`${label} ${fromStroops(amount)} XLM denied on-chain by __check_auth`,
    r.status === "FAILED" && r.errorCode === code,
    `${codeLabel(r.errorCode)} tx ${r.hash} ledger ${r.ledger}`);
  evidence.steps.push({
    label: `${label} denial`, to: MERCHANT, amountXlm: fromStroops(amount),
    simulation: { ok: sim.ok, errorCode: sim.errorCode },
    txHash: r.hash, txStatus: r.status, ledger: r.ledger, errorCode: r.errorCode,
    explorer: explorerTx(r.hash),
  });
  save();
}

// 4. Stranger payee: default-deny allowlist in the auth layer (#6),
// simulation only (no tx needed to prove the denial).
{
  const sim = await simulatePayment({ to: STRANGER, amountStroops: 1000000n });
  expect("enforce-sim stranger 0.1 XLM denied #6 MERCHANT_NOT_ALLOWED",
    sim.ok === false && sim.errorCode === 6, codeLabel(sim.errorCode));
  evidence.steps.push({
    label: "stranger denial (simulation only)", to: STRANGER, amountXlm: "0.1",
    simulation: { ok: sim.ok, errorCode: sim.errorCode },
  });
  save();
}

// 5. Accounting: only the compliant payment was recorded.
{
  const window = decodeWindowState(await readCall("window_state"));
  const balance = decodeSimAmount(await readCall("vault_balance"), "vault balance");
  const spent = window.effective_spent;
  expect("window spent is exactly the compliant 0.5 XLM (denials recorded nothing)",
    spent === 5000000n && window.tx_count === 1,
    `spent ${fromStroops(spent)} XLM, tx_count ${window.tx_count}`);
  expect("vault balance is 9.5 XLM (10 deposited - 0.5 settled)",
    balance === 95000000n, `${fromStroops(balance)} XLM`);
  evidence.windowAfter = {
    effectiveSpentStroops: spent.toString(), txCount: window.tx_count,
  };
  evidence.vaultBalanceAfterStroops = balance.toString();
  save();
}

console.log(failures === 0
  ? "\nNative x402 live evidence complete: evidence in demo/native-x402-deployment.json"
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
