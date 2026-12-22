// Tollgate public API: the package root (`import { VaultClient,
// simulate, payViaFacilitator } from "tollgate"`). Curated re-exports
// of the integration surface — vault/owner clients and typed
// denials, the offline policy tooling (simulate/lint/diff/recommend),
// and the native-x402 / facilitator buyer path. CLI entry points
// (dashboard, MCP server, notify, ttl-keeper, report) are not library
// API and stay behind their npm scripts / deep src paths, which the
// exports map keeps working. Types: src/index.d.ts (drift-guarded
// by test/package-entry.test.js).
export {
  VaultClient, OwnerClient, DENY_REASONS, SOROBAN_RPC, rpc,
  invokeContract, submitAndConfirmTx, extractContractErrorCode, assertRpcUrl, rpcUrlFromEnv,
  rpcFromEnv, HORIZON_URL, assertHorizonUrl, horizonUrlFromEnv,
  horizonFromEnv, rotateAgent,
  setMerchantCap, getMerchantCap, approveSpend, rejectSpend,
  getPending, explorerTx, explorerContract,
  toStroops, fromStroops,
} from "./vault.js";
export { parseStroops, I128_MIN, I128_MAX } from "./amount.js";
export { simulate } from "./simulate.js";
export { checkIntent, withIntentGate, validateIntentPolicy } from "./intent.js";
export { lintPolicy, checkStrKey, fmtStroops } from "./lint.js";
export { diffPolicies } from "./diff.js";
export { recommendPolicy } from "./recommend.js";
export { buildNativeX402AuthEntry } from "./x402-auth.js";
export {
  buildFacilitatorPayment, validateFacilitatorUrl, facilitatorPost,
  payViaFacilitator, facilitatorVerifyAccepted, facilitatorSettleVerdict,
  ESTIMATED_LEDGER_SECONDS,
} from "./facilitator.js";
export { buildDeployPlan, renderDeployScript, runDeployPlan } from "./deploy-vault.js";
