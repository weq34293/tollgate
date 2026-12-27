// Fleet vault native x402 (__check_auth) live evidence on Stellar
// testnet: one of the 5 fleet vaults in demo/vaults.json (default
// research-agent) settles a compliant exact payment as payer through
// a third-party facilitator's real /verify + /settle (default
// Coinbase x402.org; no @x402/* packages, payload hand-built by
// src/facilitator.js). If the facilitator path fails, the merchant
// account settles the agent-signed auth entry directly instead —
// whichever path actually settled is recorded verbatim, never both
// claimed. Over-cap and stranger-payee payments are denied in
// enforce-mode simulation (the facilitator /verify equivalent)
// before any money moves. Evidence (ids + tx hashes only, no
// secrets) is written incrementally to demo/fleet-native-evidence.json.
//
// Env:
//   TOLLGATE_AGENT_SECRET     fleet agent secret (stellar keys secret
//                             tollgate-agent-research for research-agent)
//   TOLLGATE_MERCHANT_SECRET  merchant secret, only used for the
//                             direct-settle fallback
//   FLEET_AGENT_NAME          default research-agent
//   FACILITATOR_URL           default https://x402.org/facilitator
//   FACILITATOR_NAME          label for the evidence file
//   FACILITATOR_API_KEY       optional Bearer key (never written)
//   AMOUNT_STROOPS            default 5000000 (0.5 XLM)
//   TIMEOUT_MS                default 120000
//   MAX_TIMEOUT_SECONDS       default 600
import { readTextFileBounded } from "../src/safe-read.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { rpcFromEnv, DENY_REASONS, fromStroops, explorerTx, explorerContract, submitAndConfirmTx, decodeSimAmount, decodePolicyState, decodeWindowState, decodeAllowlist } from "../src/vault.js";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";
import { buildFacilitatorPayment, facilitatorPost, facilitatorVerifyAccepted, facilitatorSettleVerdict } from "../src/facilitator.js";
import { demoSimAssemble, demoSimResultNative, demoSimDenialOrOk } from "../src/demo-sim.js";
import { guardNoArgs } from "../src/no-args.js";
import { writeFileNoFollow } from "../src/safe-write.js";
import { sanitizeErrorText, guardJsonTree } from "../src/lint.js";
import { envBigInt, envInt, needSecret, parseDemoJson, validateFleetRegistry, validateVaultDeployment } from "../src/demo-env.js";

guardNoArgs("usage: node demo/fleet-native-demo.js  (no arguments; env: TOLLGATE_AGENT_SECRET, optional TOLLGATE_RPC_URL own RPC provider — running it settles a real testnet payment from a fleet vault)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
const { xdr } = StellarSdk;
// Validate numerics before touching the secret (see src/demo-env.js).
const amountStroops = envBigInt("AMOUNT_STROOPS", 5000000n);
const timeoutMs = envInt("TIMEOUT_MS", 120000);
const maxTimeoutSeconds = envInt("MAX_TIMEOUT_SECONDS", 600);
if (process.env.FLEET_AGENT_NAME === "") {
  throw new Error("FLEET_AGENT_NAME is set but empty; " +
    "name a fleet vault from demo/vaults.json or unset it (default research-agent)");
}
if (process.env.FACILITATOR_URL === "") {
  throw new Error("FACILITATOR_URL is set but empty; " +
    "set a facilitator base URL or unset it (default https://x402.org/facilitator)");
}
// Registry validated (kinds, names) before any secret: malformed/
// non-array crashed unnamed, and merchant = contract / missing
// merchant / contractId = account were not refused until after
// the secret read — with a matching secret the evidence file was
// overwritten before the unnamed SDK crash.
const fleet = validateFleetRegistry(parseDemoJson(
  readTextFileBounded(new URL("./vaults.json", import.meta.url), "demo/vaults.json", { parentMustNotBeSymlink: true }),
  "demo/vaults.json"));
const name = process.env.FLEET_AGENT_NAME ?? "research-agent";
const entry = fleet.find((f) => f.name === name);
if (!entry) throw new Error(`no fleet vault named ${name} in demo/vaults.json`);
validateVaultDeployment(entry, `demo/vaults.json entry ${name}`,
  { require: ["contractId", "agent", "merchant"] });
if (entry.asset !== "XLM") throw new Error(`${name} is ${entry.asset}, this demo pays native XLM`);
const VAULT = entry.contractId;
const MERCHANT = entry.merchant;
const agentKeypair = needSecret("TOLLGATE_AGENT_SECRET", process.env,
  "see header of demo/fleet-native-demo.js");
if (agentKeypair.publicKey() !== entry.agent) {
  throw new Error(`agent key does not match ${name} agent ${entry.agent}`);
}
const facilitatorUrl = process.env.FACILITATOR_URL ?? "https://x402.org/facilitator";

const evidence = {
  network: "testnet",
  fleetAgent: name,
  vault: VAULT,
  agent: entry.agent,
  merchant: MERCHANT,
  explorer: explorerContract(VAULT),
  at: new Date().toISOString(),
  steps: [],
};
const evidenceUrl = new URL("./fleet-native-evidence.json", import.meta.url);
// Guard the whole evidence tree at write time: nested
// attempt/step/policy literals are plain nodes toJSON
// pollution would hijack in the evidence file (2026-12-27).
// No-follow write: a symlinked evidence file/demo dir refuses named
// at this first save, before any spend (see src/safe-write.js).
const save = () => writeFileNoFollow(evidenceUrl,
  JSON.stringify(guardJsonTree(evidence), null, 2) + "\n",
  "demo/fleet-native-evidence.json", { parentMustNotBeSymlink: true });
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
  return demoSimResultNative(sim);
}

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}
const codeLabel = (n) => (n != null && DENY_REASONS[n] ? `#${n} ${DENY_REASONS[n].code}` : `#${n}`);

