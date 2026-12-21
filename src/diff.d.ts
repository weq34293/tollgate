// tollgate/diff — policy declarations live in index.d.ts (single
// source); the CLI helpers below are diff-module-only exports.
export { diffPolicies } from "./index.js";
export type { Policy } from "./index.js";
import type { diffPolicies } from "./index.js";

export declare function parseDiffArgs(argv: string[]): {
  oldFile: string;
  newFile: string;
  json: boolean;
  strict: boolean;
};
/** CLI entry: diff two policy files, weakening highlighted.
 *  Returns null on sole --help/-h (usage printed, nothing read). */
export declare function main(
  argv?: string[]): Promise<ReturnType<typeof diffPolicies> | null>;
