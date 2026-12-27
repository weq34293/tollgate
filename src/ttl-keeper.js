// Tollgate TTL keeper CLI: the cron-able half of src/ttl.js.
//
// An idle vault's Soroban entries archive ~30 days after the last
// write (instance, code, merchant caps/buckets, token balance); the
// next spend then fails at the host instead of returning a typed
// denial. Run this weekly per vault and that never happens: entries
// at/under the threshold (default ~7 days of ledgers) are extended
// back to ~30 days, archived critical entries are restored first.
//
// Usage:
//   npm run ttl-keeper -- --check --vault C…        # read-only report
//   TOLLGATE_OWNER_SECRET=S… npm run ttl-keeper -- --vault C…
//   TOLLGATE_OWNER_SECRET=S… npm run ttl-keeper -- --vault C…,C…
//   npm run ttl-keeper -- --vault C… --threshold-ledgers 17280 \
//       --extend-to-ledgers 518400
//
// Env: TOLLGATE_VAULT (comma-separated), TOLLGATE_OWNER_SECRET (fee
// payer for extend/restore; anyone may pay, owner by convention —
// never printed), TOLLGATE_TTL_THRESHOLD_LEDGERS,
// TOLLGATE_TTL_EXTEND_TO_LEDGERS. Without --vault, the live fleet in
// demo/vaults.json is kept. One JSON line per vault on stdout.
// Exit 0 = every vault healthy after the pass (or, with --check,
// already healthy); exit 2 = a vault is due/archived or could not be
// maintained, so cron/systemd can alert on it.
import { readTextFileBounded } from "./safe-read.js";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  checkVaultTtl, maintainVaultTtl, ttlReportJson, validateTtlParams,
  DEFAULT_TTL_THRESHOLD_LEDGERS, DEFAULT_TTL_EXTEND_TO_LEDGERS,
} from "./ttl.js";
import { assertVaultIds, parseVaultList } from "./notify.js";
import { rpcFromEnv } from "./vault.js";
import { checkStrKey, echoArg, sanitizeErrorText, snapshotArray, snapshotArgv, guardJsonTree, shadowPollution } from "./lint.js";

export const HELP = `Tollgate TTL keeper — extend/restore vault storage TTLs before archival.

Usage:
  node src/ttl-keeper.js --check --vault C…     read-only TTL report
  TOLLGATE_OWNER_SECRET=S… node src/ttl-keeper.js --vault C…
  node src/ttl-keeper.js --vault C…,C…          keep several vaults
  node src/ttl-keeper.js                        keep the demo fleet

Options:
  --vault C…                  vault contract id, checksum C… StrKey
                              (repeatable, comma-separable; junk or a
                              pasted secret seed refuses, never echoed)
  --check                     report only; no secret needed, nothing sent
  --threshold-ledgers N       extend when remaining TTL <= N (default ${DEFAULT_TTL_THRESHOLD_LEDGERS}, ~7 days)
  --extend-to-ledgers N       extend to at least N ledgers (default ${DEFAULT_TTL_EXTEND_TO_LEDGERS}, ~30 days)
  --help                      this text

Env: TOLLGATE_VAULT, TOLLGATE_OWNER_SECRET (fee payer, never printed),
     TOLLGATE_TTL_THRESHOLD_LEDGERS, TOLLGATE_TTL_EXTEND_TO_LEDGERS,
     TOLLGATE_RPC_URL (own Soroban RPC provider, https; http only
     loopback — unset uses the public testnet endpoint; junk
     refuses startup named, value never echoed).
Exit 0 = all vaults healthy; exit 2 = due/archived/unmaintainable vault.`;

function ledgerArg(name, value) {
  // Strict decimal only: Number() would also accept 1e5, 0x10 and
  // +5.0, none of which an operator typing a ledger count means.
  if (!/^\d+$/.test(String(value)) || Number(value) <= 0) {
    throw new Error(`${name} must be a positive integer, got ${echoArg(value)}`);
  }
  return Number(value);
}

