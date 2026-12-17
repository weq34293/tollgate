// Tollgate as an MCP server: the agent-native surface for the policy
// vault. An MCP client (Claude Code, Cursor, any agent runtime) gets
// five tools — simulate a policy offline, dry-run a spend against the
// live contract, spend, queue a large spend for owner approval, and
// read the pending queue. Every denial comes back as the same typed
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
// tollgate_simulate needs neither and works fully offline.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient } from "./vault.js";
import { simulate } from "./simulate.js";

// outputSchema + structuredContent (MCP spec): structured clients get
// machine-readable answers; the text block carries the same JSON for
// clients that do not. A policy denial is a tool-execution error
// (isError) with structured {ok:false, denied:{errorCode,code,
// message,fix}} so the calling agent self-corrects.
const DENIED_SCHEMA = {
  type: "object",
  required: ["errorCode", "code", "message", "fix"],
  properties: {
    errorCode: { type: "number" }, code: { type: "string" },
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
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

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
      required: ["policy", "traffic"],
      properties: {
        policy: {
          type: "object",
          required: ["perTxCap", "windowLimit", "windowLedgers", "allowlist"],
          properties: {
            perTxCap: { type: "string", description: "max per payment, XLM decimal" },
            windowLimit: { type: "string", description: "rolling-window budget, XLM decimal" },
            windowLedgers: { type: "number", description: "window length in ledgers (~17280/day)" },
            maxTxsPerWindow: { type: "number" },
            allowlist: { type: "array", items: { type: "string" } },
            merchantCaps: { type: "object", description: "address -> sub-budget XLM" },
            approvalThreshold: { type: "string", description: "above this, APPROVAL_REQUIRED" },
            expiresLedger: { type: "number" },
            agent: { type: "string" }, owner: { type: "string" },
            vault: { type: "string" }, token: { type: "string" },
          },
        },
        traffic: {
          type: "array",
          items: {
            type: "object",
            required: ["to", "amount", "ledger"],
            properties: {
              to: { type: "string" },
              amount: { type: "string", description: "XLM decimal" },
              ledger: { type: "number" },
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
      "{errorCode, code, message, fix}. Call before tollgate_spend when " +
      "unsure the policy allows it.",
    annotations: readOnly,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: {
      type: "object",
      required: ["to", "amountXlm"],
      properties: {
        to: { type: "string", description: "merchant address (G…)" },
        amountXlm: { type: "string", description: "XLM decimal, max 7 decimals" },
      },
    },
  },
  {
    name: "tollgate_spend",
    description:
      "Spend from the policy vault. The Soroban contract checks the " +
      "owner's policy before any token moves; a denial is a normal " +
      "structured answer {ok:false, denied:{code,message,fix}}, never " +
      "an exception. APPROVAL_REQUIRED means: call tollgate_request_spend.",
    annotations: writes,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: {
      type: "object",
      required: ["to", "amountXlm"],
      properties: {
        to: { type: "string", description: "merchant address (G…)" },
        amountXlm: { type: "string", description: "XLM decimal, max 7 decimals" },
      },
    },
  },
  {
    name: "tollgate_request_spend",
    description:
      "Queue a spend above the approval threshold for the owner's " +
      "on-chain approve_spend. Validates everything except the " +
      "threshold up front; filing reserves no budget — approval " +
      "re-validates at decision time. Returns requestId on success.",
    annotations: writes,
    outputSchema: SPEND_RESULT_SCHEMA,
    inputSchema: {
      type: "object",
      required: ["to", "amountXlm"],
      properties: {
        to: { type: "string", description: "merchant address (G…)" },
        amountXlm: { type: "string", description: "XLM decimal, max 7 decimals" },
      },
    },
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
    inputSchema: { type: "object", properties: {} },
  },
];

const text = (obj, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
  structuredContent: obj,
  ...(isError ? { isError: true } : {}),
});

// A typed policy denial is a business error the agent can act on.
const result = (obj) => text(obj, obj?.ok === false && !!obj?.denied);

// JSON-safe copy: BigInt stroops become strings.
const jsonSafe = (v) =>
  JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));

export function vaultFromEnv(env = process.env) {
  const contractId = env.TOLLGATE_VAULT;
  const secret = env.TOLLGATE_AGENT_SECRET;
  const publicKey = env.TOLLGATE_AGENT_PUBLIC;
  if (!contractId || (!secret && !publicKey)) {
    throw new Error(
      "set TOLLGATE_VAULT (policy-vault contract id) and " +
      "TOLLGATE_AGENT_SECRET (agent secret key), or " +
      "TOLLGATE_AGENT_PUBLIC for read-only check/pending — " +
      "tollgate_simulate works without them");
  }
  const vault = new VaultClient({
    contractId,
    agentKeypair: secret
      ? StellarSdk.Keypair.fromSecret(secret)
      : StellarSdk.Keypair.fromPublicKey(publicKey),
  });
  // Read-only mode: check_spend/pending only simulate, so a public
  // key suffices — judges can probe the live vault with no secret.
  vault.readOnly = !secret;
  return vault;
}

export async function callTool(name, args = {}, deps = {}) {
  const getVault = deps.getVault ?? (() => vaultFromEnv(deps.env));
  try {
    switch (name) {
      case "tollgate_simulate":
        return text(jsonSafe(simulate(args.policy, args.traffic)));
      case "tollgate_check_spend":
        return result(jsonSafe(await getVault().checkSpend(args)));
      case "tollgate_spend":
      case "tollgate_request_spend": {
        const vault = getVault();
        if (vault.readOnly) {
          return text({ error:
            "read-only mode (TOLLGATE_AGENT_PUBLIC): set " +
            "TOLLGATE_AGENT_SECRET to spend or queue a request" }, true);
        }
        return result(jsonSafe(name === "tollgate_spend"
          ? await vault.spend(args)
          : await vault.requestSpend(args)));
      }
      case "tollgate_pending":
        return text({ pending: jsonSafe(await getVault().getPending()) });
      default:
        return text({ error: `unknown tool: ${name}` }, true);
    }
  } catch (e) {
    // Config/validation/network errors are tool errors, not crashes:
    // the calling agent gets the message and can react.
    return text({ error: String(e?.message ?? e) }, true);
  }
}

/** One JSON-RPC message -> response object, or null for notifications. */
export async function handleMessage(msg, deps = {}) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null,
             error: { code: -32600, message: "invalid request" } };
  }
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "tollgate", version: "1.0.0" },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      return reply(await callTool(msg.params?.name, msg.params?.arguments ?? {}, deps));
    default:
      if (msg.id === undefined) return null;
      return { jsonrpc: "2.0", id: msg.id,
               error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

export function serveStdio(deps = {}) {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: null,
        error: { code: -32700, message: "parse error" },
      }) + "\n");
      return;
    }
    const res = await handleMessage(msg, deps);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serveStdio();
}
