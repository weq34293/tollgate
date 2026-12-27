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
//              allowlist, the window budget is unreachable under
//              the velocity limit, or every merchant is sub-capped
//              and the caps sum below the window ceiling. Each
//              warning names the real
//              effective ceiling so the owner funds the number they
//              meant, not the number they typed.
//
// Pure and offline: no keys, no network. Amounts are exact stroops
// (BigInt); identity checks (self-dealing, collapse) apply to
// whichever of owner/agent/vault/token the caller supplies.
//
// Address fields also get full StrKey validation (below): a typo'd
// merchant address that passes a shape check would deploy fine and
// then deny every spend #8, or worse, allowlist a stranger.
import { readStdinBounded, readTextFileBounded } from "./safe-read.js";
import { types } from "node:util";
import { parseStroops, fromStroops } from "./amount.js";
import { termSafe } from "./term-safe.js";
import { pathToFileURL } from "node:url";

const U32_MAX = 4294967295;
const MAX_MERCHANTS = 64; // contract MAX_MERCHANTS
const I128_MAX = 2n ** 127n - 1n;

// Amounts parse through amount.js, the same exact parser the live
// client and simulator use, so a policy that lints also simulates
// and spends in the same representation. Re-exported for diff/tests.
export { parseStroops } from "./amount.js";

// --- Endpoint network discipline (shared) ---------------------------
// Tollgate signs testnet only (passphrase hardcoded), so an
// endpoint that provably serves another network is never an
// honest config — it is a misconfiguration or a hijacked env
// var silently reading mainnet state as testnet fact (Horizon
// denial history, RPC simulations) or receiving the facilitator
// apiKey + signed payload. Provably-non-testnet hosts refuse
// named instead of warning: a warning from a library
// constructor is invisible or corrupts MCP's stdout protocol,
// and junk config already refuses named at startup. Unknown
// hosts stay allowed: an operator's own provider / self-hosted
// private testnet node is a trust decision, indistinguishable
// by name from a lookalike (testnet.evil.com), so refusing by
// name would break BYO endpoints without stopping a hostile
// one. Provable means: an official stellar.org host other than
// the three testnet endpoints, or a DNS label naming
// mainnet/futurenet/pubnet as a token (mainnet.*,
// soroban-mainnet.*, mainnet-rpc.*). Mirrored in
// scripts/lib-endpoints.sh (same host rule, same wording).
const TESTNET_STELLAR_HOSTS = new Set([
  "soroban-testnet.stellar.org",
  "horizon-testnet.stellar.org",
  "friendbot.stellar.org",
]);
export function isNonTestnetHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if ((host === "stellar.org" || host.endsWith(".stellar.org"))
      && !TESTNET_STELLAR_HOSTS.has(host)) return true;
  return host.split(".").some((label) =>
    /^(?:mainnet|futurenet|pubnet)(?:-|$)/.test(label)
    || /-(?:mainnet|futurenet|pubnet)$/.test(label));
}
/** Named refusal for a provably non-testnet endpoint host;
 *  `label` names the config surface, value never echoed. */
export function assertTestnetHost(url, label) {
  if (isNonTestnetHost(url.hostname)) {
    throw new Error(
      `${label} points at a non-testnet Stellar host ` +
      `(mainnet/futurenet/pubnet); Tollgate signs testnet only, ` +
      `so this is a misconfiguration or a hijacked endpoint — ` +
      `refusing instead of silently using another network as ` +
      `testnet (value not echoed)`);
  }
}

// --- StrKey validation (pure JS, no dependency) ---------------------
// Stellar StrKey = base32 (RFC 4648, no padding) of
// versionByte || payload || crc16Xmodem(versionByte || payload),
// checksum little-endian. Account (G...) and contract (C...) payloads
// are 32 bytes => 56 chars; muxed account (M...) payload is
// 32-byte key + 8-byte id => 69 chars.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STRKEY_TYPES = new Map([
  [6 << 3, { kind: "account", label: "account (G...)", payload: 32 }],
  [2 << 3, { kind: "contract", label: "contract (C...)", payload: 32 }],
  [12 << 3, { kind: "muxed", label: "muxed account (M...)", payload: 40 }],
  [18 << 3, { kind: "secret", label: "secret seed (S...)", payload: 32 }],
]);

