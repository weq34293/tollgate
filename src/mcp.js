#!/usr/bin/env node
// Tollgate as an MCP server: the agent-native surface for the policy
// vault. An MCP client (Claude Code, Cursor, any agent runtime) gets
// eight tools — lint a policy offline, diff a policy change
// offline (how much each guard loosened), simulate it offline,
// recommend a policy from
// labelled traffic offline, dry-run a spend against the live
// contract, spend, queue a large spend for owner approval, and read
// the pending queue. Every denial comes back as the same typed
// {code, message, fix} the contract returns, so the calling agent can
// self-correct (split, reroute, queue, stop) instead of guessing.
//
// Zero dependencies: newline-delimited JSON-RPC 2.0 over stdio, the
// MCP stdio transport. Config via env:
//   TOLLGATE_VAULT          policy-vault contract id (C…)
//   TOLLGATE_AGENT_SECRET   agent secret key (S…); can only call
//                           spend/request_spend on that vault — the
//                           contract holds the money and the policy
//   TOLLGATE_AGENT_PUBLIC   agent public key (G…) instead of the
//                           secret: read-only check/pending against
//                           the live vault, no secret anywhere
//   TOLLGATE_INTENT_POLICY  optional owner-declared intent policy as
//                           JSON (src/intent.js shape): spend tools
//                           then require intent {category,
//                           resourceUrl?} per payment and deny a
//                           mismatch typed INTENT_* before any RPC.
//                           Owner env, never an agent argument —
//                           the agent declares intent, it does not
//                           get to declare the policy. Malformed
//                           JSON/policy refuses startup, named: a
//                           guard the owner meant to wire must not
//                           silently vanish.
//   TOLLGATE_RPC_URL        optional own Soroban RPC endpoint
//                           (https; http only loopback) instead of
//                           the rate-limited public testnet RPC.
//                           Validated eagerly, named, value never
//                           echoed (provider keys ride in the
//                           path/query); a junk/plaintext value
//                           refuses startup instead of silently
//                           spending through the public endpoint.
// tollgate_lint, tollgate_diff, tollgate_simulate and
// tollgate_recommend need
// neither and work
// fully offline.
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, rpcUrlFromEnv } from "./vault.js";
import { simulate } from "./simulate.js";
import { recommendPolicy } from "./recommend.js";
import { guardNoArgs } from "./no-args.js";
import { lintPolicy, sanitizeErrorText, checkStrKey, jsonSafeValue, echoArg, shadowPollution, guardJsonTree, guardFrozenTree } from "./lint.js";
import { diffPolicies } from "./diff.js";
import { validateIntentPolicy } from "./intent.js";

// outputSchema + structuredContent (MCP spec): structured clients get
// machine-readable answers; the text block carries the same JSON for
// clients that do not. A policy denial is a tool-execution error
// (isError) with structured {ok:false, denied:{errorCode,code,
// message,fix}} so the calling agent self-corrects.
const DENIED_SCHEMA = {
  type: "object",
  // errorCode is NOT required: contract denials carry the contract's
  // error number, off-chain INTENT_* denials have none — inventing
  // one would be a number strict clients validate against a lie.
  required: ["code", "message", "fix"],
  properties: {
    errorCode: { type: "number",
      description: "contract error number; absent on INTENT_* denials" },
    code: { type: "string" },
    message: { type: "string" }, fix: { type: "string" },
  },
};
const SPEND_RESULT_SCHEMA = {
  type: "object",
  required: ["ok"],
  properties: {
    ok: { type: "boolean" },
    hash: { type: "string", description: "tx hash when ok" },
    ledger: { type: "number" },
    requestId: { type: "number", description: "approval queue id (request_spend)" },
    denied: DENIED_SCHEMA,
    error: { type: "string" },
  },
};
// recommendPolicy emits policy amounts as a number when that
// round-trips exactly, else an exact decimal string (1 stroop), so
// the output schema says number|string rather than pretending.
const amountOut = { type: ["number", "string"], description: "XLM decimal" };
const POLICY_OUT_SCHEMA = {
  type: "object",
  required: ["perTxCap", "windowLimit", "windowLedgers", "allowlist"],
  properties: {
    perTxCap: amountOut, windowLimit: amountOut,
    windowLedgers: { type: "number" },
    maxTxsPerWindow: { type: "number" },
    approvalThreshold: amountOut,
    allowlist: { type: "array", items: { type: "string" } },
    merchantCaps: { type: "object", additionalProperties: amountOut },
    startLedger: { type: "number" }, expiresLedger: { type: "number" },
    owner: { type: "string" }, agent: { type: "string" },
    vault: { type: "string" }, token: { type: "string" },
  },
};
const METRICS_SCHEMA = {
  legitAllowed: { type: "number" }, legitDenied: { type: "number" },
  legitApprovalQueued: { type: "number" }, legitTotal: { type: "number" },
  legitAllowedAmount: { type: "number", description: "XLM" },
  legitApprovalQueuedAmount: { type: "number", description: "XLM" },
  legitPassRate: { type: "number" },
  attackAllowed: { type: "number" }, attackDenied: { type: "number" },
  attackApprovalQueued: { type: "number" }, attackTotal: { type: "number" },
  attackAllowedAmount: { type: "number", description: "XLM the attack lands" },
  score: { type: "number" },
};
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