// 0. On-chain policy snapshot: the payment must fit the live policy,
//    and the merchant must already be allowlisted (this demo never
//    edits policy — fleet demo state stays untouched).
const policy = decodePolicyState(await readCall("get_policy"));
const allowlist = decodeAllowlist(await readCall("get_allowlist"));
const windowBefore = decodeWindowState(await readCall("window_state"));
const balanceBefore = decodeSimAmount(await readCall("vault_balance"), "vault balance");
evidence.token = policy.token;
evidence.policyBefore = {
  perTxCapStroops: policy.per_tx_cap.toString(),
  approvalThresholdStroops: policy.approval_threshold.toString(),
  windowLimitStroops: policy.window_limit.toString(),
  windowLedgers: policy.window_ledgers,
  maxTxsPerWindow: policy.max_txs_per_window,
  allowlist,
  windowEffectiveSpentStroops: windowBefore.effective_spent.toString(),
  windowTxCount: windowBefore.tx_count,
  vaultBalanceStroops: balanceBefore.toString(),
  paused: policy.paused,
  revoked: policy.revoked,
};
save();
expect("merchant is allowlisted on-chain", allowlist.includes(MERCHANT), MERCHANT);
expect("amount within per-tx cap and window headroom",
  amountStroops <= policy.per_tx_cap
    && windowBefore.effective_spent + amountStroops <= policy.window_limit
    && (policy.approval_threshold === 0n
      || amountStroops <= policy.approval_threshold),
  `${fromStroops(amountStroops)} XLM, cap ${fromStroops(policy.per_tx_cap)}, `
  + `window spent ${fromStroops(windowBefore.effective_spent)}/`
  + `${fromStroops(policy.window_limit)}, balance ${fromStroops(balanceBefore)}`);
if (failures) { console.log("policy preconditions failed; not paying"); process.exit(1); }

// Enforce-mode simulation of one native payment (runs __check_auth).
async function simulatePayment({ to, amount }) {
  const latest = await rpc.getLatestLedger();
  const { entry: authEntry } = buildNativeX402AuthEntry({
    vaultId: VAULT, tokenId: policy.token, to, amountStroops: amount,
    agentKeypair, signatureExpirationLedger: latest.sequence + 100,
  });
  const account = await rpc.getAccount(MERCHANT);
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: StellarSdk.Address.fromString(policy.token).toScAddress(),
      functionName: "transfer",
      args: [addr(VAULT), addr(to), i128(amount)],
    }));
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.invokeHostFunction({ func, auth: [authEntry] }))
    .setTimeout(60).build();
  const sim = await rpc.simulateTransaction(tx, undefined, "enforce");
  const verdict = demoSimDenialOrOk(sim, VAULT);
  // Evidence shape unchanged: no error field on this demo's steps.
  return verdict.ok ? { ok: true }
    : { ok: false, errorCode: verdict.errorCode };
}

