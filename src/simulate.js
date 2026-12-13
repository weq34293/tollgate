// Policy simulator: dry-run a spending policy against historical or
// simulated agent traffic BEFORE funding the vault. Mirrors the on-chain
// contract's check order and ledger-window semantics exactly, so what the
// simulator denies is what the contract would deny.
import { toStroops } from "./vault.js";

/**
 * policy: { perTxCap, windowLimit, windowLedgers, maxTxsPerWindow,
 *           allowlist: [address], expiresLedger, startLedger,
 *           owner?, agent?, vault?, token? }  // self-dealing guard
 * amounts in XLM decimal. traffic: [{ to, amount, ledger, label? }]
 * Returns per-payment verdicts + summary by denial code.
 */
export function simulate(policy, traffic) {
  const cap = toStroops(policy.perTxCap);
  const limit = toStroops(policy.windowLimit);
  let windowStart = policy.startLedger ?? traffic[0]?.ledger ?? 0;
  let spent = 0n;
  let prevSpent = 0n;
  let txCount = 0;
  let prevTxCount = 0;
  const W = BigInt(policy.windowLedgers);
  const verdicts = [];
  const byCode = {};
  let totalSpent = 0n;

  for (const p of traffic) {
    const amount = toStroops(p.amount);
    // Weighted rolling window, mirroring the contract: previous window
    // decays linearly, so the boundary does not restore a full budget.
    if (p.ledger >= windowStart + 2 * policy.windowLedgers) {
      windowStart = p.ledger;
      spent = 0n; prevSpent = 0n; txCount = 0; prevTxCount = 0;
    } else if (p.ledger >= windowStart + policy.windowLedgers) {
      windowStart += policy.windowLedgers;
      prevSpent = spent; prevTxCount = txCount;
      spent = 0n; txCount = 0;
    }
    const elapsed = BigInt(Math.min(p.ledger - windowStart, policy.windowLedgers));
    const remaining = W - elapsed;
    const effectiveSpent = spent + (prevSpent * remaining + W - 1n) / W;
    const effectiveTx = txCount + Math.ceil((prevTxCount * Number(remaining)) / policy.windowLedgers);
    let code = null;
    if (policy.expiresLedger && p.ledger > policy.expiresLedger) code = "EXPIRED";
    else if (amount <= 0n) code = "NON_POSITIVE_AMOUNT";
    else if (amount > cap) code = "PER_TX_CAP_EXCEEDED";
    // Self-dealing, same position as the contract: after cap, before
    // allowlist. Only checked for identity fields the caller supplies.
    else if ([policy.agent, policy.owner, policy.vault, policy.token].some((a) => a && a === p.to))
      code = "SELF_DEALING";
    else if (!policy.allowlist?.length) code = "ALLOWLIST_EMPTY";
    else if (!policy.allowlist.includes(p.to)) code = "MERCHANT_NOT_ALLOWED";
    else if (effectiveSpent + amount > limit) code = "WINDOW_BUDGET_EXCEEDED";
    else if (policy.maxTxsPerWindow && effectiveTx >= policy.maxTxsPerWindow)
      code = "VELOCITY_EXCEEDED";

    if (code) {
      byCode[code] = (byCode[code] ?? 0) + 1;
      verdicts.push({ ...p, allowed: false, code });
    } else {
      spent += amount;
      txCount += 1;
      totalSpent += amount;
      verdicts.push({ ...p, allowed: true });
    }
  }
  return {
    verdicts,
    allowed: verdicts.filter((v) => v.allowed).length,
    denied: verdicts.filter((v) => !v.allowed).length,
    byCode,
    totalSpentStroops: totalSpent.toString(),
    firstDenial: verdicts.find((v) => !v.allowed) ?? null,
  };
}
