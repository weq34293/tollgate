// Tollgate public API types (package root). Hand-written to match
// src/index.js; test/package-entry.test.js guards that every root
// export is declared here. Amounts are decimal strings in token
// units ("1.5") unless a name says Stroops (bigint base units).
import type { Keypair, rpc as Rpc, xdr } from "@stellar/stellar-sdk";

/** A typed policy denial: self-correct from code/message/fix. */
export interface Denied {
  errorCode?: number;
  code: string;
  message: string;
  fix?: string;
}

/** invokeContract / client call result. Denials never throw. */
export interface InvokeResult {
  ok: boolean;
  hash?: string;
  ledger?: number;
  returnValue?: xdr.ScVal;
  denied?: Denied;
}

export interface PendingRequest {
  id: number;
  to: string;
  amountStroops: bigint;
  amountXlm: string;
  requestedLedger: number;
  expiresLedger: number;
}

/** Decimal policy shape shared by simulate/lint/diff/recommend. */
export interface Policy {
  perTxCap: string | number;
  windowLimit: string | number;
  windowLedgers: number;
  maxTxsPerWindow?: number;
  approvalThreshold?: string | number;
  expiresLedger?: number;
  startLedger?: number;
  allowlist?: string[];
  merchantCaps?: Record<string, string | number>;
  balance?: string | number;
  revoked?: boolean;
  paused?: boolean;
  owner?: string;
  agent?: string;
  vault?: string;
  token?: string;
}

export interface TrafficItem {
  to: string;
  amount: string | number;
  ledger: number;
  kind?: "legit" | "attack";
  label?: string;
}

export interface Verdict extends TrafficItem {
  allowed: boolean;
  code?: string;
}

export declare const SOROBAN_RPC: string;
export declare const rpc: Rpc.Server;
export declare const DENY_REASONS: Record<
  number, { code: string; message: string; fix: string }>;
export declare const I128_MIN: bigint;
export declare const I128_MAX: bigint;
export declare const ESTIMATED_LEDGER_SECONDS: number;

/** Exact decimal -> stroops (throws on sub-stroop/junk input). */
export declare function toStroops(amount: string | number): bigint;
/** Stroops -> exact decimal string. */
export declare function fromStroops(stroops: bigint | number | string): string;
/** The shared exact amount parser (same rules as toStroops). */
export declare function parseStroops(amount: string | number): bigint;
/** Format stroops as a decimal string (lint/diff display form). */
export declare function fmtStroops(stroops: bigint | number | string): string;

/** Validate a bring-your-own-RPC endpoint: https anywhere, http
 *  only loopback, no userinfo/fragment; returns it trimmed.
 *  Errors name `label` and never echo the value (provider keys
 *  ride in the path/query). */
export declare function assertRpcUrl(rpcUrl: string, label?: string): string;

/** TOLLGATE_RPC_URL from env: trimmed URL, undefined when unset or
 *  empty; junk throws named, value never echoed. */
export declare function rpcUrlFromEnv(
  env?: Record<string, string | undefined>): string | undefined;

/** RPC server for TOLLGATE_RPC_URL (MCP + operate tools): unset
 *  keeps the public testnet default with rpcUrl null. */
export declare function rpcFromEnv(
  env?: Record<string, string | undefined>):
  { rpcImpl: Rpc.Server; rpcUrl: string | null };

/** Public testnet Horizon (default denial-history base). */
export declare const HORIZON_URL: string;

/** Validate a bring-your-own-Horizon endpoint: https anywhere,
 *  http only loopback, no userinfo/query/fragment; returns it
 *  trimmed with trailing slashes stripped. Errors name `label`
 *  and never echo the value. */
export declare function assertHorizonUrl(
  horizonUrl: string, label?: string): string;

/** TOLLGATE_HORIZON_URL from env: normalized URL, undefined when
 *  unset or empty; junk throws named, value never echoed. */
export declare function horizonUrlFromEnv(
  env?: Record<string, string | undefined>): string | undefined;

/** Horizon base for TOLLGATE_HORIZON_URL (dashboard/report denial
 *  history): unset keeps the public testnet default with
 *  horizonUrl null. */