export function parseArgs(argv, env = {}) {
  // Deploy/lint convention: argv is an array of strings.
  // Unvalidated, a null/number/Symbol element crashed unnamed on
  // startsWith and an evil element's startsWith/toString were
  // called and its marker echoed (2026-12-26 probe).
  // Bounded snapshot, not [...argv] (2026-12-26 spread probe).
  argv = snapshotArgv(argv, "parseArgs argument argv");
  // Env fields read once (TOLLGATE_VAULT flipped between the
  // set-but-empty check and the vault list build).
  const envSnap = {};
  for (const k of ["TOLLGATE_VAULT", "TOLLGATE_TTL_THRESHOLD_LEDGERS",
      "TOLLGATE_TTL_EXTEND_TO_LEDGERS"])
    envSnap[k] = env[k];
  env = envSnap;
  // A TOLLGATE_VAULT that is set but parses to no ids (",", spaces)
  // is a config error, not "keep the demo fleet": silently falling
  // back would maintain (and fee-spend on) the wrong vaults and
  // report them healthy while the intended vault archives. An empty
  // string still means unset.
  if (env.TOLLGATE_VAULT && !parseVaultList(env.TOLLGATE_VAULT).length) {
    throw new Error(
      "TOLLGATE_VAULT is set but names no vault contract id; " +
      "fix it or unset it (unset keeps the demo fleet)");
  }
  const opts = {
    vaults: parseVaultList(env.TOLLGATE_VAULT),
    check: false, help: false,
    thresholdLedgers: env.TOLLGATE_TTL_THRESHOLD_LEDGERS
      ? ledgerArg("TOLLGATE_TTL_THRESHOLD_LEDGERS", env.TOLLGATE_TTL_THRESHOLD_LEDGERS)
      : DEFAULT_TTL_THRESHOLD_LEDGERS,
    extendToLedgers: env.TOLLGATE_TTL_EXTEND_TO_LEDGERS
      ? ledgerArg("TOLLGATE_TTL_EXTEND_TO_LEDGERS", env.TOLLGATE_TTL_EXTEND_TO_LEDGERS)
      : DEFAULT_TTL_EXTEND_TO_LEDGERS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Missing or flag-like values fail closed, named (as notify.js /
    // report.js already do): a bare trailing --vault used to parse
    // to zero ids and main() silently kept the demo fleet instead —
    // maintain mode fee-spending on the wrong vaults, exit 0 — and
    // `--vault --check` swallowed the flag as a vault id, flipping
    // a read-only intent into maintain mode.
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new Error(`${a} needs a value (see --help)`);
      }
      i++;
      return v;
    };
    const vaultArg = (raw) => {
      const ids = parseVaultList(raw);
      if (!ids.length) {
        throw new Error(
          `--vault needs at least one vault contract id, got ${echoArg(JSON.stringify(raw))}`);
      }
      opts.vaults.push(...ids);
    };
    if (a === "--check") opts.check = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--vault") vaultArg(next());
    else if (a.startsWith("--vault=")) vaultArg(a.slice(8));
    else if (a === "--threshold-ledgers") {
      opts.thresholdLedgers = ledgerArg("--threshold-ledgers", next());
    } else if (a === "--extend-to-ledgers") {
      opts.extendToLedgers = ledgerArg("--extend-to-ledgers", next());
    } else throw new Error(`unknown argument: ${echoArg(a)} (see --help)`);
  }
  // argv appends to the env list, so the final list is the whole
  // config: a junk env id refuses even beside a good --vault.
  assertVaultIds(opts.vaults, "--vault / TOLLGATE_VAULT entry");
  validateTtlParams(opts);
  // Direct-return guard (2026-12-27 probe): the opts wrapper
  // stringified through a polluted Object.prototype.toJSON
  // (the vaults array was already guarded by parseVaultList).
  return guardJsonTree(opts);
}

// Fleet registry got-value echo (2026-12-26 probe): entries come
// only from JSON.parse of the registry file, so an evil
// toJSON/BigInt is unreachable — but echoArg(JSON.stringify(
// entry.contractId)) on a plain object/array value echoed its
// JSON whole, and a deeply nested one (~5000 levels, which
// JSON.parse accepts) crashed JSON.stringify with an unnamed
// RangeError instead of the named startup refusal. Same primitive
// gate as dashboard's shownEntryValue, keeping echoArg's seed-only
// redaction so a checksum-typo C… got value stays readable for
// debugging: only string/number/boolean echo, byte-identical to
// the JSON era; object/array name "(value not echoed)".
const shownEntryValue = (v) => typeof v === "string"
    || typeof v === "number" || typeof v === "boolean"
  ? echoArg(JSON.stringify(v)) : "(value not echoed)";

/** Fleet vault ids from the registry file. Present-but-broken is a
 *  named startup error (2026-12-22 probe: every error used to
 *  swallow into [] and a misleading "no vault: pass --vault", and
 *  entries without contractId were silently dropped — that vault
 *  then never maintained while the pass could still exit healthy).
 *  Only a genuinely absent file means "no fleet default". */
export function fleetVaults(
  registryPath = fileURLToPath(new URL("../demo/vaults.json", import.meta.url))) {
  let text;
  try {
    text = readTextFileBounded(registryPath, "fleet registry", { parentMustNotBeSymlink: true });
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw new Error(`fleet registry ${echoArg(registryPath)} could not be read (${sanitizeErrorText(e)})`);
  }
  let fleet;
  // No V8 excerpt: the parse error quotes the file head, which
  // leaked a seed-shaped prefix (2026-12-24 probe).
  try { fleet = JSON.parse(text); } catch {
    throw new Error(`fleet registry ${echoArg(registryPath)} is not valid JSON`);
  }
  if (!Array.isArray(fleet))
    throw new Error(`fleet registry ${echoArg(registryPath)} must be a JSON array of vault entries`);
  if (!fleet.length)
    throw new Error(`fleet registry ${echoArg(registryPath)} names no vaults (empty array)`);
  const ids = fleet.map((entry, i) => {
    const contractId = entry?.contractId;
    const check = checkStrKey(contractId);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || check.error || check.kind !== "contract")
      throw new Error(
        `fleet registry entry ${i + 1} in ${echoArg(registryPath)}: contractId ` +
        `must be a valid C… StrKey` +
        (contractId ? ` (got ${shownEntryValue(contractId)})` : " (missing)"));
    return contractId;
  });
  // Direct-return guard (2026-12-27 probe).
  return shadowPollution([...new Set(ids)]);
}