function crc16Xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32Decode(s) {
  const out = [];
  let bits = 0, acc = 0;
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  // Spare trailing bits must be zero (canonical encoding).
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

/**
 * Validate one StrKey string. Returns { kind } for a well-formed
 * account/contract/muxed/secret StrKey, else { error } where error is
 * "format" (not base32 / wrong length / non-canonical), "checksum",
 * or "type" (decodable but a version byte that is not an address
 * type we recognise — secret seeds included via kind "secret").
 */
export function checkStrKey(value) {
  if (typeof value !== "string" || !value) return { error: "format" };
  // Honest StrKeys are 56/69 chars; past a plausible length the
  // decode is pure caller-sized work with an always-error
  // verdict (2026-12-26 probe: 10M chars, ~0.5 s). Refuse
  // before decoding; unknown-version classification only
  // applies at plausible lengths.
  if (value.length > 1024) return { error: "format" };
  const raw = base32Decode(value);
  if (!raw || raw.length < 3) return { error: "format" };
  const type = STRKEY_TYPES.get(raw[0]);
  if (!type) return { error: "type", version: raw[0] };
  if (raw.length !== 1 + type.payload + 2) return { error: "format" };
  const body = raw.subarray(0, raw.length - 2);
  const stored = raw[raw.length - 2] | (raw[raw.length - 1] << 8);
  // Kind is known from the version byte even when the checksum
  // fails, so callers can report wrong-type (e.g. a secret seed in
  // an address field) ahead of the checksum error.
  if (crc16Xmodem(body) !== stored) return { error: "checksum", kind: type.kind };
  return { kind: type.kind };
}

// Render an untrusted field value for a finding/refusal message.
// Only string/number/boolean primitives (and null/undefined) are
// echoed, through the sanitize(termSafe(JSON.stringify)) pipeline:
// a seed pasted as a numeric/bool field value rode this echo whole
// into findings/diff errors before sanitize joined, and sanitize
// alone was not enough — it runs after JSON.stringify, so an evil
// value's toJSON ran first and its marker rode the message, a
// throwing toJSON fell back to String(v) (running toString too),
// BigInt/circular values crashed unnamed, and Symbol/function
// values echoed their description/source (2026-12-26 probe).
// Everything else names "(value not echoed)" and no user code
// runs; honest primitives render byte-identical to the JSON era
// (null/undefined/NaN/Infinity still "unknown error" via
// sanitizeErrorText). simulate/intent/demo-env route their
// boolean/amount/host/deployment echoes through this same gate.
export const showValue = (v) =>
  v == null || typeof v === "string" || typeof v === "number"
      || typeof v === "boolean"
    ? sanitizeErrorText(termSafe(JSON.stringify(v)))
    : "(value not echoed)";

// Render a policy-derived string (unknown field name, merchantCaps
// key, address) into a human line without terminal injection.
// The recipe lives in term-safe.js, shared with amount.js's
// error echo (one escape set, no drifting copy); re-exported
// here where every consumer already imports it from.
export { termSafe };

// Redact the secret shapes from rendered text: URLs (a pasted
// credentialed webhook/RPC URL leaks its password) and StrKey
// shapes. sanitizeErrorText (below) redacts S and C shapes alike;
// echoArg passes seedOnly so public C/G ids an operator must debug
// (a checksum-typo contractId in a registry got value) stay
// readable while an S seed never rides a refusal. The bounded
// 32-char form covers truncated pastes (amount.js showAmount
// prefixes, cap-straddling values); bounded both sides so an
// honest G... address is never half-redacted.
const redactShapes = (text, seedOnly = false) => text
  .replace(/https?:\/\/\S+/gi, "[url]")
  .replace(/\/\/[^\s/@]+:[^\s/@]+@\S+/g, "[url]")
  .replace(seedOnly
    ? /S[A-Z2-7]{55}|(?<![A-Z2-7])S[A-Z2-7]{31}(?![A-Z2-7])/g
    : /[SC][A-Z2-7]{55}|(?<![A-Z2-7])[SC][A-Z2-7]{31}(?![A-Z2-7])/g,
    "[strkey]");

// Echo one operator-supplied argument/value (argv flag, illegal
// flag value, env value, argv-derived path, registry got value)
// into a refusal or log line: termSafe, seed/URL redaction, plus a
// length cap — a multi-KB pasted value echoed whole floods the
// terminal/log the refusal lands in and buries the actual error,
// and a seed pasted as a registry field or flag value rode the
// refusal whole before redaction joined (2026-12-24 probe).
// Redact before the cap so a credentialed URL straddling the cap
// cannot leak its password fragment. Short printable values
// (every honest flag typo, format name, public id and ordinary
// path) pass byte-identical.
export const echoArg = (v) => {
  const s = redactShapes(termSafe(v), true);
  const chars = [...s];
  return chars.length > 200
    ? `${chars.slice(0, 200).join("")}…(${chars.length} chars)` : s;
};

// A realm's Object.prototype (local or cross-realm): null-
// prototyped, carrying a constructor named Object whose
// prototype it is. Field walks stop before it — global
// Object.prototype pollution is not a field of the object
// being read (2026-12-26 probe: polluted paused/revoked/
// allowlist/currentLedger flipped lint verdicts and a
// pollution getter executed; a cross-realm plain object's
// realm prototype was walked and its __proto__ accessor
// frozen as an own field). A class extending null is not
// one: its constructor is the class.
export const isRealmObjectPrototype = (proto) => {
  try {
    if (!proto || Object.getPrototypeOf(proto) !== null) return false;
    const ctor = Object.getOwnPropertyDescriptor(proto,
      "constructor")?.value;
    return typeof ctor === "function" && ctor.name === "Object"
      && ctor.prototype === proto;
  } catch { return false; }
};
// Read one known field without Object.prototype pollution:
// own/inherited (class prototype) fields read as before,
// accessor once with the object as receiver; a field only
// pollution carries reads absent. Bounded against
// getPrototypeOf traps minting fresh prototypes.
export const fieldValue = (obj, key) => {
  if (!obj || (typeof obj !== "object" && typeof obj !== "function"))
    return undefined;
  const seen = new Set();
  for (let o = obj; o && !isRealmObjectPrototype(o);
       o = Object.getPrototypeOf(o)) {
    if (seen.has(o) || seen.size >= 100)
      throw new Error("prototype chain too deep");
    seen.add(o);
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return "value" in d ? d.value : obj[key];
  }
  return undefined;
};

// Shadow Object.prototype pollution on a plain copy/array:
// every non-standard own key of Object.prototype (pollution
// present at snapshot time) becomes a non-enumerable undefined
// own field, so absent fields read absent — without reading
// the polluted value/getter. toJSON is pre-shadowed by
// default, pollution or not (2026-12-26 post-snapshot probe):
// it is the one key JSON.stringify consults through the
// prototype chain, so a toJSON polluted only AFTER construction
// hijacked every returned payload/result at the caller's later
// stringify, and a facilitator request array under pre-existing
// pollution sent the polluted shape. The shadow is invisible
// to JSON bytes, keys, spread, inspect and deepStrictEqual
// (pinned); an own enumerable toJSON data field is honest JSON
// data and is never shadowed over. The one exception is
// snapshotObject's internal boundary copy (preShadow=false):
// its ownKeys shape is pinned by the field-budget boundary and
// field-whitelist consumers, and its consumers guard at their
// own JSON boundary (notify payload walk, facilitator
// null-prototype copy, jsonSafeValue) — a direct stringify of
// the raw snapshot under later pollution is the documented
// bound. Arbitrary absent fields
// cannot be pre-shadowed (infinite vocabulary; a null-prototype
// copy broke deepStrictEqual consumers) — verdict reads use
// fieldValue at read time, which future pollution cannot flip.
// Standard keys stay inherited.
const STANDARD_PROTO_KEYS = new Set(["constructor", "__proto__",
  "__defineGetter__", "__defineSetter__", "__lookupGetter__",
  "__lookupSetter__", "hasOwnProperty", "isPrototypeOf",
  "propertyIsEnumerable", "toString", "valueOf",
  "toLocaleString"]);
export const shadowPollution = (out, preShadow = true) => {
  if (preShadow && !Object.hasOwn(out, "toJSON"))
    Object.defineProperty(out, "toJSON", { value: undefined,
      enumerable: false, writable: true, configurable: true });
  for (const k of Reflect.ownKeys(Object.prototype)) {
    if (STANDARD_PROTO_KEYS.has(k) || Object.hasOwn(out, k))
      continue;
    Object.defineProperty(out, k, { value: undefined,
      enumerable: false, writable: true, configurable: true });
  }
  return out;
};
// Pre-shadow toJSON on every plain node of a tree WE constructed
// (report/dashboard/lint/diff results, notify slack/discord
// payloads, MCP envelopes): the caller stringifies it later,
// possibly after Object.prototype pollution lands. Only plain
// objects/arrays are touched — class instances and caller-owned
// identity objects keep their shape; accessor slots are never
// read. Cycle/DAG-safe; honest bytes unchanged (see above).
export const guardJsonTree = (v, seen = new Set()) => {
  if (!v || typeof v !== "object" || seen.has(v)) return v;
  let proto;
  try { proto = Object.getPrototypeOf(v); } catch { return v; }
  if (!Array.isArray(v) && proto !== null
      && !isRealmObjectPrototype(proto))
    return v;
  seen.add(v);
  try { shadowPollution(v); } catch { return v; }
  for (const k of Reflect.ownKeys(v)) {
    let d;
    try { d = Object.getOwnPropertyDescriptor(v, k); }
    catch { continue; }
    if (d && "value" in d) guardJsonTree(d.value, seen);
  }
  return v;
};
// Static exported trees (MCP TOOLS schemas, DENY_REASONS,
// WEBHOOK_FORMATS — 2026-12-27 probe): guardJsonTree alone left
// them caller-mutable, and a pushed/renamed tool or rewritten
// denial code rode into later tools/list bytes, tool-name
// validation and denial text. Guard then deep-freeze: honest
// bytes and reads are unchanged (no in-repo consumer mutates
// these trees — grep-pinned by the trust test), mutation now
// throws instead of silently retargeting validation.
export const guardFrozenTree = (v, seen = new Set()) => {
  guardJsonTree(v);
  const freeze = (x) => {
    if (!x || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    for (const k of Reflect.ownKeys(x)) {
      let d;
      try { d = Object.getOwnPropertyDescriptor(x, k); }
      catch { continue; }
      if (d && "value" in d) freeze(d.value);
    }
    try { Object.freeze(x); } catch { /* already frozen */ }
  };
  freeze(v);
  return v;
};

// JSON-safe copy of a direct-feed value for a JSON twin surface
// (dashboard /api/fleet + /api/preview, MCP text/structuredContent
// — 2026-12-26 probe): bare JSON.stringify over hand-built fleet
// data / injected-vault results ran evil toJSON/getters and
// echoed a seed/credentialed URL whole, and circular/deeply
// nested values threw unnamed TypeError/RangeError, while the
// HTML/label twins of the same data were already hardened. This
// walker reads own enumerable DATA descriptors only — no toJSON,
// getter or toString ever runs; accessor slots name "(value not
// echoed)", circular/deep slots label themselves, BigInt becomes
// its decimal string (the replacer shape both surfaces already
// used), and strings/keys ride echoArg's seed/URL redaction with
// a JSON-body-sized cap (honest finding/error text runs past
// echoArg's 200-char argv cap). Shared (DAG) references serialize
// at each site, holes/undefined/function/Symbol keep JSON's
// omit-in-object / null-in-array shape, and honest plain data is
// byte-identical. Only plain objects (Object or null prototype)
// and arrays walk: an exotic object (Date/Map/Set/class instance/
// String/Buffer/typed array/…) rendered a misleading {} masking
// its real content, echoed class marker fields, or fragmented a
// seed char-/byte-wise past the string redaction, reconstructable
// whole (2026-12-26 probe) — it labels "(value not echoed)"
// instead, as does a revoked Proxy whose prototype read throws.
// A Proxy descriptor/ownKeys trap throwing labels its subtree
// instead of riding its seed out bare (callers sanitized, but
// this export is itself a surface; 2026-12-26 probe). A plain
// object from another realm (vm context, embedder) walks like a
// local one: its prototype is that realm's Object.prototype —
// null-prototyped, carrying a constructor named Object whose
// prototype it is — while a class extending null (constructor
// is the class) stays exotic and labels.
export const jsonSafeValue = (v) => {
  // Width budget (2026-12-26 ownKeys probe): bulk descriptors +
  // entries walked and retained a 300k-field object whole. One
  // ownKeys call (its engine cost is the caller's), length
  // charged before any per-key work; a single object past the
  // snapshot field bound, or a tree past the element bound,
  // labels instead of copying.
  let budget = 100_000;
  const spend = (n) => (budget -= n) >= 0;
  const walk = (x, seen, depth) => {
    if (typeof x === "bigint") return x.toString();
    if (typeof x === "string") {
      const s = redactShapes(termSafe(x), true);
      const chars = [...s];
      return chars.length > 4096
        ? `${chars.slice(0, 4096).join("")}…(${chars.length} chars)`
        : s;
    }
    if (x === null || typeof x === "number"
        || typeof x === "boolean") return x;
    if (typeof x !== "object") return undefined;
    try {
      if (!Array.isArray(x)) {
        const proto = Object.getPrototypeOf(x);
        if (proto !== null && !isRealmObjectPrototype(proto))
          return "(value not echoed)";
      }
    } catch { return "(value not echoed)"; }
    if (seen.has(x)) return "(circular value not echoed)";
    if (depth >= 100) return "(value nested too deep; not echoed)";
    seen.add(x);
    try {
      if (Array.isArray(x)) {
        // Length from its descriptor: a Proxy descriptor trap
        // on length labels the subtree, as the bulk-descriptor
        // walk did; a bare x.length read bypassed it.
        const ld = Object.getOwnPropertyDescriptor(x, "length");
        if (!ld || !("value" in ld)
            || !Number.isInteger(ld.value) || ld.value < 0)
          return "(value not echoed)";
        const len = Math.min(ld.value, 100000);
        if (!spend(len)) return "(value not echoed)";
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
          const d = Object.getOwnPropertyDescriptor(x, i);
          if (!d || !d.enumerable) { out[i] = null; continue; }
          out[i] = "value" in d
            ? walk(d.value, seen, depth + 1) ?? null
            : "(value not echoed)";
        }
        if (ld.value > len) out.push("(array truncated; not echoed)");
        return shadowPollution(out);
      }
      const keys = Reflect.ownKeys(x);
      if (keys.length > 10_000 || !spend(keys.length))
        return "(value not echoed)";
      const out = {};
      for (const k of keys) {
        if (typeof k !== "string") continue;
        const d = Object.getOwnPropertyDescriptor(x, k);
        if (!d || !d.enumerable) continue;
        const key = walk(k, seen, depth + 1);
        // defineProperty, not assignment: a "__proto__" key (an
        // asset label, a merchantCaps key) must stay an own data
        // property, never become the copy's prototype and vanish.
        const put = (val) => Object.defineProperty(out, key,
          { value: val, enumerable: true, writable: true,
            configurable: true });
        if (!("value" in d)) { put("(value not echoed)"); continue; }
        const val = walk(d.value, seen, depth + 1);
        if (val !== undefined) put(val);
      }
      // Pre-shadowed toJSON: the caller stringifies this copy
      // later (MCP/dashboard immediately, embedders whenever),
      // and pollution landing in between must not hijack it.
      return shadowPollution(out);
    } catch { return "(value not echoed)"; }
    finally { seen.delete(x); }
  };
  return walk(v, new Set(), 0);
};

// Error text for visible surfaces that carry a thrown message
// (transport/RPC failures, CLI stderr, HTTP 500 bodies, MCP tool
// errors, keeper logs): keep the honest message (rpc down), strip
// controls/bidi, redact URL/StrKey shapes, bound the length. The
// one recipe every surface shares — notify's transport sanitizer
// and indexer's coverage sanitizer alias this; the remaining
// e.message echo surfaces (vault/ttl last-RPC-error, sim/send
// error text, keeper, dashboard, report, mcp) joined it after a
// 2026-12-24 probe rode a seed/ANSI/bidi/credentialed URL verbatim
// through each of them. Controls first and no \b around the
// StrKey shape: an ANSI prefix ("\x1b[31mS…") puts a word
// character right before the seed, so a word-boundary anchor let
// it through; the URL shape is scheme-case-insensitive and covers
// schemeless credentialed forms, whose password leaked. A
// non-Error throw (null, a null-prototype object, a throwing
// message getter) names "unknown error" instead of crashing the
// surface it was meant to label — a null-prototype RPC throw used
// to mask TX_UNCONFIRMED and lose the tx hash. The StrKey shape
// also covers an exactly-32-char token: amount.js showAmount
// truncates a seed pasted as an amount to its first 32 chars, and
// that prefix rode every simulate/intent/lint/diff wrapper
// (2026-12-24 probe). Bounded both sides so an honest G... address
// (an S/C inside its 56 chars) is never half-redacted.
//
// Only a string, or an Error whose message is a string read once,
// is rendered at all: the earlier String(e?.message ?? e)
// coercion called an arbitrary toString on a non-string throw
// and echoed its marker, rode a Symbol description out, and
// rendered a plain object's message / a number / an array
// (2026-12-25 probe — first proven on the TX_UNCONFIRMED
// last-RPC-error suffix, then at every call site). Anything else
// names "unknown error" and no toString is called; honest
// string/Error text is byte-identical to the coercion era.
export const errorMessageOf = (e) => {
  // isNativeError, not instanceof: a cross-realm Error (vm
  // context, embedder) sanitized to "unknown error", losing
  // the honest message; a forged Error.prototype object is
  // not native and still names unknown (2026-12-26 probe).
  if (!types.isNativeError(e)) return null;
  let message;
  try { message = e.message; } catch { return null; }
  return typeof message === "string" ? message : null;
};
// The cause of a real Error, read once: the x402-merchant demo's
// post-payment catch rendered sanitizeErrorText(e.cause ?? e) bare,
// so a throwing cause getter would crash the PAID_UNDELIVERED
// naming itself — after the money left, the one line that must
// always print. A getter that throws (or a non-Error throw) names
// no cause and the caller falls back to the outer error; an honest
// undici cause passes through identical, and an evil cause value
// still renders "unknown error" through sanitizeErrorText.
export const errorCauseOf = (e) => {
  if (!types.isNativeError(e)) return undefined;
  try { return e.cause; } catch { return undefined; }
};
export const sanitizeErrorText = (e) => {
  const text = typeof e === "string" ? e : errorMessageOf(e);
  if (text === null || text === "null" || text === "undefined")
    return "unknown error";
  return redactShapes(text
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g, " "))
    .slice(0, 200);
};
// The TX_UNCONFIRMED "(last RPC error: …)" suffix alias: its
// value is untrusted RPC data, and sanitizeErrorText now applies
// the same string-or-string-message-Error discipline everywhere.
export const sanitizeRpcErrorText = sanitizeErrorText;

