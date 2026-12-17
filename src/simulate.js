// Policy simulator: dry-run a spending policy against historical or
// simulated agent traffic BEFORE funding the vault. Mirrors the
// on-chain contract's validate() check order and ledger-window
// semantics — including that a denied payment persists nothing (a
// failed tx does not move the window anchor or a merchant bucket) —
// so what the simulator denies is what the contract would deny.
//
// Scope, precisely: this mirrors validate(), not policy *validity*.
// The constructor/setter rules (perTxCap > 0, windowLimit >=
// perTxCap, approvalThreshold/merchantCap >= 0, allowlist <= 64 and
// self-dealing-free, expiresLedger in the future) are NOT enforced,
// so impossible-on-chain policies can still be what-if'd; validate()'s
// comparisons and guards are applied as written (e.g. a non-positive
// merchant cap or approval threshold is "disabled", exactly like the
// contract's `> 0` guards, and a negative balance denies everything).
// Amounts are i128 stroops on-chain, so policy amounts outside i128
// throw; ledgers/counts are u32 on-chain, so non-integer, negative,
// or > u32max values for those throw instead of silently simulating
// a state the contract cannot represent.
//
// Not simulated: the approval queue (request_spend/approve_spend —
// an APPROVAL_REQUIRED verdict consumes no budget, as a denied
// spend() would not), deposits/withdrawals (policy.balance is the
// vault's starting balance; only allowed spends draw it down), and
// policy changes mid-traffic. revoked/paused/balance are modelled
// only if passed (policy.revoked / policy.paused / policy.balance).

const U32_MAX = 4294967295;
const I128_MIN = -(2n ** 127n);
const I128_MAX = 2n ** 127n - 1n;

// Exact XLM-decimal -> stroops, signed. Deliberately more permissive
// than vault.js toStroops (which rejects exponent notation and
// negatives): on-chain the amount is an i128 stroop count, so the
// *representation* must not change the verdict — 1e-7 (how JS prints
// one stroop as a number), ".5", and "1.00000000" are the same spends
// as "0.0000001", "0.5", and "1". Anything not exactly representable
// in stroops (sub-stroop precision, junk) throws; the caller decides
// whether that is a #4 verdict (traffic amount) or an invalid policy.
function parseStroops(value) {
  let s;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("not a finite amount");
    s = String(value); // may be exponent form, e.g. "1e-7", "1e+21"
  } else if (typeof value === "string") {
    s = value.trim();
  } else {
    throw new Error("amount must be a number or decimal string");
  }
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) throw new Error(`amount ${s} is not a valid XLM amount`);
  const sign = m[1];
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? m[4] ?? "";
  const expPart = m[5];
  const digits = intPart + fracPart;
  if (/^0*$/.test(digits)) return 0n;
  const exponent = expPart === undefined ? 0 : Number(expPart);
  // stroops = digits * 10^(exponent - fracDigits + 7)
  const shift = exponent - fracPart.length + 7;
  if (shift > 10000 || shift < -10000)
    throw new Error(`amount ${s} is out of range`);
  let stroops;
  if (shift >= 0) {
    stroops = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    // Exact only if the digits below stroop precision are all zero.
    const cut = digits.length + shift;
    if (cut <= 0 || /[^0]/.test(digits.slice(cut)))
      throw new Error(`amount ${s} is not representable in stroops (max 7 decimals)`);
    stroops = BigInt(digits.slice(0, cut));
  }
  return sign === "-" ? -stroops : stroops;
}

function policyAmount(policy, field) {
  let v;
  try { v = parseStroops(policy[field]); }
  catch (e) { throw new Error(`policy.${field}: ${e.message}`); }
  if (v < I128_MIN || v > I128_MAX)
    throw new Error(`policy.${field} is outside the contract's i128 range`);
  return v;
}

function u32Field(value, field, { min = 0 } = {}) {
  if (!Number.isInteger(value) || value < min || value > U32_MAX)
    throw new Error(`${field} must be an integer in [${min}, ${U32_MAX}] (u32 on-chain)`);
  return value;
}

// Roll one weighted two-bucket window anchor to `ledger`, mirroring
// rolled_amounts() including its saturating u32 arithmetic: near
// u32max, start + W and start + 2W saturate instead of wrapping or
// exceeding the ledger range. Returns the new anchor and how many
// epochs rolled (0, 1, or 2 = jumped fresh to `ledger`).
function rollAnchor(start, ledger, windowLedgers) {
  if (ledger >= Math.min(start + 2 * windowLedgers, U32_MAX))
    return { start: ledger, rolled: 2 };
  if (ledger >= Math.min(start + windowLedgers, U32_MAX))
    return { start: Math.min(start + windowLedgers, U32_MAX), rolled: 1 };
  return { start, rolled: 0 };
}

