// Three owner scenarios, replayed through the policy simulator (which
// mirrors the on-chain contract's check order exactly). Run:
//   npm run scenarios
// Amounts are token units (XLM in the live fleet; the same policy shape
// holds for a USDC vault). No keys, no network: this is the backtest an
// owner runs before funding a vault, with the traffic that actually
// worries them — including the attack traffic.
import { simulate } from "../src/simulate.js";
import { parseStroops, fromStroops } from "../src/amount.js";
import { guardNoArgs } from "../src/no-args.js";
import { guardFrozenTree, shadowPollution } from "../src/lint.js";

const DAY = 17_280; // ledgers/day at ~5s/ledger

// Frozen static tree (2026-12-27 probe): caller mutation used
// to rewrite the backtest; toJSON pollution hijacked stringify.
export const SCENARIOS = guardFrozenTree([
  {
    id: "api-credits",
    title: "Research agent buying API credits (x402)",
    owner:
      "A team lead gives a research agent 5 units/day for paid APIs. " +
      "Small calls must never wait for a human; no single API may eat " +
      "the day; anything unusual queues for approval.",
    policy: {
      perTxCap: 0.5, windowLimit: 5, windowLedgers: DAY,
      maxTxsPerWindow: 200, approvalThreshold: 0.25,
      allowlist: ["GDATA_API", "GSEARCH_API", "GLLM_API"],
      merchantCaps: { GDATA_API: 2 },
      startLedger: 1_000_000,
    },
    traffic: [
      ...Array.from({ length: 15 }, (_, i) => ({
        to: "GDATA_API", amount: 0.2, ledger: 1_000_000 + i * 100,
        label: `data call ${i + 1}`,
      })),
      { to: "GSEARCH_API", amount: 0.1, ledger: 1_002_000, label: "search call" },
      { to: "GLLM_API", amount: 0.4, ledger: 1_002_100, label: "one big LLM call" },
      { to: "GUNKNOWN_API", amount: 0.1, ledger: 1_002_200, label: "API nobody approved" },
    ],
    expect:
      "10 data calls land (2.0 sub-budget), the next 5 deny #14 while " +
      "global budget remains; search lands; the 0.4 call denies #15 " +
      "(queue for owner); the unknown API denies #6.",
  },
  {
    id: "shopping",
    title: "Shopping agent with a human sign-off tier",
    owner:
      "An owner lets a shopping agent buy routine items alone, but any " +
      "single purchase over 10 needs their on-chain approval, and a " +
      "merchant injected into the agent's context gets nothing.",
    policy: {
      perTxCap: 30, windowLimit: 40, windowLedgers: DAY,
      maxTxsPerWindow: 20, approvalThreshold: 10,
      allowlist: ["GSTORE"], startLedger: 2_000_000,
    },
    traffic: [
      { to: "GSTORE", amount: 8, ledger: 2_000_000, label: "routine order" },
      { to: "GSTORE", amount: 25, ledger: 2_000_100, label: "big order" },
      { to: "GINJECTED_SHOP", amount: 5, ledger: 2_000_200, label: "prompt-injected merchant" },
      { to: "GSTORE", amount: 35, ledger: 2_000_300, label: "over the hard cap" },
    ],
    expect:
      "8 lands alone; 25 denies #15 (owner approves on-chain, then it " +
      "executes); injected merchant denies #6; 35 denies #5 outright — " +
      "approval can never override the hard cap.",
  },
  {
    id: "compromised",
    title: "Compromised / runaway agent: worst case is bounded",
    owner:
      "The agent key leaks (or the agent loops). The attacker tries to " +
      "pay themselves, pay a stranger, then drain through the one " +
      "allowlisted merchant. Question the owner asks: what is the most " +
      "I can lose before I notice and revoke?",
    policy: {
      perTxCap: 2, windowLimit: 5, windowLedgers: DAY,
      maxTxsPerWindow: 10, approvalThreshold: 1,
      allowlist: ["GMERCHANT"],
      owner: "GOWNER", agent: "GAGENT", vault: "CVAULT", token: "CTOKEN",
      startLedger: 3_000_000,
    },
    traffic: [
      { to: "GAGENT", amount: 1, ledger: 3_000_000, label: "pay itself" },
      { to: "GOWNER", amount: 1, ledger: 3_000_001, label: "pay the owner (cash-out)" },
      { to: "CVAULT", amount: 1, ledger: 3_000_002, label: "pay the vault" },
      { to: "GATTACKER", amount: 1, ledger: 3_000_003, label: "pay the attacker" },
      ...Array.from({ length: 20 }, (_, i) => ({
        to: "GMERCHANT", amount: 1, ledger: 3_000_100 + i,
        label: `drain attempt ${i + 1}`,
      })),
    ],
    expect:
      "Self/owner/vault deny #13, attacker denies #6; only 5 of 20 " +
      "drain attempts land — total loss is the 5-unit window budget, " +
      "not the vault balance. With a bare agent key the same traffic " +
      "takes everything the key controls.",
  },
]);

export function runScenario(s) {
  const r = simulate(s.policy, s.traffic);
  // Exact stroops, same parser as simulate()/the contract: attempts
  // that deny #4 (junk, missing, non-positive, sub-stroop) can never
  // move on-chain, so they add nothing to attempted — the old float
  // form crashed on junk, counted negatives/bools, rounded sub-stroop
  // amounts up, and lost a stroop at large magnitudes. Numeric
  // spent/attempted stay for convenience; the *Exact strings are the
  // stroop-true summary the CLI prints.
  let attemptedStroops = 0n;
  for (const p of s.traffic) {
    try {
      const v = parseStroops(p.amount);
      if (v > 0n) attemptedStroops += v;
    } catch { /* denied #4 in the verdicts; never attempted on-chain */ }
  }
  const spentExact = fromStroops(r.totalSpentStroops);
  const attemptedExact = fromStroops(attemptedStroops);
  // Shadow the spread top node: spread drops simulate's own
  // shadow (2026-12-27 probe); verdicts/byCode stay guarded.
  return shadowPollution({
    ...r,
    attempted: Number(attemptedExact), attemptedExact,
    spent: Number(spentExact), spentExact,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  guardNoArgs("usage: npm run scenarios  (no arguments; offline " +
    "policy backtest, no keys, no network)");
  for (const s of SCENARIOS) {
    const r = runScenario(s);
    console.log(`\n## ${s.title}\n${s.owner}`);
    for (const v of r.verdicts)
      console.log(
        `  ${v.allowed ? "ALLOW" : "DENY "} ${String(v.amount).padStart(6)} -> ${v.to}` +
        `${v.allowed ? "" : `  [${v.code}]`}  (${v.label})`);
    console.log(
      `  => ${r.allowed} allowed, ${r.denied} denied ` +
      `${JSON.stringify(r.byCode)}; spent ${r.spentExact} of ${r.attemptedExact} attempted`);
    console.log(`  Expected: ${s.expect}`);
  }
}