// One policy input shape for simulate/lint/diff/baselinePolicy,
// declaring every field any of them consumes (simulate's
// balance/revoked/paused/startLedger were implemented but
// undiscoverable from the schema agents code against).
// additionalProperties:false everywhere below + the callTool
// validator: an unknown field is rejected named, never ignored —
// a typo'd approvalThreshold/maxAttackLoss/currentLedger used to
// silently not apply while the tool answered as if it had.
const POLICY_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["perTxCap", "windowLimit", "windowLedgers", "allowlist"],
  properties: {
    perTxCap: { type: "string", description: "max per payment, XLM decimal" },
    windowLimit: { type: "string", description: "rolling-window budget, XLM decimal" },
    windowLedgers: { type: "number", description: "window length in ledgers (~17280/day)" },
    maxTxsPerWindow: { type: "number", description: "velocity limit; 0 = none" },
    allowlist: { type: "array", items: { type: "string" } },
    merchantCaps: { type: "object", description: "address -> sub-budget XLM" },
    approvalThreshold: { type: "string", description: "above this, APPROVAL_REQUIRED" },
    startLedger: { type: "number", description: "window anchor (vault-creation ledger)" },
    expiresLedger: { type: "number" },
    balance: { type: "string", description: "vault balance, XLM decimal" },
    revoked: { type: "boolean" }, paused: { type: "boolean" },
    agent: { type: "string" }, owner: { type: "string" },
    vault: { type: "string" }, token: { type: "string" },
  },
};
const SPEND_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["to", "amountXlm"],
  properties: {
    to: { type: "string", description: "merchant address (G…)" },
    amountXlm: { type: "string", description: "XLM decimal, max 7 decimals" },
    intent: {
      type: "object",
      additionalProperties: false,
      required: ["category"],
      description:
        "declared purpose of this payment, bound against the " +
        "owner's TOLLGATE_INTENT_POLICY before any RPC; required " +
        "when that policy is wired (INTENT_MISSING otherwise), " +
        "rejected named when it is not",
      properties: {
        category: { type: "string",
          description: "purpose category the owner declared for this merchant" },
        resourceUrl: { type: "string",
          description: "https resource being bought; host checked when the owner declared hosts" },
      },
    },
  },
};

