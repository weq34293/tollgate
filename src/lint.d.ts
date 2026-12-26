// tollgate/lint — policy declarations live in index.d.ts (single
// source); the CLI helpers below are lint-module-only exports.
export { checkStrKey, fmtStroops, lintPolicy, parseStroops }
  from "./index.js";
export type { LintFinding, Policy } from "./index.js";
import type { lintPolicy } from "./index.js";

/** Bounded, JSON-safe rendering of an untrusted policy value. */
export declare const showValue: (v: unknown) => string;
/** Terminal-safe rendering of a policy-derived string: control
 *  chars (newline/CR/ANSI ESC) become visible \xNN escapes so a
 *  crafted field name or merchantCaps key cannot forge CLI lines. */
export declare const termSafe: (s: unknown) => string;
/** Echo one operator-supplied argument/value into a refusal or log
 *  line: termSafe-escaped and length-capped (200 chars), so a
 *  crafted flag/value cannot forge terminal lines or flood logs. */
export declare const echoArg: (v: unknown) => string;
/** JSON-safe copy of a direct-feed value: data descriptors only
 *  (no toJSON/getter runs), seed/URL-redacted strings/keys,
 *  BigInt as decimal string, circular/deep/accessor slots
 *  labelled; honest plain data byte-identical. */
export declare const jsonSafeValue: (v: unknown) => unknown;
/** Error text for visible surfaces carrying a thrown message:
 *  controls/bidi stripped, URL/StrKey shapes redacted, length
 *  bounded; non-Error throws name "unknown error". */
export declare const sanitizeErrorText: (e: unknown) => string;
/** TX_UNCONFIRMED last-RPC-error suffix text: only a string, or an
 *  Error with a string message, is rendered (sanitized); a
 *  non-string RPC sendError names "unknown error" with no
 *  toString coercion. */
export declare const sanitizeRpcErrorText: (e: unknown) => string;
/** The string message of a real Error (read once), else null:
 *  a throwing message getter or non-string message is null. */
export declare const errorMessageOf: (e: unknown) => string | null;
/** The cause of a real Error (read once), else undefined: a
 *  throwing cause getter or non-Error throw names no cause. */
export declare const errorCauseOf: (e: unknown) => unknown;
/** Named-error rethrow guard: true only for a real Error whose
 *  string message starts with the prefix / matches the RegExp. */
export declare const isNamedError: (
  e: unknown, pattern: string | RegExp) => boolean;
/** Direct-feed boundary snapshot: one shallow copy so the value
 *  validated is the value used; a throwing getter refuses named
 *  readable, value not echoed. */
export declare const snapshotObject: <T extends object>(
  value: T, label: string) => T;
export declare const snapshotArray: <T>(
  value: readonly T[], label: string) => T[];
/** CLI argv snapshot: an array of strings frozen once, refusing
 *  named otherwise; entry mains snapshot before any help check. */
export declare const snapshotArgv: (
  argv: unknown, label: string) => string[];
export declare const snapshotPolicy: <T extends object>(
  policy: T, label?: string) => T;
export declare function parseLintArgs(argv: string[]): {
  file: string | null;
  strict: boolean;
  json: boolean;
  currentLedger: number | null;
};
/** CLI entry: lint a policy file (or stdin with "-"/no file).
 *  Returns null on sole --help/-h (usage printed, nothing read). */
export declare function main(
  argv?: string[]): Promise<ReturnType<typeof lintPolicy> | null>;
/** True for a realm's Object.prototype (local or cross-realm). */
export declare const isRealmObjectPrototype: (proto: unknown) => boolean;
/** Read a known field without Object.prototype pollution. */
export declare const fieldValue: (obj: unknown, key: string) => unknown;
/** Shadow non-standard Object.prototype keys on a plain copy,
 *  and always pre-shadow toJSON against later pollution. */
export declare const shadowPollution: <T extends object>(out: T) => T;
/** Pre-shadow toJSON on every plain node of a constructed tree. */
export declare const guardJsonTree: <T>(v: T) => T;
/** Guard then deep-freeze a static exported tree. */
export declare const guardFrozenTree: <T>(v: T) => T;
/** True when a hostname provably serves a non-testnet Stellar
 *  network (official stellar.org host other than the three
 *  testnet endpoints, or a mainnet/futurenet/pubnet DNS label
 *  token); unknown own-provider hosts are false. */
export declare const isNonTestnetHost: (hostname: string) => boolean;
/** Named refusal for a provably non-testnet endpoint host;
 *  label names the config surface, value never echoed. */
export declare const assertTestnetHost: (
  url: URL, label: string) => void;
