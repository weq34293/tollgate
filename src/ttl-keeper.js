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
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  checkVaultTtl, maintainVaultTtl, ttlReportJson, validateTtlParams,
  DEFAULT_TTL_THRESHOLD_LEDGERS, DEFAULT_TTL_EXTEND_TO_LEDGERS,
} from "./ttl.js";
import { parseVaultList } from "./notify.js";

export const HELP = `Tollgate TTL keeper — extend/restore vault storage TTLs before archival.

Usage:
  node src/ttl-keeper.js --check --vault C…     read-only TTL report
  TOLLGATE_OWNER_SECRET=S… node src/ttl-keeper.js --vault C…
  node src/ttl-keeper.js --vault C…,C…          keep several vaults
  node src/ttl-keeper.js                        keep the demo fleet

Options:
  --vault C…                  vault contract id (repeatable, comma-separable)
  --check                     report only; no secret needed, nothing sent
  --threshold-ledgers N       extend when remaining TTL <= N (default ${DEFAULT_TTL_THRESHOLD_LEDGERS}, ~7 days)
  --extend-to-ledgers N       extend to at least N ledgers (default ${DEFAULT_TTL_EXTEND_TO_LEDGERS}, ~30 days)
  --help                      this text

Env: TOLLGATE_VAULT, TOLLGATE_OWNER_SECRET (fee payer, never printed),
     TOLLGATE_TTL_THRESHOLD_LEDGERS, TOLLGATE_TTL_EXTEND_TO_LEDGERS.
Exit 0 = all vaults healthy; exit 2 = due/archived/unmaintainable vault.`;

function ledgerArg(name, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
  return n;
}

export function parseArgs(argv, env = {}) {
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
    if (a === "--check") opts.check = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--vault") opts.vaults.push(...parseVaultList(argv[++i]));
    else if (a.startsWith("--vault=")) opts.vaults.push(...parseVaultList(a.slice(8)));
    else if (a === "--threshold-ledgers") {
      opts.thresholdLedgers = ledgerArg("--threshold-ledgers", argv[++i]);
    } else if (a === "--extend-to-ledgers") {
      opts.extendToLedgers = ledgerArg("--extend-to-ledgers", argv[++i]);
    } else throw new Error(`unknown argument: ${a} (see --help)`);
  }
  validateTtlParams(opts);
  return opts;
}

function fleetVaults() {
  try {
    const fleet = JSON.parse(readFileSync(
      new URL("../demo/vaults.json", import.meta.url), "utf8"));
    return fleet.map((v) => v.contractId).filter(Boolean);
  } catch { return []; }
}

/** One keeper pass over every vault; per-vault failures are isolated
 *  and reported, never blocking the rest. checkImpl/maintainImpl are
 *  injectable for tests. Returns {healthy, results}. */
export async function runKeeper({
  vaults, check, signerKeypair, thresholdLedgers, extendToLedgers,
  checkImpl = checkVaultTtl, maintainImpl = maintainVaultTtl,
  log = (line) => console.log(line),
}) {
  if (!vaults.length) {
    throw new Error("no vault: pass --vault <contractId> or set TOLLGATE_VAULT");
  }
  if (!check && !signerKeypair) {
    throw new Error(
      "maintain mode needs TOLLGATE_OWNER_SECRET (fee payer for " +
      "extend/restore); use --check for a read-only report");
  }
  const results = [];
  for (const contractId of vaults) {
    try {
      const report = check
        ? await checkImpl({ contractId, thresholdLedgers, extendToLedgers })
        : await maintainImpl(
          { contractId, signerKeypair, thresholdLedgers, extendToLedgers });
      const healthy = check ? report.summary.healthy : report.healthy;
      const line = { type: "tollgate.ttl", mode: check ? "check" : "maintain",
        healthy, ...ttlReportJson(report) };
      log(JSON.stringify(line));
      results.push({ contractId, healthy, report });
    } catch (e) {
      log(JSON.stringify({ type: "tollgate.ttl.error", contractId, error: e.message }));
      results.push({ contractId, healthy: false, error: e.message });
    }
  }
  return { healthy: results.every((r) => r.healthy), results };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv, env);
  if (opts.help) { console.log(HELP); return 0; }
  const vaults = opts.vaults.length ? [...new Set(opts.vaults)] : fleetVaults();
  const signerKeypair = !opts.check && env.TOLLGATE_OWNER_SECRET
    ? StellarSdk.Keypair.fromSecret(env.TOLLGATE_OWNER_SECRET) : null;
  const { healthy } = await runKeeper({ ...opts, vaults, signerKeypair });
  return healthy ? 0 : 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(JSON.stringify({ type: "tollgate.ttl.fatal", error: e.message }));
      process.exitCode = 1;
    },
  );
}