export const TOOLS = [
  {
    name: "tollgate_simulate",
    description:
      "Offline backtest: replay payment traffic against a spending policy " +
      "(per-tx cap, rolling-window budget, merchant allowlist + sub-budgets, " +
      "velocity, approval threshold) with the contract's exact check order. " +
      "No keys, no network. Use before funding a vault to answer " +
      "'what is the most this agent can lose?'",
    annotations: readOnly,
    outputSchema: {
      type: "object",
      required: ["allowed", "denied", "byCode", "totalSpentStroops", "verdicts"],
      properties: {
        allowed: { type: "number" }, denied: { type: "number" },
        byCode: { type: "object", additionalProperties: { type: "number" } },
        totalSpentStroops: { type: "string" },
        verdicts: { type: "array", items: { type: "object" } },
        firstDenial: { type: ["object", "null"] },
      },
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["policy", "traffic"],
      properties: {
        policy: POLICY_INPUT_SCHEMA,
        traffic: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["to", "amount", "ledger"],
            properties: {
              to: { type: "string" },
              amount: { type: "string", description: "XLM decimal" },
              ledger: { type: "number" },
              kind: { type: "string", enum: ["legit", "attack"],
                description: "label only; ignored by simulate" },
              label: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "tollgate_check_spend",
    description:
      "Dry-run a spend against the live policy vault (check_spend " +
      "simulation, no money moves). Returns {ok:true} or a typed denial " +
      "{errorCode, code, message, fix}. When the owner wired " +
      "TOLLGATE_INTENT_POLICY, pass intent {category, resourceUrl?}: " +
      "a purpose mismatch denies typed INTENT_* before any RPC. " +
      "Call before tollgate_spend when unsure the policy allows it.",
    annotations: readOnly,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: SPEND_INPUT_SCHEMA,
  },
  {
    name: "tollgate_spend",
    description:
      "Spend from the policy vault. The Soroban contract checks the " +
      "owner's policy before any token moves; a denial is a normal " +
      "structured answer {ok:false, denied:{code,message,fix}}, never " +
      "an exception. APPROVAL_REQUIRED means: call tollgate_request_spend. " +
      "With TOLLGATE_INTENT_POLICY wired, intent {category, " +
      "resourceUrl?} is required and bound before any RPC.",
    annotations: writes,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: SPEND_INPUT_SCHEMA,
  },
  {
    name: "tollgate_request_spend",
    description:
      "Queue a spend above the approval threshold for the owner's " +
      "on-chain approve_spend. Validates everything except the " +
      "threshold up front; filing reserves no budget — approval " +
      "re-validates at decision time. Returns requestId on success. " +
      "With TOLLGATE_INTENT_POLICY wired, intent {category, " +
      "resourceUrl?} is required and bound before any RPC.",
    annotations: writes,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: SPEND_INPUT_SCHEMA,
  },
  {
    name: "tollgate_pending",
    description:
      "Read this vault's pending owner-approval queue " +
      "[{id, to, amountXlm, requestedLedger, expiresLedger}], oldest first.",
    annotations: readOnly,
    outputSchema: {
      type: "object",
      required: ["pending"],
      properties: {
        pending: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "to", "amountXlm", "requestedLedger", "expiresLedger"],
            properties: {
              id: { type: "number" }, to: { type: "string" },
              amountStroops: { type: "string" }, amountXlm: { type: "string" },
              requestedLedger: { type: "number" },
              expiresLedger: { type: "number" },
            },
          },
        },
      },
    },
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "tollgate_recommend",
    description:
      "Offline policy recommender: derive a vault policy from labelled " +
      "traffic (kind legit|attack; no kind = legit) instead of " +
      "hand-tuning caps. Searches candidate per-tx caps, window limits, " +
      "approval thresholds and merchant sub-budgets, scoring each with " +
      "the contract's exact check order; attack-only merchants are " +
      "never allowlisted. Returns {policy, report} — policy feeds " +
      "tollgate_simulate directly. No keys, no network. Use before " +
      "funding a vault to answer 'what policy should this agent get?'",
    annotations: readOnly,
    outputSchema: {
      type: "object",
      required: ["policy", "report"],
      properties: {
        policy: POLICY_OUT_SCHEMA,
        report: {
          type: "object",
          required: ["legitAllowed", "legitTotal", "attackAllowedAmount",
                     "score", "candidatesEvaluated", "allowlist",
                     "excludedMerchants", "attackOnlyMerchants",
                     "lockdown", "notes"],
          properties: {
            ...METRICS_SCHEMA,
            candidatesEvaluated: { type: "number" },
            candidateCounts: { type: "object",
              additionalProperties: { type: "number" } },
            allowlist: { type: "array", items: { type: "string" } },
            excludedMerchants: { type: "array", items: { type: "string" } },
            attackOnlyMerchants: { type: "array", items: { type: "string" } },
            lockdown: { type: "boolean" },
            maxAttackLoss: { type: ["number", "null"], description: "XLM" },
            weights: {
              type: "object",
              properties: {
                attackWeight: { type: "number" },
                approvalFriction: { type: "number" },
                countWeight: { type: "number" },
              },
            },
            baseline: {
              type: ["object", "null"],
              properties: {
                policy: POLICY_OUT_SCHEMA, ...METRICS_SCHEMA,
                feasible: { type: "boolean" },
                eligible: { type: "boolean" },
              },
            },
            notes: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["traffic"],
      properties: {
        traffic: {
          type: "array",
          description: "labelled payments; kind omitted = legit",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["to", "amount", "ledger"],
            properties: {
              to: { type: "string" },
              amount: { type: "string", description: "XLM decimal" },
              ledger: { type: "number" },
              kind: { type: "string", enum: ["legit", "attack"] },
              label: { type: "string" },
            },
          },
        },
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            windowLedgers: { type: "number",
              description: "rolling-window length in ledgers (default 17280)" },
            maxAttackLoss: { type: "string",
              description: "hard cap on attack amount allowed, XLM decimal" },
            attackWeight: { type: "number",
              description: "penalty per XLM stolen (default 2)" },
            approvalFriction: { type: "number",
              description: "discount on queued legit amount, 0..1 (default 0.1)" },
            countWeight: { type: "number",
              description: "bonus per legit payment allowed (default 0.01)" },
            maxTxsPerWindow: { type: "number",
              description: "velocity limit; 0 disables (default: max legit count per window)" },
            baselinePolicy: { ...POLICY_INPUT_SCHEMA,
              required: ["perTxCap", "windowLimit"],
              description: "hand-tuned policy to beat / compare against" },
            startLedger: { type: "number" },
            expiresLedger: { type: "number" },
            owner: { type: "string" }, agent: { type: "string" },
            vault: { type: "string" }, token: { type: "string" },
          },
        },
      },
    },
  },
  {
    name: "tollgate_lint",
    description:
      "Offline policy linter: check a vault policy before deploying or " +
      "funding it. Errors mirror the contract's construction/setter " +
      "rejections (#10/#12/#13); warnings flag guards that can never " +
      "fire (approval threshold >= per-tx cap, merchant sub-budget >= " +
      "window limit), an empty-allowlist brick, and a window budget " +
      "unreachable under the velocity limit, naming the real effective " +
      "ceiling. No keys, no network. Run before tollgate_simulate.",
    annotations: readOnly,
    outputSchema: {
      type: "object",
      required: ["ok", "errors", "warnings", "findings", "summary"],
      properties: {
        ok: { type: "boolean", description: "no errors (warnings allowed)" },
        errors: { type: "number" }, warnings: { type: "number" },
        findings: { type: "array", items: { type: "object" } },
        summary: { type: "object" },
      },
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["policy"],
      properties: {
        policy: POLICY_INPUT_SCHEMA,
        currentLedger: { type: "number",
          description: "enables already-expired / expiry-soon checks" },
      },
    },
  },
  {
    name: "tollgate_diff",
    description:
      "Offline policy diff: compare the current vault policy with a " +
      "proposed one before applying it. Every change is labelled " +
      "weakening / tightening / neutral (limits raised, allowlist " +
      "additions, approval tier raised, removed or made dead, expiry " +
      "extended or removed, owner/agent identity change), the " +
      "effective window ceiling change is quantified old -> new with " +
      "its ratio, and the verdict names the worst weakening. " +
      "Malformed input fails closed (ok:false), never a clean diff. " +
      "No keys, no network. Run before applying any policy change.",
    annotations: readOnly,
    outputSchema: {
      type: "object",
      required: ["ok", "errors", "changes", "verdict"],
      properties: {
        ok: { type: "boolean", description: "both policies valid and diff trustworthy" },
        errors: { type: "array", items: { type: "string" } },
        changes: { type: "array", items: { type: "object" } },
        ceiling: { type: ["object", "null"] },
        verdict: { type: "object" },
      },
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["oldPolicy", "newPolicy"],
      properties: {
        oldPolicy: { ...POLICY_INPUT_SCHEMA,
          description: "current policy, same shape as tollgate_lint policy" },
        newPolicy: { ...POLICY_INPUT_SCHEMA,
          description: "proposed policy, same shape as tollgate_lint policy" },
      },
    },
  },
];
// Static schema tree (2026-12-27 probe): the export is guarded
// against pre-existing/later Object.prototype.toJSON pollution
// but stays caller-mutable — an existing consumer sorts a
// schema's required array in place, and freezing the export
// broke it. Validation and tools/list therefore read a private
// guard+frozen clone: a caller push/rename/inputSchema rewrite
// of the export cannot retarget later tools/list bytes or the
// tools/call name validation (find/some).
guardJsonTree(TOOLS);
const TOOLS_INTERNAL = guardFrozenTree(structuredClone(TOOLS));

