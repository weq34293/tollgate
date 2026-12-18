// Policy linter: check a vault policy BEFORE deploying/funding it.
//
// simulate.js mirrors the contract's validate() — what a spend would
// do — and explicitly does NOT enforce policy *validity*: an
// impossible-on-chain policy can still be what-if'd. That leaves the
// owner's most likely mistakes uncaught until a deploy tx fails or,
// worse, a guard the owner believes in turns out to be dead:
//
//   errors   — the contract rejects this at construction/setter time
//              (#10 INVALID_POLICY, #12 ALLOWLIST_TOO_LARGE,
//              #13 SELF_DEALING), mirrored rule for rule from
//              contracts/policy-vault/src/lib.rs.
//   warnings — deployable, but a guard can never fire (approval
//              threshold >= per-tx cap means #5 always beats #15; a
//              merchant sub-budget >= the window limit means #7
//              always beats #14), the vault is bricked by an empty
//              allowlist, or the window budget is unreachable under
//              the velocity limit. Each warning names the real
//              effective ceiling so the owner funds the number they
//              meant, not the number they typed.
//
// Pure and offline: no keys, no network. Amounts are exact stroops
// (BigInt); identity checks (self-dealing, collapse) apply to
// whichever of owner/agent/vault/token the caller supplies.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const U32_MAX = 4294967295;
const MAX_MERCHANTS = 64; // contract MAX_MERCHANTS
const I128_MAX = 2n ** 127n - 1n;

// Signed XLM decimal -> stroops, exact. Same acceptance as
// simulate.js (exponent form, ".5", trailing zeros) so a policy that
// simulates also lints; sub-stroop precision throws.
function parseStroops(value) {
  let s;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("not a finite amount");
    s = String(value);
  } else if (typeof value === "string") {
    s = value.trim();
  } else {
    throw new Error("amount must be a number or decimal string");
  }
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) throw new Error(`amount ${s} is not a valid XLM amount`);
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? m[4] ?? "";
  const digits = intPart + fracPart;
  if (/^0*$/.test(digits)) return 0n;
  const shift = (m[5] === undefined ? 0 : Number(m[5])) - fracPart.length + 7;
  if (shift > 10000 || shift < -10000) throw new Error(`amount ${s} is out of range`);
  let stroops;
  if (shift >= 0) {
    stroops = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const cut = digits.length + shift;
    if (cut <= 0 || /[^0]/.test(digits.slice(cut)))
      throw new Error(`amount ${s} is not representable in stroops (max 7 decimals)`);
    stroops = BigInt(digits.slice(0, cut));
  }
  return m[1] === "-" ? -stroops : stroops;
}

