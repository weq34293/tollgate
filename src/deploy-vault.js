// Deploy YOUR policy: policy JSON -> policy vault, in one sequence.
//
// The offline tooling all speaks the same policy JSON (lint checks
// it, diff previews changes to it, recommend searches for a good
// one, simulate backtests it) — but until now the only deploy paths
// were demo shell scripts with hardcoded policies, generated
// identities, friendbot funding and demo spends (deploy-testnet.sh
// even revokes the vault at the end). An owner who had linted their
// own policy still had to hand-translate it into constructor stroops
// and three follow-up invokes, in the right order (set_allowlist
// replacement clears dropped merchants' caps, so caps go after).
//
// buildDeployPlan is pure and offline: it lints first and fails
// closed on any lint error, on missing owner/agent/token/source,
// and on simulate()-only fields (balance/revoked/paused/startLedger
// are what-if state, not constructor inputs — dropping them
// silently would deploy a different policy than the one backtested;
// `vault` cannot be known before deploy). The plan is the exact
// stellar CLI argv sequence: deploy (constructor) -> set_allowlist
// -> set_merchant_cap per sub-budget -> optional deposit.
//
// The CLI is dry-run by default: it prints a copy-pasteable script
// (VAULT=$(stellar contract deploy ...), then invokes against
// "$VAULT") and touches nothing. --execute runs the same argv via
// execFile (no shell), substitutes the deployed contract id, and
// stops at the first failure naming the step and the vault id, so
// a half-configured vault is never reported as deployed. The
// --source identity must be the owner's: the constructor requires
// owner auth (owner.require_auth), which also stops anyone
// deploying a vault naming a victim as owner. A secret seed as
// --source is refused — it would land in shell history / argv.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseStroops } from "./amount.js";
import { lintPolicy, checkStrKey, echoArg, termSafe, sanitizeErrorText } from "./lint.js";

export const DEFAULT_WASM =
  "contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm";
const VAULT_PLACEHOLDER = "__VAULT__";
const SIMULATE_ONLY = ["balance", "revoked", "paused", "startLedger", "vault"];

/**
 * policy: the lint/simulate shape, with owner + agent set.
 * opts: { token (or policy.token), source (owner's stellar identity
 * name), network = "testnet", wasm = DEFAULT_WASM, fund (decimal,
 * optional initial deposit), currentLedger (enables lint's expiry
 * check) }.
 * Returns { commands: [{label, argv}], warnings, network }.
 * Throws (named) on anything that would deploy the wrong policy.
 */