// Every answer rides jsonSafeValue (2026-12-26 probe): bare
// JSON.stringify over an injected vault's result ran evil
// toJSON/getters and echoed seed/credentialed-URL fields to the
// MCP client, circular/deep results degraded to an unnamed
// error, and an unknown tool name echoed a seed verbatim.
// Data-descriptor walk only; honest results byte-identical.
const text = (obj, isError = false) => {
  const safe = jsonSafeValue(obj);
  return guardJsonTree({
    content: [{ type: "text", text: JSON.stringify(safe, null, 2) }],
    structuredContent: safe,
    ...(isError ? { isError: true } : {}),
  });
};

// Generic failures (bad args, missing config, network) carry NO
// structuredContent: {error} alone would violate every tool's
// outputSchema required fields, and strict MCP clients validate
// structuredContent against that schema and choke on the answer
// meant to help the agent self-correct. The text block still
// carries the same {error} JSON. Typed denials and lint/diff
// ok:false results DO conform to their schemas, so they keep
// structuredContent (see result() and the lint/diff branches).
const errorText = (message) => guardJsonTree({
  content: [{ type: "text",
    text: JSON.stringify(jsonSafeValue({ error: message }), null, 2) }],
  isError: true,
});

// A typed policy denial is a business error the agent can act on.
// obj is the jsonSafeValue copy (plain data, accessor slots are
// placeholders), so ok cannot flip here — but a non-boolean ok
// (accessor placeholder, missing) must read as an error, never
// as success (2026-12-26 probe). Honest ok:true/false unchanged.
const result = (obj) => text(obj, obj?.ok !== true);

