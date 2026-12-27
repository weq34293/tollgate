// Third-party facilitator acceptance check for the native x402 vault
// payer (docs/NATIVE-X402.md, gap 1).
//
// Builds ONE compliant exact payment (default 0.5 XLM, payer = the
// live native-x402 vault, payTo = its allowlisted merchant) with the
// hand-built client in src/facilitator.js — no @x402/* packages —
// then POSTs it to a real facilitator's /verify and, only on the
// shared verdict (2xx + isValid === true; an error-status body
// carrying isValid:true never authorizes a settle), to /settle.
// The settle verdict is recorded too, and explorer evidence is
// minted only for a settled verdict with a real 64-hex tx hash.
// A rejection is
// recorded verbatim: a measured "no" from a facilitator is evidence
// too, and docs must not claim acceptance that did not happen.
//
// Env:
//   TOLLGATE_AGENT_SECRET   agent secret (stellar keys secret tollgate-agent)
//   FACILITATOR_URL         e.g. https://x402.org/facilitator
//                           or https://channels.openzeppelin.com/x402/testnet
//   FACILITATOR_API_KEY     optional Bearer key (never written to disk)
//   FACILITATOR_NAME        label for the evidence file
//   AMOUNT_STROOPS          optional, default 5000000 (0.5 XLM)
//   TIMEOUT_MS              optional, default 120000 (measured: both
//                           public facilitators' backend routes hang
//                           >30s from some egresses; run in background)
//   MAX_TIMEOUT_SECONDS     optional, default 600 (auth-entry window;
//                           must outlive a slow verify + settle pair)
//
// Evidence (ids, responses, tx hashes — no secrets) is appended to
// demo/facilitator-evidence.json after every step.
import { readTextFileBounded } from "../src/safe-read.js";
import { rpcFromEnv, explorerTx, fromStroops } from "../src/vault.js";
import {
  buildFacilitatorPayment, facilitatorPost,
  facilitatorVerifyAccepted, facilitatorSettleVerdict,
} from "../src/facilitator.js";
import { guardNoArgs } from "../src/no-args.js";
import { appendFileNoFollow, assertWriteTargetNoFollow, writeFileNoFollow } from "../src/safe-write.js";
import { sanitizeErrorText, guardJsonTree } from "../src/lint.js";
import {
  envBigInt, envInt, needEnv, needSecret,
  parseDemoJson, validateFacilitatorDeployment, validateFacilitatorEvidence,
} from "../src/demo-env.js";

guardNoArgs("usage: node demo/facilitator-demo.js  (no arguments; env: TOLLGATE_AGENT_SECRET, FACILITATOR_URL, optional TOLLGATE_RPC_URL own RPC provider — running it settles a real testnet payment via the facilitator)");

// Own RPC provider (TOLLGATE_RPC_URL), validated eagerly before
// any secret/network/spend: junk refuses named, unset keeps the
// public testnet default exactly.
const { rpcImpl: rpc } = rpcFromEnv(process.env);
// Validate numerics before touching the secret: a bad AMOUNT_STROOPS
// must not be masked by (or settle as) the wrong amount.
const amountStroops = envBigInt("AMOUNT_STROOPS", 5000000n);
const timeoutMs = envInt("TIMEOUT_MS", 120000);
const maxTimeoutSeconds = envInt("MAX_TIMEOUT_SECONDS", 600);
// Deployment + evidence files are validated (shape, StrKey kinds,
// testnet label, evidence vault matches this deployment) before any
// secret is read, any network call, or any spend: a merchant field
// holding a contract id would otherwise settle to the wrong payee,
// and another vault's evidence file must not collect this vault's
// attempts under its label.
const deployment = validateFacilitatorDeployment(parseDemoJson(
  readTextFileBounded(new URL("./native-x402-deployment.json", import.meta.url), "demo/native-x402-deployment.json", { parentMustNotBeSymlink: true }),
  "demo/native-x402-deployment.json"));
const evidenceUrl = new URL("./facilitator-evidence.json", import.meta.url);
let evidence;
try {
  evidence = validateFacilitatorEvidence(parseDemoJson(
    readTextFileBounded(evidenceUrl, "demo/facilitator-evidence.json", { parentMustNotBeSymlink: true }),
    "demo/facilitator-evidence.json"), deployment);
} catch (e) {
  // Only a genuinely absent evidence file starts fresh; a symlinked
  // (even dangling) or broken one refuses named above.
  if (e?.code !== "ENOENT") throw e;
  evidence = { network: "testnet", vault: deployment.contractId, attempts: [] };
}
// Preflight the fixed evidence target (and the operator-set checkpoint
// log, if any) before the secret is read: a symlinked evidence file or
// demo/ dir refuses named up front instead of collecting the payment
// first and corrupting the link target after (see src/safe-write.js).
assertWriteTargetNoFollow(evidenceUrl, "demo/facilitator-evidence.json",
  { parentMustNotBeSymlink: true });
// Pin the checkpoint log's parent identity at preflight: its parent
// may legitimately be a symlink, so only the pinned identity can tell
// a later parent swap from the legitimate link at append time.
const checkpointParentId = process.env.CHECKPOINT_LOG
  ? assertWriteTargetNoFollow(process.env.CHECKPOINT_LOG, "CHECKPOINT_LOG")
  : null;