const fmt = (stroops) => {
  const v = BigInt(stroops);
  const sign = v < 0n ? "-" : "";
  const a = v < 0n ? -v : v;
  const frac = (a % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return sign + (a / 10_000_000n).toString() + (frac ? `.${frac}` : "");
};

/**
 * policy: same shape as simulate() — { perTxCap, windowLimit,
 * windowLedgers, maxTxsPerWindow?, approvalThreshold?, allowlist,
 * merchantCaps?, expiresLedger?, balance?, owner?, agent?, vault?,
 * token? } (amounts XLM decimal). opts.currentLedger enables the
 * expiry checks the constructor makes against the live ledger.
 * Returns { ok, findings: [{severity, code, field, message, fix,
 * onChainError?}], summary } — ok means no errors (warnings allowed).
 */
export function lintPolicy(policy, { currentLedger = null } = {}) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("policy must be an object");
  if (currentLedger != null
    && (!Number.isInteger(currentLedger) || currentLedger < 0 || currentLedger > U32_MAX))
    throw new Error("currentLedger must be a u32 ledger sequence");

  const findings = [];
  const add = (severity, code, field, message, fix, onChainError) =>
    findings.push({ severity, code, field, message, fix,
      ...(onChainError ? { onChainError } : {}) });

  // Amount fields: parse once, report unrepresentable as an error and
  // skip dependent comparisons for that field (null).
  const amount = (field, required) => {
    if (policy[field] == null) {
      if (required) add("error", "AMOUNT_NOT_IN_STROOPS", field,
        `${field} is missing`, `set ${field} to an XLM decimal (max 7 decimals)`, 10);
      return null;
    }
    try {
      const v = parseStroops(policy[field]);
      if (v > I128_MAX || v < -I128_MAX - 1n) throw new Error("outside i128 range");
      return v;
    } catch (e) {
      add("error", "AMOUNT_NOT_IN_STROOPS", field,
        `${field}: ${e.message}`, `set ${field} to an XLM decimal (max 7 decimals)`, 10);
      return null;
    }
  };
  const cap = amount("perTxCap", true);
  const limit = amount("windowLimit", true);
  const threshold = amount("approvalThreshold", false);
  const balance = amount("balance", false);

  // Constructor / update_limits rules (#10), verbatim.
  if (cap != null && cap <= 0n)
    add("error", "PER_TX_CAP_NOT_POSITIVE", "perTxCap",
      `perTxCap is ${fmt(cap)} XLM; the constructor rejects per_tx_cap <= 0`,
      "set a positive per-tx cap", 10);
  if (cap != null && limit != null && limit < cap)
    add("error", "WINDOW_LIMIT_BELOW_PER_TX_CAP", "windowLimit",
      `windowLimit ${fmt(limit)} < perTxCap ${fmt(cap)} XLM; the constructor rejects window_limit < per_tx_cap`,
      "raise windowLimit to at least perTxCap", 10);
  if (threshold != null && threshold < 0n)
    add("error", "APPROVAL_THRESHOLD_NEGATIVE", "approvalThreshold",
      `approvalThreshold is ${fmt(threshold)} XLM; negative thresholds are rejected (0 disables the tier)`,
      "set approvalThreshold >= 0 (0 = no approval tier)", 10);
  const windowLedgers = policy.windowLedgers;
  if (!Number.isInteger(windowLedgers) || windowLedgers < 1 || windowLedgers > U32_MAX)
    add("error", "WINDOW_LEDGERS_INVALID", "windowLedgers",
      `windowLedgers ${JSON.stringify(windowLedgers)} is not a positive u32; the constructor rejects window_ledgers == 0`,
      "set windowLedgers to the window length in ledgers (~17280/day)", 10);
  const maxTxs = policy.maxTxsPerWindow ?? 0;
  if (!Number.isInteger(maxTxs) || maxTxs < 0 || maxTxs > U32_MAX)
    add("error", "MAX_TXS_INVALID", "maxTxsPerWindow",
      `maxTxsPerWindow ${JSON.stringify(policy.maxTxsPerWindow)} is not a u32 (0 = no velocity limit)`,
      "set maxTxsPerWindow to a non-negative integer (0 = unlimited)", 10);
  const expires = policy.expiresLedger ?? 0;
  if (!Number.isInteger(expires) || expires < 0 || expires > U32_MAX)
    add("error", "EXPIRES_LEDGER_INVALID", "expiresLedger",
      `expiresLedger ${JSON.stringify(policy.expiresLedger)} is not a u32 (0 = never expires)`,
      "set expiresLedger to a ledger sequence or 0", 10);
  else if (expires !== 0 && currentLedger != null && expires <= currentLedger)
    add("error", "ALREADY_EXPIRED", "expiresLedger",
      `expiresLedger ${expires} <= current ledger ${currentLedger}; deploying an already-expired vault is rejected`,
      "pick a future expiresLedger or 0 for no expiry", 10);
  else if (expires !== 0 && currentLedger != null
    && Number.isInteger(windowLedgers) && windowLedgers >= 1
    && expires - currentLedger < windowLedgers)
    add("warning", "EXPIRY_WITHIN_ONE_WINDOW", "expiresLedger",
      `vault expires in ${expires - currentLedger} ledgers, less than one ${windowLedgers}-ledger window — the budget never gets a full window`,
      "extend expiresLedger or shorten the window if that is intended");

  // Identity collapse (#10): owner/agent/token/vault all distinct.
  const ids = ["owner", "agent", "token", "vault"]
    .filter((k) => typeof policy[k] === "string" && policy[k]);
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++)
      if (policy[ids[i]] === policy[ids[j]])
        add("error", "IDENTITY_COLLAPSE", ids[j],
          `${ids[i]} and ${ids[j]} are the same address; the constructor requires owner/agent/token/vault distinct`,
          `use a distinct address for ${ids[j]}`, 10);
  const selfDealing = new Set(ids.map((k) => policy[k]));

  // Allowlist: set_allowlist dedupes, then caps at 64, rejects
  // self-dealing entries whole-list (#12/#13).
  let allowlist = [];
  if (policy.allowlist != null && !Array.isArray(policy.allowlist)) {
    add("error", "ALLOWLIST_INVALID", "allowlist",
      "allowlist must be an array of addresses",
      "pass allowlist as an array of merchant addresses", 10);
  } else {
    allowlist = policy.allowlist ?? [];
    const bad = allowlist.filter((a) => typeof a !== "string" || !a);
    if (bad.length)
      add("error", "ALLOWLIST_INVALID", "allowlist",
        `allowlist has ${bad.length} non-address entr${bad.length === 1 ? "y" : "ies"}`,
        "every allowlist entry must be an address string", 10);
    const unique = [...new Set(allowlist.filter((a) => typeof a === "string" && a))];
    if (unique.length > MAX_MERCHANTS)
      add("error", "ALLOWLIST_TOO_LARGE", "allowlist",
        `${unique.length} unique merchants exceeds the ${MAX_MERCHANTS}-merchant cap`,
        "remove merchants or split agents across vaults (max 64 per vault)", 12);
    if (unique.length < allowlist.length - bad.length)
      add("warning", "ALLOWLIST_DUPLICATES", "allowlist",
        `allowlist has ${allowlist.length - bad.length - unique.length} duplicate entr${allowlist.length - bad.length - unique.length === 1 ? "y" : "ies"}; the contract dedupes, so the effective size is ${unique.length}`,
        "drop the duplicates so the list reads as the contract stores it");
    for (const a of unique)
      if (selfDealing.has(a))
        add("error", "ALLOWLIST_SELF_DEALING", "allowlist",
          `allowlist contains ${a}, which is the owner/agent/vault/token; set_allowlist rejects the whole list`,
          "remove self-dealing entries from the allowlist", 13);
    if (unique.length === 0)
      add("warning", "ALLOWLIST_EMPTY", "allowlist",
        "allowlist is empty (default-deny): every spend denies #11 ALLOWLIST_EMPTY until a merchant is added",
        "allowlist at least one merchant before funding, unless a locked vault is intended", 11);
    allowlist = unique;
  }

  // Merchant sub-budgets: set_merchant_cap rules (#10 negative,
  // #13 self-dealing) + dead/dormant caps.
  const caps = policy.merchantCaps ?? {};
  if (typeof caps !== "object" || Array.isArray(caps)) {
    add("error", "MERCHANT_CAPS_INVALID", "merchantCaps",
      "merchantCaps must map merchant address to cap XLM",
      "pass merchantCaps as an object {address: capXlm}", 10);
  } else {
    for (const [merchant, capXlm] of Object.entries(caps)) {
      let v;
      try { v = parseStroops(capXlm); }
      catch (e) {
        add("error", "AMOUNT_NOT_IN_STROOPS", `merchantCaps.${merchant}`,
          `merchantCaps.${merchant}: ${e.message}`,
          "set the merchant cap to an XLM decimal (max 7 decimals)", 10);
        continue;
      }
      if (selfDealing.has(merchant))
        add("error", "MERCHANT_CAP_SELF_DEALING", `merchantCaps.${merchant}`,
          `cap set on ${merchant}, which is the owner/agent/vault/token; set_merchant_cap rejects it`,
          "only cap independent merchants", 13);
      else if (v < 0n)
        add("error", "MERCHANT_CAP_NEGATIVE", `merchantCaps.${merchant}`,
          `merchant cap is ${fmt(v)} XLM; negative caps are rejected (0 clears the cap)`,
          "set the merchant cap >= 0 (0 = no sub-budget)", 10);
      else if (v > 0n && limit != null && v >= limit)
        add("warning", "MERCHANT_CAP_DEAD", `merchantCaps.${merchant}`,
          `merchant cap ${fmt(v)} >= windowLimit ${fmt(limit)} XLM: the global window check (#7) always fires before the sub-budget (#14), so this cap never binds`,
          "lower the merchant cap below windowLimit for it to bind");
      else if (v > 0n && !allowlist.includes(merchant))
        add("warning", "MERCHANT_CAP_NOT_ALLOWLISTED", `merchantCaps.${merchant}`,
          `cap pre-configured for ${merchant}, which is not allowlisted: legal, but dormant — and a set_allowlist replacement that drops a merchant clears its cap`,
          "allowlist the merchant, or expect the cap to sit unused");
    }
  }

  // Dead approval tier: #15 is checked after #5, so a threshold at or
  // above the per-tx cap can never be reached by an allowed amount.
  if (threshold != null && threshold > 0n && cap != null && threshold >= cap)
    add("warning", "APPROVAL_TIER_DEAD", "approvalThreshold",
      `approvalThreshold ${fmt(threshold)} >= perTxCap ${fmt(cap)} XLM: amounts above the threshold already deny #5 PER_TX_CAP_EXCEEDED, so #15 APPROVAL_REQUIRED can never fire and no spend will ever queue for approval`,
      "lower approvalThreshold below perTxCap for a live approval tier");

  // Velocity vs budget: maxTxs x perTxCap is the real per-window
  // ceiling when it undercuts windowLimit.
  let ceiling = limit;
  if (Number.isInteger(maxTxs) && maxTxs > 0 && cap != null && limit != null) {
    const velocityCeiling = BigInt(maxTxs) * cap;
    if (velocityCeiling < limit) {
      ceiling = velocityCeiling;
      add("warning", "WINDOW_BUDGET_UNREACHABLE", "maxTxsPerWindow",
        `velocity caps the window at ${maxTxs} txs x ${fmt(cap)} = ${fmt(velocityCeiling)} XLM, below windowLimit ${fmt(limit)}: the effective per-window ceiling is ${fmt(velocityCeiling)} XLM, not ${fmt(limit)}`,
        "raise maxTxsPerWindow or perTxCap, or lower windowLimit to the ceiling you mean");
    }
  }

  if (balance != null && cap != null && balance === 0n)
    add("warning", "BALANCE_ZERO", "balance",
      "vault balance is 0: every spend denies #9 INSUFFICIENT_VAULT_BALANCE until funded",
      "fund the vault before expecting spends to land", 9);
  else if (balance != null && cap != null && balance < cap)
    add("warning", "BALANCE_BELOW_PER_TX_CAP", "balance",
      `balance ${fmt(balance)} < perTxCap ${fmt(cap)} XLM: no cap-sized spend can land (#9); the effective per-tx ceiling is the balance`,
      "top up the vault or lower perTxCap", 9);

  const errors = findings.filter((f) => f.severity === "error").length;
  return {
    ok: errors === 0,
    errors,
    warnings: findings.length - errors,
    findings,
    summary: {
      perTxCapStroops: cap?.toString() ?? null,
      windowLimitStroops: limit?.toString() ?? null,
      effectiveWindowCeilingStroops: ceiling?.toString() ?? null,
      allowlistSize: allowlist.length,
    },
  };
}