/** One keeper pass over every vault; per-vault failures are isolated
 *  and reported, never blocking the rest. checkImpl/maintainImpl are
 *  injectable for tests. Returns {healthy, results}. */
export async function runKeeper({
  vaults, check, signerKeypair, thresholdLedgers, extendToLedgers, rpcImpl,
  checkImpl = checkVaultTtl, maintainImpl = maintainVaultTtl,
  log = (line) => console.log(line),
} = {}) {
  // Direct-feed options refuse named before any check/maintain
  // (2026-12-25 probe): a null/string vaults crashed unnamed, a
  // duplicate vault was maintained twice (double fee), check:"yes"
  // silently picked check mode, and seed thresholds rode to the
  // impl. Values never echoed.
  if (!Array.isArray(vaults) || !vaults.length) {
    throw new Error("no vault: pass --vault <contractId> or set " +
      "TOLLGATE_VAULT (runKeeper vaults must be a non-empty array)");
  }
  // Bounded snapshot before the Set (2026-12-26 spread
  // probe): sparse huge vaults densified hang and an infinite
  // custom iterator never finished deduping. Budget matches
  // the fleet registry bound (10,000; honest fleets dozens).
  const list = [...new Set(
    snapshotArray(vaults, "runKeeper vaults", 10_000))];
  assertVaultIds(list); // before any check/maintain or JSON line
  if (typeof check !== "boolean")
    throw new Error("runKeeper check must be a boolean");
  if (typeof log !== "function")
    throw new Error("runKeeper log must be a function");
  if (typeof (check ? checkImpl : maintainImpl) !== "function")
    throw new Error("runKeeper checkImpl/maintainImpl must be a function");
  validateTtlParams({
    thresholdLedgers: thresholdLedgers ?? DEFAULT_TTL_THRESHOLD_LEDGERS,
    extendToLedgers: extendToLedgers ?? DEFAULT_TTL_EXTEND_TO_LEDGERS });
  if (!check && !signerKeypair) {
    throw new Error(
      "maintain mode needs TOLLGATE_OWNER_SECRET (fee payer for " +
      "extend/restore); use --check for a read-only report");
  }
  const results = [];
  for (const contractId of list) {
    try {
      const report = check
        ? await checkImpl(
          { contractId, thresholdLedgers, extendToLedgers, rpcImpl })
        : await maintainImpl(
          { contractId, signerKeypair, thresholdLedgers, extendToLedgers,
            rpcImpl });
      // Healthy is a boolean fact, not truthiness: summary.healthy
      // "yes" read healthy, and the report spread overrode the
      // line's type/mode with a seed (2026-12-25 probe). The JSON
      // view is known-fields-only; identity fields are the keeper's.
      const json = ttlReportJson(report);
      const healthy = check ? json.summary?.healthy : json.healthy;
      if (typeof healthy !== "boolean")
        throw new Error("malformed ttl report from " +
          `${check ? "check" : "maintain"} (expected a boolean healthy)`);
      const { healthy: _reportHealthy, ...rest } = json;
      // The spread drops ttlReportJson's toJSON shadow: under
      // pre-existing pollution the cron log line itself was the
      // polluted shape (2026-12-27 probe). Shadow the line and
      // the result wrappers; report stays injected identity.
      const line = shadowPollution({ type: "tollgate.ttl",
        mode: check ? "check" : "maintain", healthy, ...rest });
      log(JSON.stringify(line));
      results.push(shadowPollution({ contractId, healthy, report }));
    } catch (e) {
      const error = sanitizeErrorText(e);
      log(JSON.stringify(shadowPollution(
        { type: "tollgate.ttl.error", contractId, error })));
      results.push(shadowPollution(
        { contractId, healthy: false, error }));
    }
  }
  return shadowPollution(
    { healthy: results.every((r) => r.healthy),
      results: shadowPollution(results) });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env);
  if (opts.help) { console.log(HELP); return 0; }
  // Own RPC provider, resolved eagerly: junk refuses startup
  // named instead of maintaining through the public endpoint the
  // operator thought they had replaced.
  const { rpcImpl } = rpcFromEnv(env);
  const vaults = opts.vaults.length ? [...new Set(opts.vaults)] : fleetVaults();
  const signerKeypair = !opts.check && env.TOLLGATE_OWNER_SECRET
    ? StellarSdk.Keypair.fromSecret(env.TOLLGATE_OWNER_SECRET) : null;
  const { healthy } = await runKeeper({ ...opts, vaults, signerKeypair, rpcImpl });
  return healthy ? 0 : 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(JSON.stringify(shadowPollution(
        { type: "tollgate.ttl.fatal", error: sanitizeErrorText(e) })));
      process.exitCode = 1;
    },
  );
}
