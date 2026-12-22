// verify-live fleet-native settle selection trust: the fleet
// section picked its settle step with two bare finds — any step
// with settle.body.success, else any step with txStatus SUCCESS —
// and printed "SKIP no fleet native x402 evidence file" whenever
// no step matched. Probe (2026-12-23): a present-but-incomplete
// evidence file (steps=[], only denial sims, or a refused
// facilitator settle — exactly what an interrupted incremental
// fleet-native-demo run leaves behind) SKIPped as if the file
// were absent and the run could exit 0 all-PASS with the fleet
// settle never verified; a success body whose transaction named
// a different hash than txHash, a payer that was another vault,
// and a junk txHash all selected for the Horizon check; the
// txStatus fallback selected a denial-labelled step; a null
// step crashed unnamed outside any try. Only a genuinely absent
// file may SKIP; a present file with no bound successful settle
// is a named FAIL, and selection binds hash + payer + step kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fleetNativeSettleStep } from "../src/demo-env.js";

const VAULT = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const facilitatorStep = (over = {}) => ({
  label: "facilitator settle", payer: VAULT, txHash: H1,
  settle: { body: { success: true, transaction: H1, payer: VAULT } },
  ...over,
});
const directStep = (over = {}) => ({
  label: "merchant-direct settle (facilitator fallback)",
  payer: VAULT, txHash: H2, txStatus: "SUCCESS", ...over,
});

test("fleet-native settle: facilitator step binds hash and payer", () => {
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [facilitatorStep()] }).txHash, H1);
  // Body naming a different tx than txHash is not this settle.
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    facilitatorStep({ settle: { body: { success: true, transaction: H2, payer: VAULT } } }),
  ] }), null);
  // Another vault's settle never proves this vault paid.
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    facilitatorStep({ payer: "COTHER" }),
  ] }), null);
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    facilitatorStep({ settle: { body: { success: true, transaction: H1, payer: "COTHER" } } }),
  ] }), null);
  // Junk hash / refused / null steps select nothing, never throw.
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    facilitatorStep({ txHash: "zz", settle: { body: { success: true, transaction: "zz" } } }),
  ] }), null);
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    null, "junk", { label: "facilitator settle", payer: VAULT,
      settle: { body: { success: false } } },
  ] }), null);
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [] }), null);
});

test("fleet-native settle: direct fallback only for the labelled direct step", () => {
  // Facilitator refused, merchant-direct landed: fallback selects it.
  const picked = fleetNativeSettleStep({ vault: VAULT, steps: [
    { label: "facilitator settle", payer: VAULT, settle: { body: { success: false } } },
    directStep(),
  ] });
  assert.equal(picked.txHash, H2);
  // A denial-labelled SUCCESS step is not a settle.
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    { label: "over-cap denial (enforce simulation)", payer: VAULT,
      txHash: H1, txStatus: "SUCCESS" },
  ] }), null);
  // Direct step for another payer / not SUCCESS selects nothing.
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    directStep({ payer: "COTHER" })] }), null);
  assert.equal(fleetNativeSettleStep({ vault: VAULT, steps: [
    directStep({ txStatus: "FAILED" })] }), null);
  // Facilitator success still wins over a later direct step.
  assert.equal(fleetNativeSettleStep({ vault: VAULT,
    steps: [directStep(), facilitatorStep()] }).txHash, H1);
});

test("verify-live: only an absent fleet-native file SKIPs; present without settle FAILs", () => {
  const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");
  const fleetSection = src.slice(src.indexOf("Fleet native x402 evidence"));
  // Selection goes through the shared bound selector, not bare finds.
  assert.match(fleetSection, /fleetNativeSettleStep\(fev\)/);
  assert.doesNotMatch(fleetSection, /\.find\(\(s\) => s\.txHash/);
  // The no-file SKIP is gated on absence, and a present file with
  // no bound settle is a named FAIL (exit nonzero), not that SKIP.
  assert.match(fleetSection, /if \(!fevPresent\) \{\s*\n\s*console\.log\("\\nSKIP {2}no fleet native x402 evidence file/);
  assert.match(fleetSection, /expect\("fleet native x402 evidence records a successful settle", false/);
});

test("fleet-native settle: shipped evidence selects its recorded settle", () => {
  const fev = JSON.parse(readFileSync(
    new URL("../demo/fleet-native-evidence.json", import.meta.url), "utf8"));
  const step = fleetNativeSettleStep(fev);
  assert.ok(step, "shipped fleet-native evidence must select a settle step");
  assert.match(step.txHash, /^[0-9a-f]{64}$/i);
  assert.equal(step.payer, fev.vault);
});