export function buildDeployPlan(policy, opts = {}) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("policy must be an object");
  for (const field of SIMULATE_ONLY)
    if (policy[field] != null)
      throw new Error(
        `policy.${field} is simulate() what-if state, not a deploy ` +
        `input; remove it so the deployed policy is the one you linted`);
  const token = opts.token ?? policy.token;
  const { source, network = "testnet", wasm = DEFAULT_WASM, fund } = opts;
  if (!policy.owner)
    throw new Error("policy.owner is missing: set the owner account (G...) in the policy JSON");
  if (!policy.agent)
    throw new Error("policy.agent is missing: set the agent account (G...) in the policy JSON");
  if (!token)
    throw new Error("token is missing: pass --token <C...> (the vault's policy token contract) or set policy.token");
  if (!source)
    throw new Error("source is missing: pass --source <identity> naming the owner's stellar CLI identity (the constructor requires owner auth)");
  if (checkStrKey(source).kind === "secret" || /^S[A-Z2-7]{55}$/.test(source))
    throw new Error("source looks like a secret seed (S...): pass the owner's stellar identity name instead, never a secret on the command line");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source))
    throw new Error(`source ${sanitizeErrorText(echoArg(JSON.stringify(source)))} is not a stellar identity name`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network))
    throw new Error(`network ${sanitizeErrorText(echoArg(JSON.stringify(network)))} is not a stellar network name`);

  const lint = lintPolicy({ ...policy, token },
    { currentLedger: opts.currentLedger ?? null });
  if (!lint.ok) {
    const errs = lint.findings.filter((f) => f.severity === "error")
      .map((f) => `${f.code} (${f.field}): ${f.message}`).join("\n  ");
    throw new Error(`policy does not lint clean; not deploying:\n  ${errs}`);
  }
  const stroops = (v) => parseStroops(v ?? 0).toString();
  const invoke = (label, method, args) => ({
    label,
    argv: ["stellar", "contract", "invoke", "--id", VAULT_PLACEHOLDER,
      "--network", network, "--source", source, "--", method, ...args],
  });
  const commands = [{
    label: "deploy",
    argv: ["stellar", "contract", "deploy", "--wasm", wasm,
      "--source", source, "--network", network, "--",
      "--owner", policy.owner, "--agent", policy.agent,
      "--token", token,
      "--per_tx_cap", stroops(policy.perTxCap),
      "--window_limit", stroops(policy.windowLimit),
      "--window_ledgers", String(policy.windowLedgers),
      "--max_txs_per_window", String(policy.maxTxsPerWindow ?? 0),
      "--expires_ledger", String(policy.expiresLedger ?? 0),
      "--approval_threshold", stroops(policy.approvalThreshold)],
  }];
  const allowlist = [...new Set(policy.allowlist ?? [])];
  if (allowlist.length)
    commands.push(invoke("set_allowlist", "set_allowlist",
      ["--merchants", JSON.stringify(allowlist)]));
  // Caps after allowlist (replacement clears dropped merchants'
  // caps); cap 0 means "no sub-budget", already true on a fresh
  // vault, so it needs no invoke.
  for (const [merchant, cap] of Object.entries(policy.merchantCaps ?? {}))
    if (parseStroops(cap) > 0n)
      commands.push(invoke("set_merchant_cap", "set_merchant_cap",
        ["--merchant", merchant, "--cap", stroops(cap)]));
  if (fund != null) {
    if (parseStroops(fund) <= 0n)
      throw new Error(`fund ${sanitizeErrorText(echoArg(JSON.stringify(fund)))} must be positive (omit --fund to deploy unfunded)`);
    commands.push(invoke("deposit", "deposit",
      ["--amount", stroops(fund)]));
  }
  return {
    commands, network,
    warnings: lint.findings.filter((f) => f.severity === "warning"),
  };
}

const shellQuote = (a) =>
  a === VAULT_PLACEHOLDER ? '"$VAULT"'
  : /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a
  : `'${a.replaceAll("'", `'\\''`)}'`;

/** The plan as a copy-pasteable shell script (dry-run output). */
export function renderDeployScript(plan) {
  const lines = [
    "# Tollgate deploy plan (dry-run: nothing was executed).",
    "# --source must be the owner's identity (constructor requires",
    "# owner auth). Build the wasm first if missing:",
    "#   bash scripts/setup-toolchain.sh && (cd contracts/policy-vault && stellar contract build)",
    ...plan.warnings.map((w) => `# WARNING ${w.code} (${w.field}): ${w.message}`),
  ];
  for (const { label, argv } of plan.commands) {
    const rendered = argv.map(shellQuote).join(" ");
    lines.push(label === "deploy" ? `VAULT=$(${rendered})` : rendered);
    if (label === "deploy") lines.push('echo "vault=$VAULT"');
  }
  return lines.join("\n") + "\n";
}

/**
 * Execute a plan through runner(argv) -> stdout string. Substitutes
 * the deployed contract id into every later command; stops at the
 * first failure with an error naming the step and the vault id (a
 * deployed-but-unconfigured vault must never read as success).
 */