// JSON-safe copy: BigInt stroops become strings, evil
// toJSON/getters never run, seed/URL strings redact.
const jsonSafe = (v) => jsonSafeValue(v);

// Owner intent policy from env, parsed and validated eagerly:
// malformed JSON or a malformed policy throws named here (startup
// and every vault construction), never a silently disabled guard.
// Empty-means-unset, like the other vars. Returns undefined when
// unset — no policy, old behavior exactly.
export function intentPolicyFromEnv(env = process.env) {
  const raw = env.TOLLGATE_INTENT_POLICY?.trim() || null;
  if (!raw) return undefined;
  let policy;
  try { policy = JSON.parse(raw); } catch {
    // No parse-error detail: V8's message excerpts the input, and
    // the value may be a pasted secret.
    throw new Error(
      "TOLLGATE_INTENT_POLICY is not valid JSON (value not echoed)");
  }
  try { validateIntentPolicy(policy); } catch (e) {
    throw new Error(`TOLLGATE_INTENT_POLICY: ${sanitizeErrorText(e)}`);
  }
  return policy;
}

// Own RPC endpoint from env (rpcUrlFromEnv in vault.js, shared
// with the operate tools): validated eagerly like the intent
// policy, named TOLLGATE_RPC_URL, value never echoed.
export { rpcUrlFromEnv };

export function vaultFromEnv(env = process.env) {
  // Validated first: a malformed guard config is named as such even
  // when the vault config is also incomplete.
  const intentPolicy = intentPolicyFromEnv(env);
  const rpcUrl = rpcUrlFromEnv(env);
  // Trimmed, empty-means-unset: a copy-pasted " C… " or a
  // comma-separated list (the notify/ttl-keeper shape) used to be
  // accepted verbatim and only blew up deep inside the SDK on the
  // first tool call, with nothing naming the variable.
  const contractId = env.TOLLGATE_VAULT?.trim() || null;
  const secret = env.TOLLGATE_AGENT_SECRET?.trim() || null;
  const publicKey = env.TOLLGATE_AGENT_PUBLIC?.trim() || null;
  if (!contractId || (!secret && !publicKey)) {
    throw new Error(
      "set TOLLGATE_VAULT (policy-vault contract id) and " +
      "TOLLGATE_AGENT_SECRET (agent secret key), or " +
      "TOLLGATE_AGENT_PUBLIC for read-only check/pending — " +
      "tollgate_lint, tollgate_diff, tollgate_simulate and tollgate_recommend work without them");
  }
  if (checkStrKey(contractId).kind !== "contract") {
    throw new Error(
      "TOLLGATE_VAULT must be one C… contract id " +
      "(comma-separated lists are notify/ttl-keeper syntax, not MCP)");
  }
  let agentKeypair;
  try {
    agentKeypair = secret
      ? StellarSdk.Keypair.fromSecret(secret)
      : StellarSdk.Keypair.fromPublicKey(publicKey);
  } catch {
    throw new Error(secret
      ? "TOLLGATE_AGENT_SECRET is not a valid Stellar secret key (value not echoed)"
      : "TOLLGATE_AGENT_PUBLIC is not a valid Stellar public key");
  }
  // Both set but naming different agents: the secret used to win
  // silently, flipping an intended read-only deployment (public
  // key configured on purpose) into write mode under a stale
  // secret left in the environment. Refuse instead of guessing
  // which identity the operator meant.
  if (secret && publicKey && agentKeypair.publicKey() !== publicKey) {
    throw new Error(
      "TOLLGATE_AGENT_PUBLIC does not match TOLLGATE_AGENT_SECRET; " +
      "unset one — public-only is read-only, secret is write mode");
  }
  const vault = new VaultClient({ contractId, agentKeypair, intentPolicy, rpcUrl });
  // Read-only mode: check_spend/pending only simulate, so a public
  // key suffices — judges can probe the live vault with no secret.
  vault.readOnly = !secret;
  return vault;
}