export function parseLintArgs(argv) {
  const out = { file: null, strict: false, json: false, currentLedger: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strict") out.strict = true;
    else if (a === "--json") out.json = true;
    else if (a === "--current-ledger") {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < 0) throw new Error("--current-ledger needs a ledger number");
      out.currentLedger = v;
    } else if (a.startsWith("--")) throw new Error(`unknown argument ${a}`);
    else if (out.file == null) out.file = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseLintArgs(argv);
  const raw = args.file && args.file !== "-"
    ? readFileSync(args.file, "utf8")
    : readFileSync(0, "utf8");
  let policy;
  try { policy = JSON.parse(raw); }
  catch (e) { throw new Error(`policy JSON does not parse: ${e.message}`); }
  const r = lintPolicy(policy, { currentLedger: args.currentLedger });
  if (args.json) {
    console.log(JSON.stringify(r, null, 2));
  } else if (!r.findings.length) {
    console.log(`policy OK: per-tx cap ${fmt(r.summary.perTxCapStroops)} XLM, ` +
      `effective window ceiling ${fmt(r.summary.effectiveWindowCeilingStroops)} XLM, ` +
      `${r.summary.allowlistSize} merchant(s) allowlisted`);
  } else {
    for (const f of r.findings)
      console.log(`${f.severity.toUpperCase()} ${f.code} (${f.field}): ${f.message}\n  fix: ${f.fix}`);
    console.log(`${r.errors} error(s), ${r.warnings} warning(s)`);
  }
  if (r.errors || (args.strict && r.warnings)) process.exitCode = 1;
  return r;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e) => { console.error(e.message); process.exit(2); });