export declare function horizonFromEnv(
  env?: Record<string, string | undefined>):
  { horizonUrl: string | null; horizonBase: string };

export declare function explorerTx(hash: string): string;
export declare function explorerContract(contractId: string): string;

/** Exact contract error code from diagnostic events, or null. */
export declare function extractContractErrorCode(
  diagnosticEvents: unknown[] | null | undefined,
  contractId?: string): number | null;

/** Simulate, sign, submit and confirm one contract call. Policy
 *  denials return {ok:false, denied}; submission ambiguity throws
 *  an Error carrying code/hash (TRY_AGAIN_LATER and TX_BAD_SEQ
 *  retryable, TX_UNCONFIRMED check-before-retrying). Same-signer
 *  invokes serialize in-process so parallel spends cannot build
 *  txs on the same account sequence; different signers run in
 *  parallel. Unknown/typo/identity keys, extra arguments, a
 *  non-C contractId, a junk signer/method/args, a zero/NaN poll
 *  budget and a non-function sleepImpl refuse named (rejected
 *  promise) before any RPC. */
export declare function invokeContract(opts: {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  signer: Keypair;
  rpcImpl?: unknown;
  sleepImpl?: (ms: number) => Promise<void>;
  pollAttempts?: number;
  pollIntervalMs?: number;
}): Promise<InvokeResult>;

/** Sign, submit and confirm an already-built envelope. Confirmation
 *  is only SUCCESS/FAILED for the locally computed hash; the RPC's
 *  returned hash is never polled or reported. TRY_AGAIN_LATER
 *  (retryable) / SEND_FAILED / TX_UNCONFIRMED throw carrying the
 *  local hash. Unknown/typo/identity keys, extra arguments, a
 *  junk tx/signer, a zero/NaN poll budget and a non-function
 *  sleepImpl refuse named before signing or sending; signer
 *  null/undefined submits a pre-signed envelope. */