// Schema-driven argument check, run before env/vault access so a
// malformed call is named as such instead of being masked by
// server config. Unknown keys anywhere the schema forbids them
// (top level, policy, traffic item, options, baselinePolicy) are
// rejected with a did-you-mean: silently ignoring one is how a
// typo'd guard (approvalThreshold, maxAttackLoss, currentLedger)
// answered as if it had applied. Map-shaped objects (merchantCaps)
// carry no properties and are left to the domain validators.
const editDistance = (a, b) => {
  // Only distance <=3 is ever used (did-you-mean filter), and
  // edit distance is at least the length difference: a huge
  // unknown key against short schema names returns the >3
  // sentinel instead of building a key-length matrix per
  // schema field (2026-12-26 probe: 200k-char key).
  if (Math.abs(a.length - b.length) > 3) return 4;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};
function checkKnownFields(schema, value, path, toolName) {
  if (!schema || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) =>
      checkKnownFields(schema.items, v, `${path}[${i}]`, toolName));
    return;
  }
  if (schema.additionalProperties === false && schema.properties) {
    for (const key of Object.keys(value)) {
      if (key in schema.properties) continue;
      const near = Object.keys(schema.properties)
        .map((k) => [editDistance(key, k), k])
        .filter(([dist]) => dist <= 3)
        .sort((a, b) => a[0] - b[0])[0]?.[1];
      throw new Error(
        `unknown ${path ? "field" : "argument"} "${echoArg(key)}"` +
        (path ? ` in ${path}` : ` for ${toolName}`) +
        (near ? ` — did you mean "${near}"?` : "") +
        " Unknown fields are rejected, never ignored: a typo'd" +
        " guard would silently not apply.");
    }
  }
  for (const [key, sub] of Object.entries(schema.properties ?? {}))
    if (key in value)
      checkKnownFields(sub, value[key],
        path ? `${path}.${key}` : key, toolName);
}
function validateArgs(name, args) {
  const tool = TOOLS_INTERNAL.find((t) => t.name === name);
  if (!tool) return; // unknown tool: handled by the switch default
  checkKnownFields(tool.inputSchema, args, "", name);
  // Required top-level arguments, named before any env/vault
  // access. tollgate_diff is exempt: its contract is a structured
  // ok:false result for malformed sides, not a thrown error.
  if (name !== "tollgate_diff")
    for (const key of tool.inputSchema.required ?? [])
      if (args[key] == null)
        throw new Error(`${key} is required for ${name}`);
  // Intent shape: structural problems are named errors here;
  // semantic ones (missing/mismatched category, host, ceiling) stay
  // typed INTENT_* denials from checkIntent. Unknown intent fields
  // were already rejected above via the schema. intent:null reads
  // as "not declared", matching checkIntent.
  const intent = args.intent;
  if (intent != null &&
      tool.inputSchema.properties?.intent) {
    if (typeof intent !== "object" || Array.isArray(intent))
      throw new Error(
        `intent must be an object {category, resourceUrl?} for ${name}`);
    for (const key of ["category", "resourceUrl"]) {
      const v = intent[key];
      if (v != null && typeof v !== "string")
        throw new Error(`intent.${key} must be a string for ${name}`);
    }
  }
}

