// The one exact XLM-decimal <-> stroops conversion, shared by the
// live client (vault.js), the simulator, and the policy linter/diff.
// Representation must never change a verdict: a policy amount that
// lints and simulates must be spendable in the same form, so every
// layer parses through here instead of keeping its own regex (the
// vault's old strict parser rejected 1 stroop as a JS number —
// String(0.0000001) is "1e-7" — while simulate/lint accepted it).
// Pure and offline: no SDK, no network.

export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;

/** Signed XLM decimal -> stroops BigInt, exact. Accepts exponent
 *  form ("1e-7", how JS prints one stroop as a number), ".5", "1.",
 *  a leading "+", surrounding whitespace, and trailing zeros past
 *  7 decimals ("1.00000000" is exactly 1). Anything not exactly
 *  representable in stroops (sub-stroop precision, junk, non-finite
 *  numbers, non-number/string types) throws. */
export function parseStroops(value) {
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
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? m[4] ?? "";
  const digits = intPart + fracPart;
  if (/^0*$/.test(digits)) return 0n;
  // stroops = digits * 10^(exponent - fracDigits + 7)
  const shift = (m[5] === undefined ? 0 : Number(m[5])) - fracPart.length + 7;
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
  return m[1] === "-" ? -stroops : stroops;
}

/** XLM decimal string/number -> stroops for a contract call:
 *  non-negative (zero clears a cap/threshold) and within the i128
 *  the contract takes, so an oversized amount fails here with a
 *  named bound instead of an opaque SDK encoding error downstream. */
export function toStroops(amount) {
  const stroops = parseStroops(amount);
  if (stroops < 0n)
    throw new Error(`amount ${amount} is not a valid XLM amount (must not be negative)`);
  if (stroops > I128_MAX)
    throw new Error(`amount ${amount} exceeds the contract's i128 range`);
  return stroops;
}

/** Stroops (BigInt, integer number, or integer string) -> exact XLM
 *  decimal string. Non-integer input throws instead of truncating. */
export function fromStroops(stroops) {
  let v;
  if (typeof stroops === "bigint") v = stroops;
  else if (typeof stroops === "number" && Number.isInteger(stroops)) v = BigInt(stroops);
  else if (typeof stroops === "string" && /^[+-]?\d+$/.test(stroops.trim()))
    v = BigInt(stroops.trim());
  else throw new Error(`stroops ${stroops} is not an integer`);
  if (v < 0n) return "-" + fromStroops(-v);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