// Decayed share of the previous epoch, mirroring decayed_prev() /
// effective_tx_count(): ceil(prev * remaining / W) in exact integer
// arithmetic (the float form is off by one for prev ~ W ~ 2^31).
// prev = 0 gives (W - 1) / W = 0, as on-chain. Elapsed is clamped at
// 0: an anchor ahead of the traffic (startLedger after the first
// payment) is a state the contract cannot be in — its anchor is
// always <= now — and clamping counts the full previous epoch
// instead of decaying it by more than its total.
function decayed(prev, ledger, start, windowLedgers, W) {
  const elapsed = Math.min(Math.max(ledger - start, 0), windowLedgers);
  const remaining = W - BigInt(elapsed);
  return (prev * remaining + W - 1n) / W;
}

/**
 * policy: { perTxCap, windowLimit, windowLedgers, maxTxsPerWindow,
 *           allowlist: [address], expiresLedger, startLedger,
 *           merchantCaps?: { [address]: capXlm },  // sub-budgets, <=0 = none
 *           approvalThreshold?: xlm,  // #15: above this, direct spend
 *           // denies APPROVAL_REQUIRED (agent would request_spend;
 *           // the queue itself is not simulated, budget not consumed)
 *           balance?, revoked?, paused?,
 *           owner?, agent?, vault?, token? }  // self-dealing guard
 * amounts in XLM decimal (number or string). startLedger is the
 * vault-creation ledger anchoring the window phase; it defaults to
 * the first traffic ledger, so set it explicitly when replaying
 * traffic that starts mid-window. traffic: [{ to, amount, ledger,
 * label? }] with non-decreasing ledgers.
 * Returns per-payment verdicts + summary by denial code.
 */