// Deep single-read snapshot of tool arguments (2026-12-26
// probe): validateArgs/checkKnownFields read args, then the
// switch and the vault re-read them, so a direct-feed flip
// getter showed the unknown-field guard a clean policy and
// lint a typo'd guard, and showed intent validation one
// category and the vault a seed. JSON-RPC-parsed args are plain
// data and snapshot byte-identical; a getter runs once and its
// value is what validates and executes. Cycles/depth past any
// schema refuse named instead of recursing bare.
function snapshotArgs(value, depth = 0, seen = new WeakSet(),
    budget = { left: 50_000 }) {
  if (value === null || typeof value !== "object") return value;
  if (depth > 100 || seen.has(value))
    throw new Error("tool arguments must be JSON-shaped " +
      "(no cycles, nesting at most 100); value not echoed");
  seen.add(value);
  try {
    // Width budget (2026-12-26 ownKeys probe): giant-width
    // objects copied whole and a sparse huge array index-walked
    // before any schema check. Length charged before the loop
    // it bounds; honest tool args are orders below this.
    if (Array.isArray(value)) {
      if ((budget.left -= value.length) < 0)
        throw new Error("tool arguments must be JSON-shaped " +
          "(at most 50000 fields/elements); value not echoed");
      const out = [];
      out.length = value.length;
      for (let i = 0; i < value.length; i++)
        if (i in value)
          out[i] = snapshotArgs(value[i], depth + 1, seen, budget);
      return shadowPollution(out);
    }
    const keys = Object.keys(value);
    if ((budget.left -= keys.length) < 0)
      throw new Error("tool arguments must be JSON-shaped " +
        "(at most 50000 fields/elements); value not echoed");
    const out = {};
    for (const key of keys)
      Object.defineProperty(out, key, { enumerable: true,
        writable: true, configurable: true,
        value: snapshotArgs(value[key], depth + 1, seen, budget) });
    // Absent args read absent under Object.prototype
    // pollution, never a polluted policy (lint.js).
    return shadowPollution(out);
  } catch (e) {
    if (e?.message?.startsWith("tool arguments must be JSON-shaped"))
      throw e;
    throw new Error("tool arguments must be readable; value not echoed");
  } finally {
    seen.delete(value);
  }
}

export async function callTool(name, args = {}, deps = {}) {
  const getVault = deps.getVault ?? (() => vaultFromEnv(deps.env));
  try {
    args = snapshotArgs(args);
    validateArgs(name, args);
    switch (name) {
      case "tollgate_diff":
        return text(jsonSafe(diffPolicies(args.oldPolicy, args.newPolicy)));
      case "tollgate_lint":
        return text(jsonSafe(lintPolicy(args.policy,
          { currentLedger: args.currentLedger ?? null })));
      case "tollgate_simulate":
        return text(jsonSafe(simulate(args.policy, args.traffic)));
      case "tollgate_recommend": {
        if (args.options != null
            && (typeof args.options !== "object" || Array.isArray(args.options)))
          throw new Error("options must be an object");
        return text(jsonSafe(recommendPolicy(args.traffic, args.options ?? {})));
      }
      case "tollgate_check_spend":
      case "tollgate_spend":
      case "tollgate_request_spend": {
        const vault = getVault();
        if (name !== "tollgate_check_spend" && vault.readOnly) {
          return errorText(
            "read-only mode (TOLLGATE_AGENT_PUBLIC): set " +
            "TOLLGATE_AGENT_SECRET to spend or queue a request");
        }
        // Declared intent with no policy wired (VaultClient throws
        // the same refusal; naming the env var here is the fix an
        // MCP operator can actually apply). The vault is not called.
        if (args.intent != null && vault.intentPolicy === undefined) {
          return errorText(
            "intent declared but no intent policy wired: set " +
            "TOLLGATE_INTENT_POLICY (owner-declared purposes as " +
            "JSON) in the server env or drop intent — refusing to " +
            "silently ignore a declared guard");
        }
        return result(jsonSafe(name === "tollgate_check_spend"
          ? await vault.checkSpend(args)
          : name === "tollgate_spend"
            ? await vault.spend(args)
            : await vault.requestSpend(args)));
      }
      case "tollgate_pending":
        return text({ pending: jsonSafe(await getVault().getPending()) });
      default:
        return errorText(`unknown tool: ${name}`);
    }
  } catch (e) {
    // Config/validation/network errors are tool errors, not crashes:
    // the calling agent gets the message and can react.
    return errorText(sanitizeErrorText(e));
  }
}

// Protocol versions this server actually implements, newest first.
// initialize echoes the client's version only when supported;
// otherwise it answers with the newest supported one and the
// client decides whether to proceed (MCP lifecycle spec) — blindly
// echoing an unknown version would claim support we do not have.
export const SUPPORTED_PROTOCOL_VERSIONS = guardFrozenTree(
  ["2025-06-18", "2025-03-26", "2024-11-05"]);

