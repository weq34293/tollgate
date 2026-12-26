// The one exact XLM-decimal <-> stroops conversion, shared by the
// live client (vault.js), the simulator, and the policy linter/diff.
// Representation must never change a verdict: a policy amount that
// lints and simulates must be spendable in the same form, so every
// layer parses through here instead of keeping its own regex (the
// vault's old strict parser rejected 1 stroop as a JS number —
// String(0.0000001) is "1e-7" — while simulate/lint accepted it).
// Pure and offline: no SDK, no network.
import { termSafe } from "./term-safe.js";

export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;

// Magnitude bound, checked before any BigInt is allocated: amount
// strings arrive from the agent side of the gate (policy JSON, MCP
// spend args, dashboard preview), and digit count was unbounded — a
// 1M-digit integer parsed into a 1M-digit BigInt (~0.6 s, worse than
// linear), and an exponent cancelling a 1M-digit fraction slipped the
// old shift guard the same way. 128 significant/result digits is far
// past the i128 stroop range (39 digits), so amounts merely beyond
// i128 still parse and the downstream layer names that bound; only
// absurd magnitudes fail here, named, before allocation. Zero padding
// is not magnitude and never counts against the bound.
const MAX_AMOUNT_DIGITS = 128;

// Errors name the amount without echoing it whole: a 1M-char input
// used to produce a 1M-char message into lint findings/logs/JSON.
// Seed/credentialed-URL shapes redact before truncation (mirrors
// lint.js redactShapes seedOnly): truncation alone left a seed
// pasted as an amount as a 32-char prefix, which downstream
// sanitizeErrorText redacted but raw surfaces (buildNotification,
// fmtStroops, this module's public API) echoed verbatim
// (2026-12-26 probe). The length suffix still names the original
// input size.
// Honest amount text (digits/sign/dot/exponent, short junk) never
// matches either shape and passes through unchanged.
// Control/bidi/zero-width chars escape through term-safe.js —
// the one escape set lint.js termSafe uses, imported from the
// leaf module both share (a duplicated regex here drifted
// independently; unified 2026-12-26, honest bytes unchanged).
// They rode the raw error verbatim — ANSI ESC, NUL/BEL, a
// forged log line after \n, CR overwrite, bidi override — into
// every surface that prints the message unsanitized (this
// module's public API, fmtStroops, buildNotification)
// (2026-12-26 probe). The seed/URL redaction above stays local
// and deliberately differs from lint's redactShapes: the
// unbounded S-run shape covers the 32-char truncation prefix
// this echo produces, where lint's bounded shape protects
// honest G... addresses from half-redaction. The length cap
// applies to the escaped text so a control-heavy input cannot
// expand past it; the suffix still names the original size.
const showAmount = (s) => {
  const r = termSafe(s.replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\/\/[^\s/@]+:[^\s/@]+@\S+/g, "[url]")
    .replace(/S[A-Z2-7]{31,}/g, "[strkey]"));
  return s.length <= 48 && r.length <= 48
    ? r : `${r.slice(0, 32)}…(${s.length} chars)`;
};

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
  if (!m) throw new Error(`amount ${showAmount(s)} is not a valid XLM amount`);
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? m[4] ?? "";
  const digits = intPart + fracPart;
  // Significant digits only: strip zero padding (linear scan) so a
  // padded-but-small amount stays exact and padding cannot smuggle
  // magnitude past the bound below.
  let first = 0;
  while (first < digits.length && digits[first] === "0") first++;
  if (first === digits.length) return 0n;
  let last = digits.length - 1;
  while (digits[last] === "0") last--;
  const sig = digits.slice(first, last + 1);
  const trailingZeros = digits.length - 1 - last;
  // Exponent: an 11+-digit exponent cannot be cancelled by any
  // in-memory digit count, so it is out of range without ever
  // materialising it as a float (Number("1e" + "9"*400) is Infinity)
  // or a BigInt (quadratic on a giant exponent string).
  let exponent = 0;
  if (m[5] !== undefined) {
    const expDigits = m[5].replace(/^[+-]?0*/, "");
    if (expDigits.length > 10)
      throw new Error(`amount ${showAmount(s)} is out of range`);
    exponent = Number(m[5]);
  }
  // stroops = sig * 10^(exponent - fracDigits + 7 + trailingZeros)
  const shift = exponent - fracPart.length + 7 + trailingZeros;
  if (sig.length > MAX_AMOUNT_DIGITS ||
      sig.length + shift > MAX_AMOUNT_DIGITS || shift < -MAX_AMOUNT_DIGITS)
    throw new Error(`amount ${showAmount(s)} is out of range`);
  if (shift < 0)
    // sig ends in a non-zero digit below stroop precision.
    throw new Error(`amount ${showAmount(s)} is not representable in stroops (max 7 decimals)`);
  const stroops = BigInt(sig) * 10n ** BigInt(shift);
  return m[1] === "-" ? -stroops : stroops;
}

