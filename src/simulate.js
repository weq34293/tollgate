// Policy simulator: dry-run a spending policy against historical or
// simulated agent traffic BEFORE funding the vault. Mirrors the on-chain
// contract's check order and ledger-window semantics — including that a
// denied payment persists nothing (a failed tx does not move the window
// anchor) — so what the simulator denies is what the contract would
// deny. Not simulated: revoked/paused/balance (#1/#2/#9); pass
// policy.revoked / policy.paused / policy.balance to model those.
import { toStroops } from "./vault.js";

/**
 * policy: { perTxCap, windowLimit, windowLedgers, maxTxsPerWindow,
 *           allowlist: [address], expiresLedger, startLedger,
 *           merchantCaps?: { [address]: capXlm },  // sub-budgets, 0 = none
 *           approvalThreshold?: xlm,  // #15: above this, direct spend
 *           // denies APPROVAL_REQUIRED (agent would request_spend;
 *           // the queue itself is not simulated, budget not consumed)
 *           owner?, agent?, vault?, token? }  // self-dealing guard
 * amounts in XLM decimal. traffic: [{ to, amount, ledger, label? }]
 * Returns per-payment verdicts + summary by denial code.
 */
export function simulate(policy, traffic) {
  if (!Number.isInteger(policy.windowLedgers) || policy.windowLedgers <= 0)
    throw new Error("policy.windowLedgers must be a positive integer");
  for (let i = 1; i < traffic.length; i++)
    if (traffic[i].ledger < traffic[i - 1].ledger)
      throw new Error("traffic ledgers must be non-decreasing");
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
  // Per-merchant sub-budgets + buckets, mirroring the contract: every
  // successful spend records into the merchant's bucket cap or no cap
  // (so a cap in the policy counts earlier traffic), buckets decay
  // with the same weighted two-bucket rule, and a bucket's roll is
  // only persisted by a successful spend — a denial leaves the
  // stored bucket untouched, exactly like a failed on-chain tx.
  const merchantCaps = new Map(Object.entries(policy.merchantCaps ?? {})
    .map(([addr, cap]) => [addr, toStroops(cap)]));
  const merchantBuckets = new Map(); // addr -> {start, spent, prevSpent}
  const rolledMerchant = (addr, ledger) => {
    const b = merchantBuckets.get(addr)
      ?? { start: windowStart, spent: 0n, prevSpent: 0n };
    let { start, spent: mSpent, prevSpent: mPrev } = b;
    if (ledger >= start + 2 * policy.windowLedgers) {
      start = ledger; mSpent = 0n; mPrev = 0n;
    } else if (ledger >= start + policy.windowLedgers) {
      start += policy.windowLedgers; mPrev = mSpent; mSpent = 0n;
    }
    const mRemaining = W - BigInt(Math.min(ledger - start, policy.windowLedgers));
    const effective = mSpent + (mPrev * mRemaining + W - 1n) / W;
    return { start, spent: mSpent, prevSpent: mPrev, effective };
  };

  for (const p of traffic) {
    // Negative/zero amounts deny #4 like the contract, not throw.
    let amount;
    try { amount = toStroops(p.amount); }
    catch { amount = -1n; }
    // Weighted rolling window, mirroring the contract: previous window
    // decays linearly, so the boundary does not restore a full budget.
    // Compute the rolled state on a copy and commit it only on ALLOW:
    // a denied payment is a failed tx on-chain and persists nothing,
    // including the window anchor.
    let rStart = windowStart, rSpent = spent, rPrev = prevSpent;
    let rTx = txCount, rPrevTx = prevTxCount;
    if (p.ledger >= rStart + 2 * policy.windowLedgers) {
      rStart = p.ledger; rSpent = 0n; rPrev = 0n; rTx = 0; rPrevTx = 0;
    } else if (p.ledger >= rStart + policy.windowLedgers) {
      rStart += policy.windowLedgers;
      rPrev = rSpent; rPrevTx = rTx; rSpent = 0n; rTx = 0;
    }
    const elapsed = BigInt(Math.min(p.ledger - rStart, policy.windowLedgers));
    const remaining = W - elapsed;
    const effectiveSpent = rSpent + (rPrev * remaining + W - 1n) / W;
    const effectiveTx = rTx + Math.ceil((rPrevTx * Number(remaining)) / policy.windowLedgers);
    let code = null;
    if (policy.revoked) code = "REVOKED";
    else if (policy.paused) code = "PAUSED";
    else if (policy.expiresLedger && p.ledger > policy.expiresLedger) code = "EXPIRED";
    else if (amount <= 0n) code = "NON_POSITIVE_AMOUNT";
    else if (amount > cap) code = "PER_TX_CAP_EXCEEDED";
    // Self-dealing, same position as the contract: after cap, before
    // allowlist. Only checked for identity fields the caller supplies.
    else if ([policy.agent, policy.owner, policy.vault, policy.token].some((a) => a && a === p.to))
      code = "SELF_DEALING";
    else if (!policy.allowlist?.length) code = "ALLOWLIST_EMPTY";
    else if (!policy.allowlist.includes(p.to)) code = "MERCHANT_NOT_ALLOWED";
    else if (effectiveSpent + amount > limit) code = "WINDOW_BUDGET_EXCEEDED";
    // Merchant sub-budget after the global window, before velocity —
    // same position as the contract's validate().
    else if ((merchantCaps.get(p.to) ?? 0n) > 0n
      && rolledMerchant(p.to, p.ledger).effective + amount > merchantCaps.get(p.to))
      code = "MERCHANT_CAP_EXCEEDED";
    else if (policy.maxTxsPerWindow && effectiveTx >= policy.maxTxsPerWindow)
      code = "VELOCITY_EXCEEDED";
    else if (policy.balance != null
      && amount > toStroops(policy.balance) - totalSpent)
      code = "INSUFFICIENT_VAULT_BALANCE";
    // Approval threshold last, mirroring validate(): #15 only fires
    // when the spend is valid in every other respect.
    else if (policy.approvalThreshold != null
      && toStroops(policy.approvalThreshold) > 0n
      && amount > toStroops(policy.approvalThreshold))
      code = "APPROVAL_REQUIRED";

    if (code) {
      byCode[code] = (byCode[code] ?? 0) + 1;
      verdicts.push({ ...p, allowed: false, code });
    } else {
      windowStart = rStart; prevSpent = rPrev; prevTxCount = rPrevTx;
      spent = rSpent + amount;
      txCount = rTx + 1;
      const bucket = rolledMerchant(p.to, p.ledger);
      merchantBuckets.set(p.to, {
        start: bucket.start,
        spent: bucket.spent + amount,
        prevSpent: bucket.prevSpent,
      });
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