// 1. Denials first (no money moves): over-cap to the allowlisted
//    merchant (#5) and a stranger payee (#6), both in the auth layer.
const overCap = policy.per_tx_cap + 10000000n;
{
  const sim = await simulatePayment({ to: MERCHANT, amount: overCap });
  expect(`enforce-sim over-cap ${fromStroops(overCap)} XLM denied #5`,
    sim.ok === false && sim.errorCode === 5, codeLabel(sim.errorCode));
  evidence.steps.push({
    label: "over-cap denial (enforce simulation)", to: MERCHANT,
    amountXlm: fromStroops(overCap), simulation: sim,
  });
  save();
}
{
  const stranger = StellarSdk.Keypair.random().publicKey();
  const sim = await simulatePayment({ to: stranger, amount: 1000000n });
  expect("enforce-sim stranger 0.1 XLM denied #6 MERCHANT_NOT_ALLOWED",
    sim.ok === false && sim.errorCode === 6, codeLabel(sim.errorCode));
  evidence.steps.push({
    label: "stranger denial (enforce simulation)", to: stranger,
    amountXlm: "0.1", simulation: sim,
  });
  save();
}

// 2. Compliant payment via third-party facilitator /verify + /settle.
let settledTx = null;
// Set when the facilitator settle outcome is unknown (non-2xx /
// malformed verdict, or transport loss after /settle was sent):
// the payment may have landed, so the direct-settle fallback must
// not run blind and double-pay. Refused / verify-not-accepted /
// verify transport loss settled nothing and may fall back.
let facilitatorUnknown = false;
{
  const latest = await rpc.getLatestLedger();
  const { paymentPayload, paymentRequirements, signatureExpirationLedger } =
    buildFacilitatorPayment({
      vaultId: VAULT, tokenId: policy.token, payTo: MERCHANT,
      amountStroops, agentKeypair, currentLedger: latest.sequence,
      maxTimeoutSeconds,
    });
  const attempt = {
    label: "facilitator settle",
    facilitator: process.env.FACILITATOR_NAME ?? facilitatorUrl,
    facilitatorUrl, payer: VAULT, payTo: MERCHANT, asset: policy.token,
    amountStroops: amountStroops.toString(), amountXlm: fromStroops(amountStroops),
    currentLedger: latest.sequence, signatureExpirationLedger,
    credentials: "legacy Address, BytesN<64> signature",
  };
  evidence.steps.push(attempt);
  save();
  try {
    const verify = await facilitatorPost({
      facilitatorUrl, route: "/verify", paymentPayload, paymentRequirements,
      apiKey: process.env.FACILITATOR_API_KEY || undefined, timeoutMs,
    });
    attempt.verify = verify;
    save();
    console.log(`verify -> HTTP ${verify.status} ${JSON.stringify(verify.body)}`);
    // Shared verdict discipline (src/facilitator.js): an
    // error-status response carrying isValid:true never settles.
    if (facilitatorVerifyAccepted(verify)) {
      attempt.settleAttempted = true;
      const settle = await facilitatorPost({
        facilitatorUrl, route: "/settle", paymentPayload, paymentRequirements,
        apiKey: process.env.FACILITATOR_API_KEY || undefined, timeoutMs,
      });
      attempt.settle = settle;
      // Record the verdict; settled evidence only for a settled
      // verdict with a real 64-hex hash. A refusal carrying a
      // transaction field settles nothing (fallback may run); an
      // unknown outcome may have landed (fallback must not).
      const verdict = facilitatorSettleVerdict(settle);
      attempt.settleOutcome = verdict.outcome;
      if (verdict.outcome === "settled" && /^[0-9a-f]{64}$/i.test(verdict.transaction)) {
        settledTx = verdict.transaction;
        attempt.txHash = settledTx;
        attempt.explorer = explorerTx(settledTx);
      } else if (verdict.outcome === "unknown") {
        facilitatorUnknown = true;
      }
      save();
      console.log(`settle -> HTTP ${settle.status} ${JSON.stringify(settle.body)}`);
    }
  } catch (e) {
    if (attempt.settleAttempted) facilitatorUnknown = true;
    attempt.transportError = sanitizeErrorText(e);
    save();
    console.log(`facilitator transport error: ${attempt.transportError} (recorded)`);
  }
  expect(`facilitator settled ${fromStroops(amountStroops)} XLM from fleet vault`,
    settledTx != null,
    settledTx ? `tx ${settledTx}`
      : facilitatorUnknown
        ? "settle outcome unknown; not falling back (reconcile before retrying)"
        : "falling back to merchant-direct settle");
}