// Named-error rethrow guards ("our own refusal passes through,
// anything else refuses named sanitized") read e.message under
// the same discipline: bare e.message.startsWith /
// regex.test(e?.message) let a throwing message getter ride its
// seed out, crashed unnamed on a non-string message or a null
// throw, and rethrew a plain/evil-message object whole when its
// forged prefix matched (2026-12-25 probe). Only a real Error
// with a string message can be named; pattern is a prefix string
// or a RegExp.
export const isNamedError = (e, pattern) => {
  const message = errorMessageOf(e);
  if (message === null) return false;
  return typeof pattern === "string"
    ? message.startsWith(pattern) : pattern.test(message);
};

// Stroops -> XLM decimal, through amount.js fromStroops — the one
// exact conversion. This was a bare BigInt() duplicate: type-
// confused state (hex string per_tx_cap, bool/vec/""/valueOf
// amounts) was silently reinterpreted into a real cap/limit/
// balance in policyFromState, linting clean, and a 1M-digit string
// allocated and rendered ~1 MB into the fleet page. fromStroops
// accepts only bigint / integer number / signed digit string
// within the 128-digit magnitude bound and refuses the rest named;
// honest 0, negative (budget-left past a lowered limit) and the
// i128 edges format exact, as before.
export const fmtStroops = (stroops) => fromStroops(stroops);