export function simulate(policy, traffic) {
  if (!policy || typeof policy !== "object")
    throw new Error("policy must be an object");
  if (!Array.isArray(traffic))
    throw new Error("traffic must be an array");
  const windowLedgers = u32Field(policy.windowLedgers, "policy.windowLedgers", { min: 1 });
  const maxTxs = policy.maxTxsPerWindow == null
    ? 0 : u32Field(policy.maxTxsPerWindow, "policy.maxTxsPerWindow");
  const expiresLedger = policy.expiresLedger == null
    ? 0 : u32Field(policy.expiresLedger, "policy.expiresLedger");
  if (policy.startLedger != null)
    u32Field(policy.startLedger, "policy.startLedger");
  if (policy.allowlist != null && !Array.isArray(policy.allowlist))
    throw new Error("policy.allowlist must be an array of addresses");
  if (policy.merchantCaps != null
    && (typeof policy.merchantCaps !== "object" || Array.isArray(policy.merchantCaps)))
    throw new Error("policy.merchantCaps must be an object mapping address to cap");
  for (let i = 0; i < traffic.length; i++) {
    u32Field(traffic[i]?.ledger, `traffic[${i}].ledger`);
    if (i > 0 && traffic[i].ledger < traffic[i - 1].ledger)
      throw new Error("traffic ledgers must be non-decreasing");
  }
  const cap = policyAmount(policy, "perTxCap");
  const limit = policyAmount(policy, "windowLimit");
  const threshold = policy.approvalThreshold == null
    ? 0n : policyAmount(policy, "approvalThreshold");
  const balance = policy.balance == null
    ? null : policyAmount(policy, "balance");
  // Contract dedupes the allowlist at write time; duplicates in the
  // policy object must not change verdicts (they never could via
  // includes(), but a Set also keeps lookup exact — no substring
  // matches from a stray string allowlist, rejected above).
  const allowlist = new Set(policy.allowlist ?? []);
  let windowStart = policy.startLedger ?? traffic[0]?.ledger ?? 0;
  let spent = 0n;
  let prevSpent = 0n;
  let txCount = 0;
  let prevTxCount = 0;
  const W = BigInt(windowLedgers);
  const verdicts = [];
  const byCode = {};
  let totalSpent = 0n;
  // Per-merchant sub-budgets + buckets, mirroring the contract: every
  // successful spend records into the merchant's bucket cap or no cap
  // (so a cap in the policy counts earlier traffic), buckets decay
  // with the same weighted two-bucket rule, and a bucket's roll is
  // only persisted by a successful spend — a denial leaves the
  // stored bucket untouched, exactly like a failed on-chain tx. A
  // merchant with no bucket yet anchors to the *rolled* global
  // window's phase (validate passes window.window_start_ledger after
  // rolled_window), so all buckets decay in step.
  const merchantCaps = new Map(Object.entries(policy.merchantCaps ?? {})
    .map(([addr, capXlm]) => {
      let v;
      try { v = parseStroops(capXlm); }
      catch (e) { throw new Error(`policy.merchantCaps.${addr}: ${e.message}`); }
      if (v < I128_MIN || v > I128_MAX)
        throw new Error(`policy.merchantCaps.${addr} is outside the contract's i128 range`);
      return [addr, v];
    }));
  const merchantBuckets = new Map(); // addr -> {start, spent, prevSpent}
  const rolledMerchant = (addr, ledger, globalStart) => {
    const b = merchantBuckets.get(addr)
      ?? { start: globalStart, spent: 0n, prevSpent: 0n };
    const { start, rolled } = rollAnchor(b.start, ledger, windowLedgers);
    const mSpent = rolled ? 0n : b.spent;
    const mPrev = rolled === 2 ? 0n : rolled === 1 ? b.spent : b.prevSpent;
    const effective = mSpent + decayed(mPrev, ledger, start, windowLedgers, W);
    return { start, spent: mSpent, prevSpent: mPrev, effective };
  };

  for (const p of traffic) {
    // Negative/zero amounts deny #4 like the contract, not throw;
    // unrepresentable amounts (sub-stroop, junk) deny #4 too — they
    // cannot be submitted as an i128 stroop count at all.
    let amount;
    try { amount = parseStroops(p.amount); }
    catch { amount = -1n; }
    // Weighted rolling window, mirroring the contract: previous window
    // decays linearly, so the boundary does not restore a full budget.
    // Compute the rolled state on a copy and commit it only on ALLOW:
    // a denied payment is a failed tx on-chain and persists nothing,
    // including the window anchor.
    const { start: rStart, rolled } = rollAnchor(windowStart, p.ledger, windowLedgers);
    const rSpent = rolled ? 0n : spent;
    const rPrev = rolled === 2 ? 0n : rolled === 1 ? spent : prevSpent;
    const rTx = rolled ? 0 : txCount;
    const rPrevTx = rolled === 2 ? 0 : rolled === 1 ? txCount : prevTxCount;
    const effectiveSpent = rSpent + decayed(rPrev, p.ledger, rStart, windowLedgers, W);
    const effectiveTx = rTx
      + Number(decayed(BigInt(rPrevTx), p.ledger, rStart, windowLedgers, W));
    const merchantCap = merchantCaps.get(p.to) ?? 0n;
    let code = null;
    if (policy.revoked) code = "REVOKED";
    else if (policy.paused) code = "PAUSED";
    else if (expiresLedger !== 0 && p.ledger > expiresLedger) code = "EXPIRED";
    else if (amount <= 0n) code = "NON_POSITIVE_AMOUNT";
    else if (amount > cap) code = "PER_TX_CAP_EXCEEDED";
    // Self-dealing, same position as the contract: after cap, before
    // allowlist. Only checked for identity fields the caller supplies.
    else if ([policy.agent, policy.owner, policy.vault, policy.token].some((a) => a && a === p.to))
      code = "SELF_DEALING";
    else if (allowlist.size === 0) code = "ALLOWLIST_EMPTY";
    else if (!allowlist.has(p.to)) code = "MERCHANT_NOT_ALLOWED";
    else if (effectiveSpent + amount > limit) code = "WINDOW_BUDGET_EXCEEDED";
    // Merchant sub-budget after the global window, before velocity —
    // same position as the contract's validate(). Non-positive cap =
    // no sub-budget, mirroring its `merchant_cap > 0` guard.
    else if (merchantCap > 0n
      && rolledMerchant(p.to, p.ledger, rStart).effective + amount > merchantCap)
      code = "MERCHANT_CAP_EXCEEDED";
    else if (maxTxs !== 0 && effectiveTx >= maxTxs)
      code = "VELOCITY_EXCEEDED";
    // Balance is the vault's starting balance minus allowed spends;
    // a negative balance (impossible on-chain) denies everything,
    // as validate()'s `balance < amount` would.
    else if (balance != null && amount > balance - totalSpent)
      code = "INSUFFICIENT_VAULT_BALANCE";
    // Approval threshold last, mirroring validate(): #15 only fires
    // when the spend is valid in every other respect. Non-positive
    // threshold = disabled, mirroring its `> 0` guard.
    else if (threshold > 0n && amount > threshold)
      code = "APPROVAL_REQUIRED";

    if (code) {
      byCode[code] = (byCode[code] ?? 0) + 1;
      verdicts.push({ ...p, allowed: false, code });
    } else {
      windowStart = rStart; prevSpent = rPrev; prevTxCount = rPrevTx;
      spent = rSpent + amount;
      txCount = rTx + 1;
      const bucket = rolledMerchant(p.to, p.ledger, rStart);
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