const agentKeypair = needSecret("TOLLGATE_AGENT_SECRET", process.env,
  "see header of demo/facilitator-demo.js");
if (agentKeypair.publicKey() !== deployment.agent) {
  throw new Error("agent key does not match the native-x402 deployment agent");
}
const facilitatorUrl = needEnv("FACILITATOR_URL", process.env,
  "see header of demo/facilitator-demo.js");
const apiKey = process.env.FACILITATOR_API_KEY || undefined;

// Guard the whole evidence tree at write time: nested
// attempt/step/policy literals are plain nodes toJSON
// pollution would hijack in the evidence file (2026-12-27).
const save = () => writeFileNoFollow(evidenceUrl,
  JSON.stringify(guardJsonTree(evidence), null, 2) + "\n",
  "demo/facilitator-evidence.json", { parentMustNotBeSymlink: true });
// Optional append-only checkpoint log (CHECKPOINT_LOG=/path): intent is
// appended BEFORE each request and the raw response right after it
// returns, so a client-process death cannot lose a facilitator answer.
const checkpoint = (line) => {
  if (process.env.CHECKPOINT_LOG) {
    // No-follow append: checkpoint lines must never land in a
    // symlinked target (e.g. a shell rc) via a planted link.
    appendFileNoFollow(process.env.CHECKPOINT_LOG,
      `- ${new Date().toISOString()} ${line}\n`, "CHECKPOINT_LOG",
      checkpointParentId ? { expectParentId: checkpointParentId } : {});
  }
};

const latest = await rpc.getLatestLedger();
const { paymentPayload, paymentRequirements, signatureExpirationLedger } =
  buildFacilitatorPayment({
    vaultId: deployment.contractId,
    tokenId: deployment.token,
    payTo: deployment.merchant,
    amountStroops,
    agentKeypair,
    currentLedger: latest.sequence,
    maxTimeoutSeconds,
  });

const attempt = {
  facilitator: process.env.FACILITATOR_NAME ?? facilitatorUrl,
  facilitatorUrl,
  at: new Date().toISOString(),
  payer: deployment.contractId,
  payTo: deployment.merchant,
  asset: deployment.token,
  amountStroops: amountStroops.toString(),
  currentLedger: latest.sequence,
  signatureExpirationLedger,
  credentials: "legacy Address, BytesN<64> signature",
  timeoutMs,
  maxTimeoutSeconds,
};
evidence.attempts.push(attempt);
save();
console.log(
  `facilitator ${attempt.facilitator}: verify ${fromStroops(amountStroops)} XLM exact, payer ${attempt.payer}`,
);
checkpoint(
  `INTENT verify facilitator=${facilitatorUrl} payer=${attempt.payer} payTo=${attempt.payTo} amountStroops=${attempt.amountStroops} ledger=${attempt.currentLedger} sigExp=${attempt.signatureExpirationLedger} timeoutMs=${timeoutMs} maxTimeoutSeconds=${maxTimeoutSeconds}`,
);

let verify;
try {
  verify = await facilitatorPost({
    facilitatorUrl,
    route: "/verify",
    paymentPayload,
    paymentRequirements,
    apiKey,
    timeoutMs,
  });
} catch (e) {
  attempt.verifyError = sanitizeErrorText(e);
  save();
  checkpoint(`VERIFY-ERROR ${attempt.verifyError}`);
  console.log(`verify transport error: ${attempt.verifyError} (recorded)`);
  process.exit(2);
}
attempt.verify = verify;
save();
checkpoint(`VERIFY-RESP HTTP ${verify.status} ${JSON.stringify(verify.body)}`);
console.log(`verify -> HTTP ${verify.status} ${JSON.stringify(verify.body)}`);

// Same verdict discipline as payViaFacilitator: an error-status
// response carrying isValid:true must not authorize a settle.
if (facilitatorVerifyAccepted(verify)) {
  checkpoint(`INTENT settle facilitator=${facilitatorUrl} amountStroops=${attempt.amountStroops}`);
  let settle;
  try {
    settle = await facilitatorPost({
      facilitatorUrl,
      route: "/settle",
      paymentPayload,
      paymentRequirements,
      apiKey,
      timeoutMs,
    });
  } catch (e) {
    attempt.settleError = sanitizeErrorText(e);
    save();
    checkpoint(`SETTLE-ERROR ${attempt.settleError}`);
    console.log(`settle transport error: ${attempt.settleError} (recorded)`);
    process.exit(3);
  }
  attempt.settle = settle;
  // Record the verdict, and mint explorer evidence only for a
  // settled verdict carrying a real 64-hex tx hash: a refusal or an
  // unknown outcome must never read as settled in the evidence file.
  const verdict = facilitatorSettleVerdict(settle);
  attempt.settleOutcome = verdict.outcome;
  if (verdict.outcome === "settled" && /^[0-9a-f]{64}$/i.test(verdict.transaction)) {
    attempt.explorer = explorerTx(verdict.transaction);
  }
  save();
  checkpoint(`SETTLE-RESP HTTP ${settle.status} ${JSON.stringify(settle.body)}`);
  console.log(`settle -> HTTP ${settle.status} ${JSON.stringify(settle.body)}`);
} else {
  console.log(`verify not accepted (HTTP ${verify.status}); settle not attempted (recorded verbatim above)`);
}
console.log("evidence appended to demo/facilitator-evidence.json");