// 3. Fallback only if the facilitator did not settle: merchant
//    submits the agent-signed auth entry directly (facilitator
//    settlement role), exactly as demo/native-x402-demo.js does.
if (!settledTx && !facilitatorUnknown) {
  failures--; // facilitator miss is recorded, not fatal if fallback settles
  const merchantKeypair = needSecret("TOLLGATE_MERCHANT_SECRET", process.env,
    "direct-settle fallback; see header of demo/fleet-native-demo.js");
  if (merchantKeypair.publicKey() !== MERCHANT) throw new Error("merchant key mismatch");
  const latest = await rpc.getLatestLedger();
  const { entry: authEntry } = buildNativeX402AuthEntry({
    vaultId: VAULT, tokenId: policy.token, to: MERCHANT, amountStroops,
    agentKeypair, signatureExpirationLedger: latest.sequence + 100,
  });
  const account = await rpc.getAccount(MERCHANT);
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: StellarSdk.Address.fromString(policy.token).toScAddress(),
      functionName: "transfer",
      args: [addr(VAULT), addr(MERCHANT), i128(amountStroops)],
    }));
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.invokeHostFunction({ func, auth: [authEntry] }))
    .setTimeout(120).build();
  const sim = await rpc.simulateTransaction(tx, undefined, "enforce");
  const prepared = demoSimAssemble(tx, sim,
    "compliant payment denied in simulation: ");
  // Shared submitAndConfirmTx: only SUCCESS/FAILED for the locally
  // computed envelope hash confirms — an RPC-returned foreign hash,
  // an unknown status, or a NOT_FOUND poll exhaustion must not set
  // settledTx or write settled-looking evidence. TRY_AGAIN_LATER /
  // send ERROR / unconfirmed throw named with the local hash.
  const r = await submitAndConfirmTx(prepared,
    { rpcImpl: rpc, signer: merchantKeypair, pollAttempts: 45 });
  settledTx = r.hash;
  evidence.steps.push({
    label: "merchant-direct settle (facilitator fallback)", payer: VAULT,
    payTo: MERCHANT, amountXlm: fromStroops(amountStroops),
    txHash: settledTx, txStatus: r.status, ledger: r.ledger,
    explorer: explorerTx(settledTx),
  });
  save();
  expect("merchant-direct settle landed", r.status === "SUCCESS",
    `tx ${settledTx} ledger ${r.ledger}`);
}

// 4. Accounting: exactly one compliant payment recorded on top of the
//    pre-payment snapshot; the simulated denials recorded nothing.
{
  const windowAfter = decodeWindowState(await readCall("window_state"));
  const balanceAfter = decodeSimAmount(await readCall("vault_balance"), "vault balance");
  const spentAfter = windowAfter.effective_spent;
  evidence.accountingAfter = {
    windowEffectiveSpentStroops: spentAfter.toString(),
    windowTxCount: windowAfter.tx_count,
    vaultBalanceStroops: balanceAfter.toString(),
  };
  save();
  expect("window spent grew by exactly the settled amount",
    spentAfter === windowBefore.effective_spent + amountStroops
      && windowAfter.tx_count === windowBefore.tx_count + 1,
    `spent ${fromStroops(spentAfter)} XLM, tx_count ${windowAfter.tx_count}`);
  expect("vault balance fell by exactly the settled amount",
    balanceAfter === balanceBefore - amountStroops,
    `${fromStroops(balanceAfter)} XLM`);
}

console.log(failures === 0
  ? "\nFleet native x402 evidence complete: demo/fleet-native-evidence.json"
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
