// tollgate/lint — policy declarations live in index.d.ts (single
// source); the CLI helpers below are lint-module-only exports.
export { checkStrKey, fmtStroops, lintPolicy, parseStroops }
  from "./index.js";
export type { LintFinding, Policy } from "./index.js";
import type { lintPolicy } from "./index.js";

/** Bounded, JSON-safe rendering of an untrusted policy value. */
export declare const showValue: (v: unknown) => string;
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