// Direct-feed boundary snapshot (2026-12-26 probe): the policy /
// traffic / options objects lint, simulate, diff, recommend and
// intent read field-by-field were re-read at every check and use,
// so a flip getter showed validation one value and the verdict
// another (simulate revoked:true validated then allowed, diff
// normalized one cap and linted another, intent requireIntent
// flipped off) and a throwing getter rode its seed out unnamed.
// One shallow snapshot per boundary object (plus its allowlist /
// merchantCaps / merchants nests) freezes the checked value as
// the used value; honest plain data is byte-identical. Internal:
// shared by those modules, not package entry surface.
//
// Inherited fields freeze too (2026-12-26 probe): own-only
// snapshots dropped prototype-carried guard fields, so a class
// policy with paused/revoked on its prototype simulated allowed,
// linted clean and diffed as no change, a sim struct's
// prototype kill-switches decoded false, and a throwing
// prototype guard getter was silently ignored. The walk stops
// before Object.prototype (global pollution is not a field of
// this object), is bounded against getPrototypeOf traps that
// mint a fresh prototype per read, and skips data-function
// fields (class methods / constructor are behavior, not data);
// inherited accessors and data fields freeze with their
// enumerability intact, so a non-enumerable class getter stays
// direct-read-visible without entering keys/spread. toJSON
// never rides a snapshot: it is behavior a later stringify
// would run (a traffic toJSON rode the simulate verdict out).
//
// Snapshot work is budgeted (2026-12-26 probe): own keys were
// uncharged, so a Proxy reporting millions of ownKeys drove a
// descriptor trap per key and a 500k-field object froze whole,
// and snapshotArray was a bare Array.from — a sparse
// length-2e9 array, an infinite custom iterator and an
// incrementing length getter hung, a sparse 10M array
// densified to ~150 MB, and a custom iterator silently
// replaced the index shape downstream checks. One field
// budget (10,000, own + inherited, charged before each key
// loop it bounds — the facilitator/notify bound) and one
// element budget (100,000) refuse over-limit shapes named
// instead: honest policy / merchantCaps / merchants shapes
// are <=64 fields by contract, a traffic backtest stays whole
// orders past demo scale, and an over-long allowlist still
// lints ALLOWLIST_TOO_LARGE far below the bound. Array length
// and data elements read from descriptors once (a Proxy get
// trap runs for accessor elements and holes only, as
// Array.from read them); a non-standard iterator refuses
// named rather than run. Over-limit refusals are
// sentinel-guarded: a getter forging the refusal prefix must
// not ride its seed out through the catch.
const SNAPSHOT_MAX_FIELDS = 10_000;
const SNAPSHOT_MAX_ELEMENTS = 100_000;
export const snapshotObject = (value, label) => {
  const refusals = new WeakSet();
  const tooBig = () => {
    const e = new Error(`${label} must be a readable object ` +
      `of at most ${SNAPSHOT_MAX_FIELDS} fields; value not echoed`);
    refusals.add(e);
    throw e;
  };
  try {
    // Builtin exotics refuse named (2026-12-26 cross-realm
    // probe): Date/RegExp/Map/Set/Promise/Error/typed-array/
    // boxed-primitive internal slots do not survive a field
    // freeze — they silently mangled to {} or an index object
    // (local and cross-realm alike; instanceof misses the
    // cross-realm ones, a forged Symbol.toStringTag must not
    // convict plain data — util.types checks internal slots).
    // Class instances are not builtin exotics and still freeze.
    if (types.isDate(value) || types.isRegExp(value)
        || types.isMap(value) || types.isSet(value)
        || types.isWeakMap(value) || types.isWeakSet(value)
        || types.isPromise(value) || types.isNativeError(value)
        || types.isTypedArray(value) || types.isDataView(value)
        || types.isAnyArrayBuffer(value)
        || types.isBoxedPrimitive(value))
      throw new Error("builtin exotic");
    // Descriptor-preserving: a plain spread drops non-enumerable
    // fields, so a non-enumerable throwing category/auth getter
    // vanished instead of refusing (and an honest non-enumerable
    // field changed verdict). Every own field is read once and
    // frozen as data with its enumerability intact.
    const snap = {};
    const seen = new Set();
    let budget = SNAPSHOT_MAX_FIELDS;
    const spend = (n) => { budget -= n; if (budget < 0) tooBig(); };
    const put = (key, desc, val) => {
      seen.add(key);
      Object.defineProperty(snap, key, {
        value: val, enumerable: desc.enumerable,
        writable: true, configurable: true,
      });
    };
    const ownKeys = Reflect.ownKeys(value);
    spend(ownKeys.length);
    for (const key of ownKeys) {
      if (key === "toJSON") { seen.add(key); continue; }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) continue;
      put(key, desc, value[key]);
    }
    let proto = Object.getPrototypeOf(value);
    const chain = new Set();
    while (proto !== null && !isRealmObjectPrototype(proto)) {
      if (chain.has(proto) || chain.size >= 100)
        throw new Error("prototype chain too deep");
      chain.add(proto);
      // Charged before the loop, seen keys included: the scan
      // itself is the work being bounded.
      const protoKeys = Reflect.ownKeys(proto);
      spend(protoKeys.length);
      for (const key of protoKeys) {
        if (seen.has(key)) continue;
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (!desc) continue;
        if (key === "toJSON") { seen.add(key); continue; }
        // Methods are behavior: a data-function field is not
        // frozen as data (an accessor is read once and frozen,
        // whatever it returns, like an own getter).
        if ("value" in desc && typeof desc.value === "function") {
          seen.add(key);
          continue;
        }
        put(key, desc, value[key]);
      }
      proto = Object.getPrototypeOf(proto);
    }
    // Absent fields must not read Object.prototype pollution
    // (2026-12-26 probe: snap.paused read the pollution, its
    // getter executed in lint). No toJSON pre-shadow here: see
    // shadowPollution — this copy's ownKeys shape is pinned.
    return shadowPollution(snap, false);
  } catch (e) {
    if (refusals.has(e)) throw e;
    throw new Error(`${label} must be a readable object; value not echoed`);
  }
};
// maxElements: per-site budget (2026-12-26 Array.from sweep) —
// tight where the honest shape is tight (event topics), past
// the generic bound where an honest chain can exceed it
// (indexed events/denials/report rows over RPC retention).
export const snapshotArray = (value, label,
    maxElements = SNAPSHOT_MAX_ELEMENTS) => {
  const refusals = new WeakSet();
  const tooBig = () => {
    const e = new Error(`${label} must be a readable array ` +
      `of at most ${maxElements} elements; ` +
      "value not echoed");
    refusals.add(e);
    throw e;
  };
  try {
    // Iterator shape by descriptor only, never run: the
    // standard Array iterator (or a non-function, where
    // Array.from fell back to the index walk) snapshots by
    // index; a custom or accessor iterator is a shape whose
    // iterated view is not the index view downstream checks,
    // so it refuses named instead of executing.
    const chain = new Set();
    for (let o = value, steps = 0; o !== null;
        o = Object.getPrototypeOf(o), steps++) {
      if (steps >= 100 || chain.has(o))
        throw new Error("prototype chain too deep");
      chain.add(o);
      const iter = Object.getOwnPropertyDescriptor(o,
        Symbol.iterator);
      if (!iter) continue;
      if (!("value" in iter)) throw new Error("accessor iterator");
      if (typeof iter.value === "function"
          && iter.value !== Array.prototype[Symbol.iterator]) {
        // A cross-realm Array.prototype carries its own realm's
        // iterator (=== its values): descriptor pattern, as
        // jsonSafeValue recognises a cross-realm plain object.
        const ctor = Object.getOwnPropertyDescriptor(o,
          "constructor");
        const vals = Object.getOwnPropertyDescriptor(o, "values");
        const realmArrayProto = ctor && "value" in ctor
          && typeof ctor.value === "function"
          && ctor.value.name === "Array"
          && Object.getOwnPropertyDescriptor(ctor.value,
            "prototype")?.value === o
          && vals && "value" in vals && vals.value === iter.value;
        if (!realmArrayProto)
          throw new Error("non-standard iterator");
      }
      break;
    }
    // Length from its own descriptor, read once: a plain
    // value.length read ran a Proxy get trap per iteration,
    // and an incrementing length never converged.
    const ld = Object.getOwnPropertyDescriptor(value, "length");
    if (!ld || !("value" in ld)
        || !Number.isInteger(ld.value) || ld.value < 0)
      throw new Error("unreadable length");
    if (ld.value > maxElements) tooBig();
    const out = new Array(ld.value);
    for (let i = 0; i < ld.value; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      // Data elements freeze from the descriptor (no get trap);
      // accessor elements and holes read once, as Array.from
      // read them (a hole still sees an inherited index).
      out[i] = desc && "value" in desc ? desc.value : value[i];
    }
    // The array itself pre-shadows toJSON (elements keep
    // identity — caller objects are never mutated).
    return shadowPollution(out);
  } catch (e) {
    if (refusals.has(e)) throw e;
    throw new Error(`${label} must be a readable array; value not echoed`);
  }
};
// argv snapshot for every CLI entry: an array of strings, frozen
// once through snapshotArray, refusing named otherwise. The
// parse*Args functions each hand-copied this; the sole---help
// mains and guardNoArgs read argv.length/argv[0] BEFORE their
// parse snapshot ran, so null crashed unnamed, a fake array-like
// {length:1,0:"--help"} took the help exit without passing the
// array-of-strings check, and an accessor [0]/length threw its
// seed bare (2026-12-26 probe). One recipe now: mains snapshot
// first, help-check the snapshot, and hand the snapshot to parse
// (re-snapshotting plain strings is byte-identical).
export const snapshotArgv = (argv, label) => {
  let snap = null;
  try {
    if (Array.isArray(argv)) snap = snapshotArray(argv, label);
  } catch { snap = null; }
  if (!snap || snap.some((a) => typeof a !== "string"))
    throw new Error(`${label} must be an array of strings; ` +
      "value not echoed");
  return snap;
};