export async function runDeployPlan(plan, runner) {
  let vaultId = null;
  for (const { label, argv } of plan.commands) {
    const real = argv.map((a) => a === VAULT_PLACEHOLDER ? vaultId : a);
    let out;
    try { out = await runner(real); }
    catch (e) {
      throw new Error(vaultId
        ? `deploy step ${label} failed for vault ${vaultId} ` +
          `(vault exists but is NOT fully configured; fix and run ` +
          `the remaining steps from the dry-run script): ${sanitizeErrorText(e)}`
        : `deploy step ${label} failed before a vault id was ` +
          `returned: ${sanitizeErrorText(e)}`);
    }
    if (label === "deploy") {
      vaultId = String(out).match(/\bC[A-Z2-7]{55}\b/)?.[0] ?? null;
      if (!vaultId || checkStrKey(vaultId).kind !== "contract")
        throw new Error(
          `deploy step returned no contract id in its output: ${sanitizeErrorText(String(out))}`);
    }
  }
  return { vaultId };
}

const USAGE = `usage: node src/deploy-vault.js <policy.json> --token <C...> --source <owner-identity>
         [--network testnet] [--wasm <path>] [--fund <amount>]
         [--current-ledger <n>] [--dry-run | --execute]

Deploys YOUR linted policy JSON as a policy vault (deploy ->
set_allowlist -> set_merchant_cap -> optional deposit).
Dry-run by default: prints the exact stellar CLI script, executes
nothing. --execute runs it (needs the stellar CLI, the built wasm,
and --source naming the owner's identity; the constructor requires
owner auth). policy.json needs owner + agent set; see
examples/policy.json.`;

export function parseDeployArgs(argv) {
  const out = { file: null, execute: false };
  const value = (flag, i) => {
    if (argv[i + 1] == null) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") out.execute = true;
    else if (a === "--dry-run") out.execute = false;
    else if (a === "--token") out.token = value(a, i++);
    else if (a === "--source") out.source = value(a, i++);
    else if (a === "--network") out.network = value(a, i++);
    else if (a === "--wasm") out.wasm = value(a, i++);
    else if (a === "--fund") out.fund = value(a, i++);
    else if (a === "--current-ledger") {
      const raw = value(a, i++);
      if (!/^\d+$/.test(raw))
        throw new Error("--current-ledger needs a ledger number");
      out.currentLedger = Number(raw);
    } else if (a.startsWith("--")) throw new Error(`unknown argument ${echoArg(a)}\n${USAGE}`);
    else if (out.file == null) out.file = a;
    else throw new Error(`unexpected argument ${echoArg(a)}\n${USAGE}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return null;
  }
  const args = parseDeployArgs(argv);
  if (!args.file) throw new Error(`policy file is missing\n${USAGE}`);
  let raw;
  try { raw = readFileSync(args.file, "utf8"); }
  catch (e) { throw new Error(sanitizeErrorText(termSafe(e.message))); }
  let policy;
  // No V8 detail: its excerpt echoes the file's first bytes.
  try { policy = JSON.parse(raw); }
  catch { throw new Error("policy JSON does not parse"); }
  const plan = buildDeployPlan(policy, args);
  if (!args.execute) {
    process.stdout.write(renderDeployScript(plan));
    return plan;
  }
  const wasm = args.wasm ?? DEFAULT_WASM;
  if (!existsSync(wasm))
    throw new Error(
      `wasm not found at ${echoArg(wasm)}: build it first ` +
      `(bash scripts/setup-toolchain.sh, then ` +
      `cd contracts/policy-vault && stellar contract build)`);
  for (const w of plan.warnings)
    console.error(`WARNING ${w.code} (${w.field}): ${w.message}`);
  const runner = (argv2) => new Promise((resolve, reject) =>
    execFile(argv2[0], argv2.slice(1), { encoding: "utf8" },
      (err, stdout, stderr) => err
        ? reject(new Error((stderr || err.message).trim()))
        : resolve(stdout)));
  const { vaultId } = await runDeployPlan(plan, runner);
  console.log(`vault=${vaultId}`);
  console.log(`explorer: https://stellar.expert/explorer/${plan.network}/contract/${vaultId}`);
  return { vaultId };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e) => { console.error(sanitizeErrorText(e)); process.exit(2); });
