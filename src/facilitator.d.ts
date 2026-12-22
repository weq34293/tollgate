// tollgate/facilitator — declarations live in index.d.ts (single source).
export {
  ESTIMATED_LEDGER_SECONDS, buildFacilitatorPayment, facilitatorPost,
  payViaFacilitator, facilitatorVerifyAccepted, facilitatorSettleVerdict,
  validateFacilitatorUrl,
} from "./index.js";
export type { FacilitatorPaymentOpts, IntentPolicy, IntentVerdict }
  from "./index.js";