/** Policy-shaped snapshot: the object plus its allowlist array
 *  and merchantCaps map when they carry those shapes (invalid
 *  shapes pass through for the caller's own finding/refusal). */
export const snapshotPolicy = (policy, label = "policy") => {
  const snap = snapshotObject(policy, label);
  if (Array.isArray(snap.allowlist))
    snap.allowlist = snapshotArray(snap.allowlist, `${label}.allowlist`);
  if (snap.merchantCaps && typeof snap.merchantCaps === "object"
      && !Array.isArray(snap.merchantCaps))
    snap.merchantCaps =
      snapshotObject(snap.merchantCaps, `${label}.merchantCaps`);
  return snap;
};

/**
 * policy: same shape as simulate() — { perTxCap, windowLimit,
 * windowLedgers, maxTxsPerWindow?, approvalThreshold?, allowlist,
 * merchantCaps?, expiresLedger?, balance?, paused?, revoked?,
 * owner?, agent?, vault?, token? } (amounts XLM decimal).
 * opts.currentLedger enables the
 * expiry checks the constructor makes against the live ledger.
 * Returns { ok, findings: [{severity, code, field, message, fix,
 * onChainError?}], summary } — ok means no errors (warnings allowed).
 */
export function lintPolicy(policy, opts = {}) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("policy must be an object");
  policy = snapshotPolicy(policy);
  let currentLedger;
  try { currentLedger = fieldValue(opts, "currentLedger") ?? null; } catch {
    throw new Error(
      "lintPolicy options.currentLedger must be readable; value not echoed");
  }
  if (currentLedger != null
    && (!Number.isInteger(currentLedger) || currentLedger < 0 || currentLedger > U32_MAX))
    throw new Error("currentLedger must be a u32 ledger sequence");

  const findings = [];
  // field/message interpolate policy-derived strings (merchantCaps
  // keys, allowlist entries): termSafe at construction so every
  // text sink (lint CLI, diff errors, deploy warnings) is safe.
  const add = (severity, code, field, message, fix, onChainError) =>
    findings.push({ severity, code, field: termSafe(field),
      message: termSafe(message), fix: termSafe(fix),
      ...(onChainError ? { onChainError } : {}) });

  // StrKey check for one address field. `kinds` = kinds the field's
  // semantics accept. Muxed (M...) is only ever a warning: the JS SDK
  // parses it into an Address, but this repo has no on-chain evidence
  // the vault's Address comparisons treat M... as its underlying
  // G... — an allowlisted M... may never match the G... payee a spend
  // presents, silently bricking that merchant. Warn, don't block.
  const checkAddress = (field, value, kinds, expectLabel) => {
    const r = checkStrKey(value);
    const wrongType = r.error === "type" || r.kind === "secret"
      || (r.kind && r.kind !== "muxed" && !kinds.includes(r.kind));
    if (!wrongType && (r.error === "format" || r.error === "checksum")) {
      add("error", "ADDRESS_INVALID", field,
        `${field} ${showValue(value)} is not a valid Stellar address (${r.error === "checksum" ? "StrKey checksum mismatch — likely a typo" : "not canonical base32 StrKey of the right length"})`,
        `paste the exact ${expectLabel} address; a typo'd address deploys fine and then never matches a real payee`);
    } else if (wrongType) {
      add("error", "ADDRESS_WRONG_TYPE", field,
        r.kind === "secret"
          ? `${field} is a secret seed (S...), not an address — never put a secret in a policy`
          : `${field} ${showValue(value)} is ${r.kind ? `${r.kind === "account" ? "an" : "a"} ${r.kind} StrKey` : "an unrecognised StrKey type"}, but this field needs ${expectLabel}`,
        `use a ${expectLabel} address for ${field}`);
    } else if (r.kind === "muxed") {
      add("warning", "ADDRESS_MUXED", field,
        `${field} is a muxed address (M...): unverified whether the vault's on-chain Address comparison matches it against the underlying G... payee, so this entry may never match a spend`,
        "use the underlying G... account address unless muxed matching is verified on-chain");
    }
  };
  // owner/agent: account or contract-account (both are valid Soroban
  // Address signers; native x402 additionally needs ed25519, but the
  // spend path supports contract agents). vault/token: contracts only.
  for (const [field, kinds, label] of [
    ["owner", ["account", "contract"], "account (G...) or contract-account (C...)"],
    ["agent", ["account", "contract"], "account (G...) or contract-account (C...)"],
    ["vault", ["contract"], "contract (C...)"],
    ["token", ["contract"], "contract (C...)"],
  ]) if (policy[field] != null) checkAddress(field, policy[field], kinds, label);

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
        `${field}: ${sanitizeErrorText(e)}`, `set ${field} to an XLM decimal (max 7 decimals)`, 10);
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
      `perTxCap is ${fmtStroops(cap)} XLM; the constructor rejects per_tx_cap <= 0`,
      "set a positive per-tx cap", 10);
  if (cap != null && limit != null && limit < cap)
    add("error", "WINDOW_LIMIT_BELOW_PER_TX_CAP", "windowLimit",
      `windowLimit ${fmtStroops(limit)} < perTxCap ${fmtStroops(cap)} XLM; the constructor rejects window_limit < per_tx_cap`,
      "raise windowLimit to at least perTxCap", 10);
  if (threshold != null && threshold < 0n)
    add("error", "APPROVAL_THRESHOLD_NEGATIVE", "approvalThreshold",
      `approvalThreshold is ${fmtStroops(threshold)} XLM; negative thresholds are rejected (0 disables the tier)`,
      "set approvalThreshold >= 0 (0 = no approval tier)", 10);
  const windowLedgers = policy.windowLedgers;
  if (!Number.isInteger(windowLedgers) || windowLedgers < 1 || windowLedgers > U32_MAX)
    add("error", "WINDOW_LEDGERS_INVALID", "windowLedgers",
      `windowLedgers ${showValue(windowLedgers)} is not a positive u32; the constructor rejects window_ledgers == 0`,
      "set windowLedgers to the window length in ledgers (~17280/day)", 10);
  const maxTxs = policy.maxTxsPerWindow ?? 0;
  if (!Number.isInteger(maxTxs) || maxTxs < 0 || maxTxs > U32_MAX)
    add("error", "MAX_TXS_INVALID", "maxTxsPerWindow",
      `maxTxsPerWindow ${showValue(policy.maxTxsPerWindow)} is not a u32 (0 = no velocity limit)`,
      "set maxTxsPerWindow to a non-negative integer (0 = unlimited)", 10);
  const expires = policy.expiresLedger ?? 0;
  if (!Number.isInteger(expires) || expires < 0 || expires > U32_MAX)
    add("error", "EXPIRES_LEDGER_INVALID", "expiresLedger",
      `expiresLedger ${showValue(policy.expiresLedger)} is not a u32 (0 = never expires)`,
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
      checkAddress("allowlist", a, ["account", "contract"],
        "account (G...) or contract (C...) merchant");
    for (const a of unique)
      if (selfDealing.has(a))
        add("error", "ALLOWLIST_SELF_DEALING", "allowlist",
          `allowlist contains ${sanitizeErrorText(termSafe(a))}, which is the owner/agent/vault/token; set_allowlist rejects the whole list`,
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
  const parsedCaps = new Map(); // merchant -> stroops (valid, > 0)
  if (typeof caps !== "object" || Array.isArray(caps)) {
    add("error", "MERCHANT_CAPS_INVALID", "merchantCaps",
      "merchantCaps must map merchant address to cap XLM",
      "pass merchantCaps as an object {address: capXlm}", 10);
  } else {
    for (const [merchant, capXlm] of Object.entries(caps)) {
      checkAddress(`merchantCaps.${sanitizeErrorText(termSafe(merchant))}`, merchant,
        ["account", "contract"], "account (G...) or contract (C...) merchant");
      let v;
      try { v = parseStroops(capXlm); }
      catch (e) {
        add("error", "AMOUNT_NOT_IN_STROOPS", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `merchantCaps.${sanitizeErrorText(termSafe(merchant))}: ${sanitizeErrorText(e)}`,
          "set the merchant cap to an XLM decimal (max 7 decimals)", 10);
        continue;
      }
      // set_merchant_cap takes an i128, same bound amount() enforces
      // on the scalar fields: past it the cap can never be deployed,
      // so it is an error, not a dead-cap warning.
      if (v > I128_MAX) {
        add("error", "AMOUNT_NOT_IN_STROOPS", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `merchantCaps.${sanitizeErrorText(termSafe(merchant))}: outside i128 range`,
          "set the merchant cap to an XLM decimal (max 7 decimals)", 10);
        continue;
      }
      if (v > 0n) parsedCaps.set(merchant, v);
      if (selfDealing.has(merchant))
        add("error", "MERCHANT_CAP_SELF_DEALING", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `cap set on ${sanitizeErrorText(termSafe(merchant))}, which is the owner/agent/vault/token; set_merchant_cap rejects it`,
          "only cap independent merchants", 13);
      else if (v < 0n)
        add("error", "MERCHANT_CAP_NEGATIVE", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `merchant cap is ${fmtStroops(v)} XLM; negative caps are rejected (0 clears the cap)`,
          "set the merchant cap >= 0 (0 = no sub-budget)", 10);
      else if (v > 0n && limit != null && v >= limit)
        add("warning", "MERCHANT_CAP_DEAD", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `merchant cap ${fmtStroops(v)} >= windowLimit ${fmtStroops(limit)} XLM: the global window check (#7) always fires before the sub-budget (#14), so this cap never binds`,
          "lower the merchant cap below windowLimit for it to bind");
      else if (v > 0n && !allowlist.includes(merchant))
        add("warning", "MERCHANT_CAP_NOT_ALLOWLISTED", `merchantCaps.${sanitizeErrorText(termSafe(merchant))}`,
          `cap pre-configured for ${sanitizeErrorText(termSafe(merchant))}, which is not allowlisted: legal, but dormant — and a set_allowlist replacement that drops a merchant clears its cap`,
          "allowlist the merchant, or expect the cap to sit unused");
    }
  }

  // Dead approval tier: #15 is checked after #5, so a threshold at or
  // above the per-tx cap can never be reached by an allowed amount.
  if (threshold != null && threshold > 0n && cap != null && threshold >= cap)
    add("warning", "APPROVAL_TIER_DEAD", "approvalThreshold",
      `approvalThreshold ${fmtStroops(threshold)} >= perTxCap ${fmtStroops(cap)} XLM: amounts above the threshold already deny #5 PER_TX_CAP_EXCEEDED, so #15 APPROVAL_REQUIRED can never fire and no spend will ever queue for approval`,
      "lower approvalThreshold below perTxCap for a live approval tier");

  // Velocity vs budget: maxTxs x perTxCap is the real per-window
  // ceiling when it undercuts windowLimit.
  let ceiling = limit;
  // u32 bound included: a giant maxTxsPerWindow (already a
  // MAX_TXS_INVALID error above) must not derive a giant velocity
  // ceiling that fmtStroops then refuses out-of-range — lint
  // findings fail closed, they never throw.
  if (Number.isInteger(maxTxs) && maxTxs > 0 && maxTxs <= U32_MAX
      && cap != null && limit != null) {
    const velocityCeiling = BigInt(maxTxs) * cap;
    if (velocityCeiling < limit) {
      ceiling = velocityCeiling;
      add("warning", "WINDOW_BUDGET_UNREACHABLE", "maxTxsPerWindow",
        `velocity caps the window at ${maxTxs} txs x ${fmtStroops(cap)} = ${fmtStroops(velocityCeiling)} XLM, below windowLimit ${fmtStroops(limit)}: the effective per-window ceiling is ${fmtStroops(velocityCeiling)} XLM, not ${fmtStroops(limit)}`,
        "raise maxTxsPerWindow or perTxCap, or lower windowLimit to the ceiling you mean");
    }
  }

  // Merchant sub-budgets vs window: when EVERY allowlisted merchant
  // carries a positive cap, the caps sum is a hard per-window bound —
  // no merchant can release more than its cap, so the window can
  // never release more than the sum, however large windowLimit is.
  // The reported ceiling (the owner's "most I can lose per window"
  // number) must not overstate it. One uncapped merchant removes
  // the bound entirely.
  if (ceiling != null && allowlist.length > 0
    && allowlist.every((a) => parsedCaps.has(a))) {
    const capsSum = allowlist.reduce((s, a) => s + parsedCaps.get(a), 0n);
    if (capsSum < ceiling) {
      add("warning", "MERCHANT_CAPS_CEILING", "merchantCaps",
        `every allowlisted merchant is sub-capped and the caps sum to ${fmtStroops(capsSum)} XLM, below the ${fmtStroops(ceiling)} XLM window ceiling: the effective per-window ceiling is ${fmtStroops(capsSum)} XLM, not ${fmtStroops(limit)}`,
        "raise the merchant caps (or lower windowLimit) if the window budget was meant to be reachable");
      ceiling = capsSum;
    }
  }

  // Empty allowlist is default-deny: no spend can land, so the
  // effective ceiling is 0, not windowLimit. (Reporting windowLimit
  // here made emptying the allowlist look like a ceiling *raise* in
  // diff.js whenever merchant caps had bound the old ceiling.)
  if (ceiling != null && allowlist.length === 0) ceiling = 0n;

  // Kill-switch state: paused/revoked are first-class policy state
  // (simulate denies #2/#1, the MCP schema declares booleans, the
  // dashboard live policy carries both), but lint used to ignore
  // them — a paused vault linted clean at the full window ceiling,
  // and paused:"false" (truthy; simulate reads it as paused) passed
  // with zero findings. Engaged = warning + ceiling 0, like the
  // empty allowlist; present non-boolean = error, fail closed,
  // matching diff. Absent/null/false = not engaged.
  let killSwitch = false;
  for (const [field, code, onChainError, message, fix] of [
    ["paused", "POLICY_PAUSED", 2,
     "policy is paused (kill switch engaged): every spend denies #2 PAUSED and the effective window ceiling is 0 until the owner unpauses; a freshly deployed vault starts unpaused, so paused:true only describes a live vault, it is not a deploy input",
     "unpause the vault (owner) when spending should resume, or drop paused from a deploy policy"],
    ["revoked", "POLICY_REVOKED", 1,
     "policy is revoked (kill switch engaged): every spend denies #1 REVOKED and the effective window ceiling is 0; revocation is irreversible (agent rotation cannot un-revoke) and a freshly deployed vault starts unrevoked, so revoked:true only describes a live vault, it is not a deploy input",
     "deploy a new vault for the agent, or drop revoked from a deploy policy"],
  ]) {
    const v = policy[field];
    if (v == null || v === false) continue;
    if (typeof v !== "boolean") {
      add("error", "KILL_SWITCH_INVALID", field,
        `${field} ${showValue(v)} is not a boolean: the contract's ${field} is a bool, and a truthy string like "false" reads as engaged in simulate while ""/0 read as spendable`,
        `set ${field} to true/false or drop it`, 10);
      continue;
    }
    killSwitch = true;
    add("warning", code, field, message, fix, onChainError);
  }
  if (killSwitch && ceiling != null) ceiling = 0n;

  if (balance != null && cap != null && balance === 0n)
    add("warning", "BALANCE_ZERO", "balance",
      "vault balance is 0: every spend denies #9 INSUFFICIENT_VAULT_BALANCE until funded",
      "fund the vault before expecting spends to land", 9);
  else if (balance != null && cap != null && balance < cap)
    add("warning", "BALANCE_BELOW_PER_TX_CAP", "balance",
      `balance ${fmtStroops(balance)} < perTxCap ${fmtStroops(cap)} XLM: no cap-sized spend can land (#9); the effective per-tx ceiling is the balance`,
      "top up the vault or lower perTxCap", 9);

  const errors = findings.filter((f) => f.severity === "error").length;
  return guardJsonTree({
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
  });
}

const USAGE = `usage: npm run lint -- [policy.json] [--strict] [--json]
         [--current-ledger <n>]

Lints a policy JSON before any deploy transaction is spent: dead
guards and contract-rejected configs fail here, not on-chain.
No file (or "-") reads the policy JSON from stdin; --strict also
fails on warnings; --current-ledger anchors expiry verdicts.
Try: npm run lint -- examples/policy.json`;

export function parseLintArgs(argv) {
  // Deploy convention: argv is an array of strings. Unvalidated, an
  // element object with startsWith() => false became the file, fs
  // path coercion called its toString, and whatever that threw
  // landed in main's catch (2026-12-26 probe); a null element
  // crashed here unnamed.
  // Bounded snapshot first (2026-12-26 spread probe): sparse
  // huge argv index-walked hang, a custom iterator substituted
  // the index shape, an element flip crashed unnamed.
  argv = snapshotArgv(argv, "parseLintArgs argument argv");
  const out = { file: null, strict: false, json: false, currentLedger: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strict") out.strict = true;
    else if (a === "--json") out.json = true;
    else if (a === "--current-ledger") {
      // Strict decimal (as ttl-keeper's ledgerArg): Number() would
      // silently read 0x10 as ledger 16 and 1e5 as 100000, shifting
      // every expiry verdict. lintPolicy re-checks the u32 bound.
      const raw = argv[++i];
      if (!/^\d+$/.test(String(raw ?? ""))) {
        throw new Error("--current-ledger needs a ledger number");
      }
      out.currentLedger = Number(raw);
    } else if (a.startsWith("--"))
      throw new Error(`unknown argument ${echoArg(a)}\n${USAGE}`);
    else if (out.file == null) out.file = a;
    else throw new Error(`unexpected argument ${echoArg(a)}\n${USAGE}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  // Sole --help/-h is help (dashboard/deploy-vault convention):
  // answered before any file or stdin read, so a first-time
  // adopter never hangs on a silent stdin wait or an ENOENT "-h".
  argv = snapshotArgv(argv, "parseLintArgs argument argv");
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return null;
  }
  const args = parseLintArgs(argv);
  let raw;
  try {
    raw = args.file && args.file !== "-"
      ? readTextFileBounded(args.file, "policy file",
          { followSymlink: true })
      : readStdinBounded("policy stdin");
  // errorMessageOf before termSafe: extraction first, then the
  // same termSafe-then-sanitize order honest bytes always had.
  } catch (e) {
    throw new Error(sanitizeErrorText(
      termSafe(errorMessageOf(e) ?? "unknown error")));
  }
  let policy;
  try { policy = JSON.parse(raw); }
  // No V8 detail: its excerpt echoes the file's first bytes (a seed
  // prefix rode it); named refusal only, as mcp intent policy.
  catch { throw new Error("policy JSON does not parse"); }
  const r = lintPolicy(policy, { currentLedger: args.currentLedger });
  if (args.json) {
    console.log(JSON.stringify(r, null, 2));
  } else if (!r.findings.length) {
    console.log(`policy OK: per-tx cap ${fmtStroops(r.summary.perTxCapStroops)} XLM, ` +
      `effective window ceiling ${fmtStroops(r.summary.effectiveWindowCeilingStroops)} XLM, ` +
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
  main().catch((e) => { console.error(sanitizeErrorText(e)); process.exit(2); });