export declare function submitAndConfirmTx(tx: {
  sign(signer: Keypair): void;
  hash(): Uint8Array;
}, opts?: {
  rpcImpl?: unknown;
  signer?: Keypair | null;
  pollAttempts?: number;
  pollIntervalMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<{
  hash: string;
  status: "SUCCESS" | "FAILED";
  ledger?: number;
  diagnosticEvents?: unknown;
  diagnosticEventsXdr?: unknown;
}>;

export declare class VaultClient {
  /** intentPolicy: owner-declared purposes (see IntentPolicy);
   *  when wired, spend entry points bind each payment to its
   *  declared intent before any RPC. Malformed policy throws.
   *  Unknown/typo/identity keys, extra arguments, a non-C
   *  contractId and a junk agentKeypair refuse named at
   *  construction instead of being silently ignored. */
  constructor(opts: {
    contractId: string;
    agentKeypair: Keypair;
    intentPolicy?: IntentPolicy;
    /** Own Soroban RPC endpoint (https; http loopback only)
     *  instead of the rate-limited public testnet RPC. */
    rpcUrl?: string;
    /** Prebuilt RPC server; mutually exclusive with rpcUrl. */
    rpcImpl?: unknown;
  });
  contractId: string;
  agentKeypair: Keypair;
  intentPolicy?: IntentPolicy;
  rpcUrl: string | null;
  rpcImpl: unknown;
  spend(opts: {
    to: string; amountXlm: string | number;
    intent?: { category: string; resourceUrl?: string };
  }): Promise<InvokeResult>;
  checkSpend(opts: {
    to: string; amountXlm: string | number;
    intent?: { category: string; resourceUrl?: string };
  }): Promise<InvokeResult>;
  requestSpend(opts: {
    to: string; amountXlm: string | number;
    intent?: { category: string; resourceUrl?: string };
  }): Promise<InvokeResult & { requestId?: number }>;
  getPending(): Promise<PendingRequest[]>;
}

export declare class OwnerClient {
  /** Unknown/typo/identity keys, extra arguments, a non-C
   *  contractId, a junk ownerKeypair and a non-function
   *  invokeImpl refuse named at construction. */
  constructor(opts: {
    contractId: string;
    ownerKeypair: Keypair;
    invokeImpl?: typeof invokeContract;
    /** Own RPC endpoint; mutually exclusive with invokeImpl
     *  (which replaces the whole submission path) and rpcImpl. */
    rpcUrl?: string;
    rpcImpl?: unknown;
  });
  contractId: string;
  ownerKeypair: Keypair;
  rpcUrl: string | null;
  rpcImpl: unknown;
  deposit(amountXlm: string | number): Promise<InvokeResult>;
  withdraw(amountXlm: string | number): Promise<InvokeResult>;
  setAllowlist(merchants: string[]): Promise<InvokeResult>;
  addMerchant(merchant: string): Promise<InvokeResult>;
  removeMerchant(merchant: string): Promise<InvokeResult>;
  updateLimits(opts: {
    perTxCapXlm: string | number;
    windowLimitXlm: string | number;
    maxTxsPerWindow: number;
    expiresLedger: number;
    approvalThresholdXlm: string | number;
  }): Promise<InvokeResult>;
  pause(): Promise<InvokeResult>;
  unpause(): Promise<InvokeResult>;
  revoke(): Promise<InvokeResult>;
  rotateAgent(newAgent: string): Promise<InvokeResult>;
  setMerchantCap(merchant: string, capXlm: string | number): Promise<InvokeResult>;
  approveSpend(id: number | bigint | string): Promise<InvokeResult>;
  rejectSpend(id: number | bigint | string): Promise<InvokeResult>;
  getPending(): Promise<PendingRequest[]>;
  /** Options tune the pass only: contractId/signerKeypair are the
   *  constructor's identity and refuse named if passed here. An
   *  explicit rpcImpl overrides the client's RPC for this call;
   *  rpcImpl:undefined keeps the client's. */
  checkTtl(opts?: {
    merchants?: string[];
    tokenContractId?: string | null;
    includeTokenBalance?: boolean;
    thresholdLedgers?: number;
    extendToLedgers?: number;
    rpcImpl?: unknown;
  }): Promise<unknown>;
  maintainTtl(opts?: {
    merchants?: string[];
    tokenContractId?: string | null;
    includeTokenBalance?: boolean;
    thresholdLedgers?: number;
    extendToLedgers?: number;
    rpcImpl?: unknown;
    maxRounds?: number;
    sleepImpl?: (ms: number) => Promise<void>;
  }): Promise<unknown>;
}

export declare function rotateAgent(opts: {
  contractId: string; ownerKeypair: Keypair; newAgent: string;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<InvokeResult>;
export declare function setMerchantCap(opts: {
  contractId: string; ownerKeypair: Keypair;
  merchant: string; capXlm: string | number;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<InvokeResult>;
export declare function getMerchantCap(opts: {
  contractId: string; merchant: string; sourceAccount: string;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<{ ok: true; capStroops: bigint; capXlm: string }>;
export declare function approveSpend(opts: {
  contractId: string; ownerKeypair: Keypair;
  id: number | bigint | string;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<InvokeResult>;
export declare function rejectSpend(opts: {
  contractId: string; ownerKeypair: Keypair;
  id: number | bigint | string;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<InvokeResult>;
export declare function getPending(opts: {
  contractId: string; sourceAccount: string;
  rpcUrl?: string; rpcImpl?: unknown;
}): Promise<PendingRequest[]>;

/** Offline policy backtest mirroring the contract's validate(). */
export declare function simulate(policy: Policy, traffic: TrafficItem[]): {
  verdicts: Verdict[];
  allowed: number;
  denied: number;
  byCode: Record<string, number>;
  totalSpentStroops: string;
  firstDenial: Verdict | null;
};

export interface LintFinding {
  severity: "error" | "warning";
  code: string;
  field: string;
  message: string;
  fix: string;
  onChainError?: number;
}

export declare function lintPolicy(
  policy: Policy, opts?: { currentLedger?: number | null }): {
  ok: boolean;
  errors: number;
  warnings: number;
  findings: LintFinding[];
  summary: {
    perTxCapStroops: string | null;
    windowLimitStroops: string | null;
    effectiveWindowCeilingStroops: string | null;
    allowlistSize: number;
  };
};

/** StrKey validation: {kind} on success, {error, kind?} otherwise. */
export declare function checkStrKey(value: unknown):
  { kind: string; error?: undefined } |
  { error: string; kind?: string; version?: string };

export declare function diffPolicies(
  oldPolicy: Policy, newPolicy: Policy): {
  ok: boolean;
  errors: string[];
  changes: Array<{
    field: string;
    direction: "weakening" | "tightening" | "neutral";
    detail: string;
    score?: number;
    needsReview?: boolean;
  }>;
  ceiling: {
    oldStroops: string; newStroops: string;
    oldXlm: string; newXlm: string;
    ratio: number | null; perLedgerRatio: number | null;
  } | null;
  verdict: {
    level: string;
    safeWithoutReview: boolean;
    weakening: number;
    tightening: number;
    neutral: number;
    worst: unknown;
    summary: string;
  };
};

export declare function recommendPolicy(
  traffic: TrafficItem[],
  options?: {
    windowLedgers?: number;
    maxAttackLoss?: string | number;
    attackWeight?: number;
    approvalFriction?: number;
    countWeight?: number;
    maxTxsPerWindow?: number;
    baselinePolicy?: Policy;
    startLedger?: number;
    expiresLedger?: number;
    owner?: string;
    agent?: string;
    vault?: string;
    token?: string;
  }): { policy: Policy; report: Record<string, unknown> };

export interface FacilitatorPaymentOpts {
  vaultId: string;
  tokenId: string;
  payTo: string;
  amountStroops: bigint;
  agentKeypair: Keypair;
  currentLedger: number;
  maxTimeoutSeconds?: number;
  network?: string;
  resource?: { url: string; description: string; mimeType: string };
  credentialsVersion?: 1 | 2;
}

/** Unknown/typo/identity keys, extra arguments, non-object
 *  shapes, throwing getters, junk addresses/amount/keypair/
 *  nonce/passphrase refuse named (values never echoed) before
 *  construction or signing; the signature must verify against
 *  the agent key. */
export declare function buildNativeX402AuthEntry(opts: {
  vaultId: string;
  tokenId: string;
  to: string;
  amountStroops: bigint;
  agentKeypair: Keypair;
  signatureExpirationLedger: number;
  nonce?: bigint;
  networkPassphrase?: string;
  credentialsVersion?: 1 | 2;
}): { entry: unknown; entryXdrBase64: string; payloadHashHex: string };

/** Unknown/typo/identity keys, extra arguments, non-object
 *  shapes, throwing getters, junk addresses/amount/keypair/
 *  resource refuse named (values never echoed, seed-shaped
 *  resource text never embedded) before signing. */
export declare function buildFacilitatorPayment(
  opts: FacilitatorPaymentOpts): {
  paymentPayload: Record<string, unknown>;
  paymentRequirements: Record<string, unknown>;
  signatureExpirationLedger: number;
};

/** Throws named unless https (http only on loopback); control
 *  characters / a seed in the URL and extra arguments refuse. */
export declare function validateFacilitatorUrl(facilitatorUrl: string): string;

/** Unknown/typo keys (api_key would send unauthenticated),
 *  extra arguments, junk apiKey/timeoutMs/fetchImpl and
 *  non-serializable or seed-carrying payload/requirements
 *  refuse named before any network call; junk response shapes
 *  refuse named, transport errors propagate unchanged. */
export declare function facilitatorPost(opts: {
  facilitatorUrl: string;
  route: string;
  paymentPayload: Record<string, unknown>;
  paymentRequirements: Record<string, unknown>;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ status: number; body: unknown }>;

/** /verify verdict: accepted only on 2xx + body.isValid === true;
 *  an error-status body carrying isValid:true never authorizes settle. */
export declare function facilitatorVerifyAccepted(
  resp: { status: number; body: unknown } | null | undefined): boolean;

/** /settle verdict: "settled" only on 2xx + success === true + a
 *  non-empty transaction string; "refused" only on 2xx +
 *  success === false; everything else "unknown" (reconcile first). */
export declare function facilitatorSettleVerdict(
  resp: { status: number; body: unknown } | null | undefined):
  { outcome: "settled"; transaction: string }
  | { outcome: "refused" } | { outcome: "unknown" };

/** Unknown/typo keys (chek would skip the policy gate), extra
 *  arguments and every junk entry shape refuse named before the
 *  policy check or any network call; the payment is snapshotted
 *  so check() gates the exact payee/amount signed.
 *  One-call buyer path: policy preflight -> /verify -> policy
 *  re-check -> /settle. outcomeUnknown means reconcile before
 *  retrying (a blind retry can double-pay). */
export declare function payViaFacilitator(opts: {
  payment: FacilitatorPaymentOpts;
  check?: (p: { to: string; amountStroops: bigint }) =>
    Promise<{ ok: boolean; denied?: Denied }>;
  facilitatorUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Owner-declared purposes; when wired, intent is checked before
   *  the policy preflight and any facilitator call (stage "intent",
   *  typed INTENT_* denial). Malformed policy throws named. */
  intentPolicy?: IntentPolicy;
  /** Agent-declared purpose; resourceUrl defaults to
   *  payment.resource.url. Intent without intentPolicy throws. */
  intent?: { category: string; resourceUrl?: string };
}): Promise<{
  ok: boolean;
  stage: "intent" | "preflight" | "verify" | "pre-settle" | "settle" | "settled";
  denied?: Denied;
  reason?: string;
  outcomeUnknown?: boolean;
  transaction?: string;
  signatureExpirationLedger?: number;
  verify?: unknown;
  settle?: unknown;
}>;

/** Policy JSON -> exact stellar CLI deploy sequence (lint-gated,
 *  fail-closed on missing owner/agent/token/source and on
 *  simulate-only fields). Unknown/typo/identity keys in policy or
 *  opts, extra arguments, non-object shapes and throwing getters
 *  refuse named (values never echoed) before any plan exists;
 *  render/run likewise validate the whole plan before rendering
 *  or running any step. Dry-run rendering + injectable runner. */
export declare function buildDeployPlan(
  policy: Policy,
  opts: {
    token?: string; source: string; network?: string; wasm?: string;
    fund?: string | number; currentLedger?: number | null;
  }): {
  commands: Array<{ label: string; argv: string[] }>;
  warnings: LintFinding[];
  network: string;
};
export declare function renderDeployScript(plan: {
  commands: Array<{ label: string; argv: string[] }>;
  warnings: LintFinding[];
}): string;
export declare function runDeployPlan(
  plan: { commands: Array<{ label: string; argv: string[] }> },
  runner: (argv: string[]) => Promise<string>):
  Promise<{ vaultId: string }>;

/** Deterministic intent binding (owner-declared purpose per
 *  merchant: category, optional resource hosts and per-intent
 *  ceiling). Off-chain preflight, not semantic/LLM review; the
 *  contract remains the money enforcement. */
export interface IntentPolicy {
  merchants: Record<string, {
    category: string;
    maxAmount?: string | number;
    hosts?: string[];
  }>;
  requireIntent?: boolean;
}
export type IntentVerdict =
  | { ok: true }
  | { ok: false; denied: { code: string; message: string; fix: string } };
/** Throws named on a malformed owner policy; returns it unchanged.
 *  Wire-time validation for VaultClient / payViaFacilitator. */
export declare function validateIntentPolicy(
  intentPolicy: IntentPolicy): IntentPolicy;
export declare function checkIntent(
  intentPolicy: IntentPolicy,
  payment: {
    to: string;
    /** XLM decimal — exactly one of amount / amountStroops. */
    amount?: string | number;
    /** Exact BigInt stroops (the facilitator path's unit). */
    amountStroops?: bigint;
    intent?: { category: string; resourceUrl?: string };
  }): IntentVerdict;
export declare function withIntentGate<T>(
  gate: (to: string, amount: string | number) => Promise<T>,
  intentPolicy: IntentPolicy,
): (to: string, amount: string | number,
    intent?: { category: string; resourceUrl?: string }) =>
  Promise<T | IntentVerdict>;
