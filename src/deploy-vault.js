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
import { standaloneOpts } from "./opts.js";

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
const POLICY_FIELDS = [
  "perTxCap", "windowLimit", "windowLedgers", "maxTxsPerWindow",
  "approvalThreshold", "expiresLedger", "startLedger", "allowlist",
  "merchantCaps", "balance", "revoked", "paused", "owner", "agent",
  "vault", "token",
];
const DEPLOY_OPTS = ["token", "source", "network", "wasm", "fund",
  "currentLedger"];
const seedShaped = (v) =>
  typeof v === "string"
  && (checkStrKey(v).kind === "secret" || /^S[A-Z2-7]{55}$/.test(v));

export function buildDeployPlan(policy, opts = {}, ...rest) {
  // Entry opts trust (2026-12-25 probe): bare destructuring
  // silently ignored unknown keys (netwrok believed to pick
  // mainnet while testnet served, an ownerKeypair seed believed
  // to sign, a policy allowList typo deploying with NO allowlist)
  // and extra arguments; null opts threw unnamed, string/array
  // opts misreported as a missing token, a throwing getter threw
  // the seed itself, a numeric/object source and a null network
  // were coerced into argv, a seed-shaped network/wasm landed
  // whole in the copy-paste script, and fund leaked a seed-shaped
  // prefix. Same standaloneOpts snapshot as every other entry;
  // all validation before the plan (hence before any command)
  // exists. Honest undefined optionals and policy.token fallback
  // unchanged; address/amount/currentLedger verdicts stay
  // lintPolicy's, byte-identical.
  const o = standaloneOpts("buildDeployPlan", opts, DEPLOY_OPTS, rest, {
    ownerKeypair: "deploy signs via source, the owner's stellar " +
      "identity name — never a keypair or secret",
    signerKeypair: "deploy signs via source, the owner's stellar " +
      "identity name — never a keypair or secret",
    agentKeypair: "deploy signs via source, the owner's stellar " +
      "identity name — never a keypair or secret",
    secret: "deploy signs via source, the owner's stellar " +
      "identity name — never a secret",
    rpcUrl: "deploy runs the stellar CLI (--network/--source); " +
      "there is no RPC endpoint to point elsewhere",
    rpcImpl: "deploy runs the stellar CLI (--network/--source); " +
      "there is no RPC endpoint to point elsewhere",
    execute: "buildDeployPlan only plans; execution is the CLI's " +
      "--execute (runDeployPlan runs a plan)",
    file: "buildDeployPlan takes the parsed policy object; the " +
      "policy file is the CLI's positional argument",
    owner: "owner is a policy field (policy.owner), not an option",
    agent: "agent is a policy field (policy.agent), not an option",
  }, `two arguments (policy, the options object {${DEPLOY_OPTS.join(", ")}})`);
  const p = standaloneOpts("buildDeployPlan policy", policy,
    POLICY_FIELDS, [], {
      allowList: "the field is allowlist (lowercase L) — a " +
        "misspelling would deploy with no allowlist at all",
      merchantCap: "the field is merchantCaps (plural)",
    }, "a policy object");
  // Snapshot the two containers lint/commands iterate, so a
  // throwing element/value getter refuses named instead of
  // throwing its seed through lint.
  if (Array.isArray(p.allowlist)) {
    const copy = [];
    for (let i = 0; i < p.allowlist.length; i++) {
      try { copy.push(p.allowlist[i]); } catch {
        throw new Error("buildDeployPlan policy argument " +
          `allowlist[${i}] must be readable; value not echoed`);
      }
    }
    p.allowlist = copy;
  }
  if (p.merchantCaps && typeof p.merchantCaps === "object"
      && !Array.isArray(p.merchantCaps)) {
    const copy = {};
    let keys;
    try { keys = Object.keys(p.merchantCaps); } catch {
      throw new Error("buildDeployPlan policy argument " +
        "merchantCaps must be a readable object; value not echoed");
    }
    for (const k of keys) {
      try { copy[k] = p.merchantCaps[k]; } catch {
        throw new Error("buildDeployPlan policy argument " +
          "merchantCaps values must be readable; value not echoed");
      }
    }
    p.merchantCaps = copy;
  }
  for (const field of SIMULATE_ONLY)
    if (p[field] != null)
      throw new Error(
        `policy.${field} is simulate() what-if state, not a deploy ` +
        `input; remove it so the deployed policy is the one you linted`);
  const token = o.token ?? p.token;
  const source = o.source;
  const network = o.network === undefined ? "testnet" : o.network;
  const wasm = o.wasm === undefined ? DEFAULT_WASM : o.wasm;
  const fund = o.fund;
  if (!p.owner)
    throw new Error("policy.owner is missing: set the owner account (G...) in the policy JSON");
  if (!p.agent)
    throw new Error("policy.agent is missing: set the agent account (G...) in the policy JSON");
  if (!token)
    throw new Error("token is missing: pass --token <C...> (the vault's policy token contract) or set policy.token");
  if (source == null || source === "")
    throw new Error("source is missing: pass --source <identity> naming the owner's stellar CLI identity (the constructor requires owner auth)");
  if (typeof source !== "string")
    throw new Error("buildDeployPlan argument source must be the " +
      "owner's stellar identity name (a string); value not echoed");
  if (seedShaped(source))
    throw new Error("source looks like a secret seed (S...): pass the owner's stellar identity name instead, never a secret on the command line");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source))
    throw new Error(`source ${sanitizeErrorText(echoArg(JSON.stringify(source)))} is not a stellar identity name`);
  if (typeof network !== "string" || network === "")
    throw new Error("buildDeployPlan argument network must be a " +
      "stellar network name (a string); value not echoed");
  if (seedShaped(network))
    throw new Error("buildDeployPlan argument network must be a " +
      "stellar network name, not a secret seed (S...): value not echoed");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(network))
    throw new Error(`network ${sanitizeErrorText(echoArg(JSON.stringify(network)))} is not a stellar network name`);
  if (typeof wasm !== "string" || wasm === ""
      || /[\u0000-\u001f\u007f]/.test(wasm))
    throw new Error("buildDeployPlan argument wasm must be a " +
      "non-empty wasm path (a string, no control characters); " +
      "value not echoed");
  if (seedShaped(wasm))
    throw new Error("buildDeployPlan argument wasm must be a wasm " +
      "path, not a secret seed (S...): value not echoed");

  const lint = lintPolicy({ ...p, token },
    { currentLedger: o.currentLedger ?? null });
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
      "--owner", p.owner, "--agent", p.agent,
      "--token", token,
      "--per_tx_cap", stroops(p.perTxCap),
      "--window_limit", stroops(p.windowLimit),
      "--window_ledgers", String(p.windowLedgers),
      "--max_txs_per_window", String(p.maxTxsPerWindow ?? 0),
      "--expires_ledger", String(p.expiresLedger ?? 0),
      "--approval_threshold", stroops(p.approvalThreshold)],
  }];
  const allowlist = [...new Set(p.allowlist ?? [])];
  if (allowlist.length)
    commands.push(invoke("set_allowlist", "set_allowlist",
      ["--merchants", JSON.stringify(allowlist)]));
  // Caps after allowlist (replacement clears dropped merchants'
  // caps); cap 0 means "no sub-budget", already true on a fresh
  // vault, so it needs no invoke.
  for (const [merchant, cap] of Object.entries(p.merchantCaps ?? {}))
    if (parseStroops(cap) > 0n)
      commands.push(invoke("set_merchant_cap", "set_merchant_cap",
        ["--merchant", merchant, "--cap", stroops(cap)]));
  if (fund != null) {
    let fundStroops;
    try { fundStroops = parseStroops(fund); } catch {
      throw new Error("buildDeployPlan argument fund must be a " +
        "positive XLM amount (omit --fund to deploy unfunded); " +
        "value not echoed");
    }
    if (fundStroops <= 0n)
      throw new Error(`fund ${sanitizeErrorText(echoArg(JSON.stringify(fund)))} must be positive (omit --fund to deploy unfunded)`);
    commands.push(invoke("deposit", "deposit",
      ["--amount", fundStroops.toString()]));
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

/** Plan shape shared by render/run (2026-12-25 probe): both
 *  destructured bare — null/junk plans threw unnamed, extra
 *  arguments and unknown keys were ignored, a throwing getter
 *  threw the seed itself, render interpolated a newline label /
 *  warning message into the copy-paste script and rendered
 *  non-string/seed argv, and run reported vaultId null success
 *  for an empty/no-deploy plan, substituting null for __VAULT__.
 *  Snapshot + validate the whole plan before rendering or
 *  running any step; honest buildDeployPlan output (network key,
 *  lint warnings with severity/fix) unchanged. */
function planArg(name, plan, rest) {
  const fields = ["commands", "warnings", "network"];
  const snap = standaloneOpts(`${name} plan`, plan, fields, rest,
    null, `one argument (the plan {${fields.join(", ")}})`);
  if (!Array.isArray(snap.commands) || snap.commands.length === 0)
    throw new Error(`${name} plan argument commands must be a ` +
      `non-empty array of {label, argv} steps (build one with ` +
      `buildDeployPlan)`);
  const commands = snap.commands.map((c, i) => {
    const cmd = standaloneOpts(`${name} plan commands[${i}]`, c,
      ["label", "argv"], [], null, "a {label, argv} step");
    if (typeof cmd.label !== "string"
        || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(cmd.label))
      throw new Error(`${name} plan argument commands[${i}].label ` +
        `must be a step name ([A-Za-z0-9_-]); value not echoed`);
    if (!Array.isArray(cmd.argv) || cmd.argv.length === 0)
      throw new Error(`${name} plan argument commands[${i}].argv ` +
        `must be a non-empty array of strings`);
    const argv = [];
    for (let j = 0; j < cmd.argv.length; j++) {
      let a;
      try { a = cmd.argv[j]; } catch {
        throw new Error(`${name} plan argument ` +
          `commands[${i}].argv[${j}] must be readable; ` +
          `value not echoed`);
      }
      if (typeof a !== "string" || /[\u0000-\u001f\u007f]/.test(a))
        throw new Error(`${name} plan argument ` +
          `commands[${i}].argv[${j}] must be a string without ` +
          `control characters; value not echoed`);
      if (seedShaped(a))
        throw new Error(`${name} plan argument ` +
          `commands[${i}].argv[${j}] must not be a secret seed ` +
          `(S...); value not echoed`);
      argv.push(a);
    }
    return { label: cmd.label, argv };
  });
  let warns = [];
  if (snap.warnings !== undefined) {
    if (!Array.isArray(snap.warnings))
      throw new Error(`${name} plan argument warnings must be an ` +
        `array of lint findings`);
    warns = snap.warnings.map((w, i) => {
      const f = standaloneOpts(`${name} plan warnings[${i}]`, w,
        ["severity", "code", "field", "message", "fix",
         "onChainError"], [], null, "a lint finding");
      for (const k of ["code", "field", "message"])
        if (typeof f[k] !== "string")
          throw new Error(`${name} plan argument ` +
            `warnings[${i}].${k} must be a string; value not echoed`);
      return f;
    });
  }
  return { commands, warnings: warns };
}

/** The plan as a copy-pasteable shell script (dry-run output). */
export function renderDeployScript(plan, ...rest) {
  const { commands, warnings } =
    planArg("renderDeployScript", plan, rest);
  const lines = [
    "# Tollgate deploy plan (dry-run: nothing was executed).",
    "# --source must be the owner's identity (constructor requires",
    "# owner auth). Build the wasm first if missing:",
    "#   bash scripts/setup-toolchain.sh && (cd contracts/policy-vault && stellar contract build)",
    // termSafe: a warning can never break out of its comment line
    // (honest lint warnings are already termSafe; bytes unchanged).
    ...warnings.map((w) =>
      `# WARNING ${termSafe(w.code)} (${termSafe(w.field)}): ${termSafe(w.message)}`),
  ];
  for (const { label, argv } of commands) {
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
export async function runDeployPlan(plan, runner, ...rest) {
  const { commands } = planArg("runDeployPlan", plan, rest);
  if (typeof runner !== "function")
    throw new Error("runDeployPlan argument runner must be a " +
      "function (argv) => Promise<string>; value not echoed");
  if (commands[0].label !== "deploy"
      || commands.slice(1).some((c) => c.label === "deploy"))
    throw new Error("runDeployPlan plan argument commands must " +
      "start with exactly one deploy step (build one with " +
      "buildDeployPlan); refusing to report an undeployed vault " +
      "as deployed");
  if (commands[0].argv.includes(VAULT_PLACEHOLDER))
    throw new Error("runDeployPlan plan argument commands[0].argv " +
      "must not contain the vault placeholder: no vault id " +
      "exists before the deploy step runs");
  let vaultId = null;
  for (const { label, argv } of commands) {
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
      if (typeof out !== "string")
        throw new Error("runDeployPlan runner must return the " +
          "deploy step's stdout as a string; value not echoed");
      vaultId = out.match(/\bC[A-Z2-7]{55}\b/)?.[0] ?? null;
      if (!vaultId || checkStrKey(vaultId).kind !== "contract")
        throw new Error(
          `deploy step returned no contract id in its output: ${sanitizeErrorText(out)}`);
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

export function parseDeployArgs(argv, ...rest) {
  if (rest.length)
    throw new Error("parseDeployArgs takes one argument (the argv " +
      "array); extra arguments are not accepted");
  if (!Array.isArray(argv)
      || argv.some((a) => typeof a !== "string"))
    throw new Error("parseDeployArgs argument argv must be an " +
      "array of strings; value not echoed");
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

export async function main(argv = process.argv.slice(2), ...rest) {
  if (rest.length)
    throw new Error("deploy-vault main takes one argument (the " +
      "argv array); extra arguments are not accepted");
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
  const { token, source, network, wasm, fund, currentLedger } = args;
  const plan = buildDeployPlan(policy,
    { token, source, network, wasm, fund, currentLedger });
  if (!args.execute) {
    process.stdout.write(renderDeployScript(plan));
    return plan;
  }
  const wasmPath = wasm ?? DEFAULT_WASM;
  if (!existsSync(wasmPath))
    throw new Error(
      `wasm not found at ${echoArg(wasmPath)}: build it first ` +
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