const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isValidId = (id) => typeof id === "string" || typeof id === "number";
const rpcError = (id, code, message) =>
  guardJsonTree({ jsonrpc: "2.0", id, error: { code, message } });

/** One JSON-RPC message -> response object, or null for notifications.
 *  A batch array -> array of responses (notifications omitted), or
 *  null when every item was a notification. */
export async function handleMessage(msg, deps = {}) {
  if (Array.isArray(msg)) {
    if (msg.length === 0) return rpcError(null, -32600, "invalid request");
    const replies = [];
    for (const item of msg) {
      const res = await handleMessage(item, deps);
      if (res) replies.push(res);
    }
    return replies.length ? shadowPollution(replies) : null;
  }
  // Envelope fields read once (2026-12-26 probe): params.name
  // flipped check_spend -> spend between the known-tool check
  // and callTool. JSON-RPC-parsed messages are plain data; this
  // seals the direct-feed handleMessage surface.
  const msgId = msg?.id, msgMethod = msg?.method, msgParams = msg?.params;
  if (!isPlainObject(msg) || msg.jsonrpc !== "2.0"
      || typeof msgMethod !== "string") {
    return rpcError(isValidId(msgId) ? msgId : null,
      -32600, "invalid request");
  }
  // No id = notification: never reply, and never execute — a
  // notification-shaped tools/call must not move money silently.
  if (msgId === undefined) return null;
  if (!isValidId(msgId)) return rpcError(null, -32600, "invalid request");
  const reply = (result) =>
    shadowPollution({ jsonrpc: "2.0", id: msgId, result });
  switch (msgMethod) {
    case "initialize": {
      const requested = msgParams?.protocolVersion;
      return reply(guardJsonTree({
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "tollgate", version: "1.0.0" },
      }));
    }
    case "ping":
      return reply(shadowPollution({}));
    case "tools/list":
      return reply(shadowPollution({ tools: TOOLS_INTERNAL }));
    case "tools/call": {
      // Structural problems are protocol errors (-32602); domain
      // problems inside a well-formed call stay isError results.
      const params = msgParams;
      const toolName = params?.name, toolArgs = params?.arguments;
      if (!isPlainObject(params) || typeof toolName !== "string"
          || (toolArgs !== undefined
              && !isPlainObject(toolArgs))) {
        return rpcError(msgId, -32602,
          "invalid params: tools/call needs {name, arguments?}");
      }
      if (!TOOLS_INTERNAL.some((t) => t.name === toolName)) {
        return rpcError(msgId, -32602, `unknown tool: ${toolName}`);
      }
      return reply(await callTool(toolName, toolArgs ?? {}, deps));
    }
    default:
      return rpcError(msgId, -32601, `method not found: ${msgMethod}`);
  }
}

export function serveStdio(deps = {}, input = process.stdin,
                           output = process.stdout) {
  const rl = createInterface({ input });
  // Serialize: pipelined requests run in arrival order, so a slow
  // spend cannot be overtaken by the next call racing the same
  // vault policy/nonce state. Responses keep request order too.
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch {
        output.write(JSON.stringify(
          rpcError(null, -32700, "parse error")) + "\n");
        return;
      }
      try {
        const res = await handleMessage(msg, deps);
        if (res) output.write(JSON.stringify(res) + "\n");
      } catch (e) {
        output.write(JSON.stringify(rpcError(
          isValidId(msg?.id) ? msg.id : null, -32603,
          `internal error: ${sanitizeErrorText(e)}`)) + "\n");
      }
    });
  });
  return rl;
}

// Main guard must survive npm's bin symlink: installed as the
// tollgate-mcp bin, argv[1] is node_modules/.bin/tollgate-mcp (a
// symlink) while import.meta.url is the real src/mcp.js — comparing
// the raw paths would exit 0 silently and the MCP client would see
// a dead server. Compare realpaths; a vanished argv[1] is not main.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (isMain) {
  guardNoArgs("usage: tollgate-mcp  (no arguments; MCP stdio server, " +
    "env: TOLLGATE_VAULT + TOLLGATE_AGENT_SECRET or " +
    "TOLLGATE_AGENT_PUBLIC for read-only; optional " +
    "TOLLGATE_INTENT_POLICY JSON binds spend intent; optional " +
    "TOLLGATE_RPC_URL own https RPC endpoint)");
  // Fail fast at startup: a malformed intent policy refuses to
  // serve at all instead of silently running unguarded.
  intentPolicyFromEnv(process.env);
  rpcUrlFromEnv(process.env);
  serveStdio();
}
