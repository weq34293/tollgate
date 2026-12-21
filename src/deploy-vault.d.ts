// tollgate/deploy-vault — plan declarations live in index.d.ts
// (single source); the CLI helpers below are module-only exports.
export { buildDeployPlan, renderDeployScript, runDeployPlan }
  from "./index.js";
export type { LintFinding, Policy } from "./index.js";
import type { buildDeployPlan } from "./index.js";

/** Default policy-vault wasm path (relative to the repo root). */
export declare const DEFAULT_WASM: string;
export declare function parseDeployArgs(argv: string[]): {
  file: string | null;
  execute: boolean;
  token?: string;
  source?: string;
  network?: string;
  wasm?: string;
  fund?: string;
  currentLedger?: number;
};
/** CLI entry: dry-run script by default; --execute deploys.
 *  Returns the plan (dry-run), {vaultId} (executed), or null (--help). */
export declare function main(argv?: string[]): Promise<
  ReturnType<typeof buildDeployPlan> | { vaultId: string } | null>;