/** XLM decimal string/number -> stroops for a contract call:
 *  non-negative (zero clears a cap/threshold) and within the i128
 *  the contract takes, so an oversized amount fails here with a
 *  named bound instead of an opaque SDK encoding error downstream. */
export function toStroops(amount) {
  const stroops = parseStroops(amount);
  if (stroops < 0n)
    throw new Error(`amount ${showAmount(String(amount))} is not a valid XLM amount (must not be negative)`);
  if (stroops > I128_MAX)
    throw new Error(`amount ${showAmount(String(amount))} exceeds the contract's i128 range`);
  return stroops;
}

/** Stroops (BigInt, integer number, or integer string) -> exact XLM
 *  decimal string. Non-integer input throws instead of truncating.
 *  Same magnitude bound as parseStroops, checked before allocation
 *  or rendering: stroops strings reach here from untrusted
 *  RPC/Horizon/indexer decoding (dashboard amt(), audit report),
 *  and a 1M-digit string used to allocate a 1M-digit BigInt
 *  (~0.63 s, superlinear) and render a 1M-char amount into the
 *  fleet page/report; a giant BigInt rendered the same. 128
 *  significant digits is far past i128 stroops (39), so values
 *  merely beyond i128 still format exactly and toStroops names
 *  that bound; zero padding is not magnitude and stays exact. */
const MAX_STROOPS_MAGNITUDE = 10n ** BigInt(MAX_AMOUNT_DIGITS);
export function fromStroops(stroops) {
  let v;
  if (typeof stroops === "bigint") v = stroops;
  else if (typeof stroops === "number" && Number.isInteger(stroops)) v = BigInt(stroops);
  else if (typeof stroops === "string" && /^[+-]?\d+$/.test(stroops.trim())) {
    const s = stroops.trim();
    const sig = s.replace(/^[+-]?0*/, "");
    if (sig.length > MAX_AMOUNT_DIGITS)
      throw new Error(`stroops ${showAmount(s)} is out of range`);
    v = sig === "" ? 0n : BigInt((s.startsWith("-") ? "-" : "") + sig);
  } else {
    // Echo only primitives whose String() runs no user code: an
    // object amount's toString/valueOf/Symbol.toPrimitive (or a
    // toString getter, an array element's, a String object's seed
    // content) executed here and its return rode the error as a
    // 32-char seed prefix, at every ungated caller — fmtStroops,
    // buildNotification's amount, dashboard window/budget/
    // merchant-window/pending amounts and history-row amt()
    // (2026-12-26 probe; only dashboard policyFromState gated).
    // Symbol descriptions and function source echoed the same way.
    // parseStroops/toStroops need no gate: they type-check first
    // and only number/string primitives reach their echoes.
    const shown = typeof stroops === "string"
        || typeof stroops === "number" || typeof stroops === "boolean"
        || stroops == null
      ? showAmount(String(stroops)) : "(value not echoed)";
    throw new Error(`stroops ${shown} is not an integer`);
  }
  // BigInt comparison reads bit length first, so this stays O(1)-ish
  // even when the caller already allocated a giant value; the error
  // never stringifies it whole.
  if (v >= MAX_STROOPS_MAGNITUDE || v <= -MAX_STROOPS_MAGNITUDE)
    throw new Error(`stroops value is out of range (max ${MAX_AMOUNT_DIGITS} digits)`);
  if (v < 0n) return "-" + fromStroops(-v);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
