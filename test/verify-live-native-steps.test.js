// verify-live native x402 steps selection trust: the native
// section looped ev.steps with a bare continue —
// `if (!step.txHash) continue` — and recorded no check when no
// step carried a hash. Probe (2026-12-23, replicating that loop):
// a present evidence file with steps=[], only the simulation-only
// step, or only FAILED denial steps selected zero settle txs with
// zero failures, so the run could exit 0 all-PASS (bogus-signer
// probe passing) with no native settle ever verified on Horizon.
// Junk/non-string txHash ("zz", 123, {}) was sent to Horizon; a
// missing/junk txStatus was read as "expected FAILED", so a failed
// tx labelled "compliant settle" PASSed as if it were a denial; a
// missing/object label named checks "undefined"/"[object Object]";
// a string errorCode could never equal the re-decoded code; an
// errorCode on a SUCCESS step triggered a denial re-decode; a null
// step died as an unnamed TypeError and aborted the facilitator,
// bogus-signer and fleet sections; string/number steps skipped
// silently. Selection binds the shape the writer emits
// (demo/native-x402-demo.js): a "compliant settle" SUCCESS step
// with a 64-hex hash and no errorCode, "<x> denial" FAILED steps
// with a 64-hex hash and a positive-integer errorCode, and the
// simulation-only step (label, no tx fields). Anything else is
// unbound — the caller FAILs a present file with no bound
// successful settle or with unbound recorded steps; only a
// genuinely absent file may SKIP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nativeX402EvidenceSteps } from "../src/demo-env.js";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const settle = (over = {}) => ({
  label: "compliant settle", txHash: H1, txStatus: "SUCCESS", ...over,
});
const denial = (over = {}) => ({
  label: "over-cap denial", txHash: H2, txStatus: "FAILED", errorCode: 5, ...over,
});
const simOnly = {
  label: "stranger denial (simulation only)",
  simulation: { ok: false, errorCode: 6 },
};

test("native steps selection binds label, hash, status and errorCode", () => {
  const ok = nativeX402EvidenceSteps({ steps: [settle(), denial(), simOnly] });
  assert.equal(ok.txSteps.length, 2);
  assert.equal(ok.unbound.length, 0);
  // No bound successful settle: empty / sim-only / denials only.
  for (const steps of [[], [simOnly], [denial()]]) {
    const r = nativeX402EvidenceSteps({ steps });
    assert.equal(r.txSteps.some(
      (s) => s.label === "compliant settle" && s.txStatus === "SUCCESS"), false);
  }
  // Junk / non-string hashes select nothing (never sent to Horizon).
  for (const txHash of ["zz", 123, {}, null, "a".repeat(63)]) {
    const r = nativeX402EvidenceSteps({ steps: [settle({ txHash })] });
    assert.equal(r.txSteps.length, 0, JSON.stringify(txHash));
    assert.equal(r.unbound.length, 1, JSON.stringify(txHash));
  }
  // Missing/junk txStatus is unbound, never read as expected FAILED;
  // a FAILED "compliant settle" and a SUCCESS "denial" are unbound.
  for (const step of [
    settle({ txStatus: undefined }), settle({ txStatus: "success" }),
    settle({ txStatus: "FAILED", errorCode: 5 }),
    denial({ txStatus: "SUCCESS", errorCode: undefined }),
  ]) {
    const r = nativeX402EvidenceSteps({ steps: [step] });
    assert.equal(r.txSteps.length, 0, JSON.stringify(step));
    assert.equal(r.unbound.length, 1, JSON.stringify(step));
  }
  // Missing/object label, string/missing denial errorCode, and an
  // errorCode on the SUCCESS settle are all unbound.
  for (const step of [
    settle({ label: undefined }), settle({ label: { x: 1 } }),
    denial({ errorCode: "5" }), denial({ errorCode: undefined }),
    denial({ errorCode: 0 }), settle({ errorCode: 5 }),
  ]) {
    const r = nativeX402EvidenceSteps({ steps: [step] });
    assert.equal(r.txSteps.length, 0, JSON.stringify(step));
    assert.equal(r.unbound.length, 1, JSON.stringify(step));
  }
  // Junk rows are unbound, never throw, and never abort selection
  // of a later honest settle.
  const mixed = nativeX402EvidenceSteps(
    { steps: [null, "junk", 42, [H1], settle()] });
  assert.equal(mixed.txSteps.length, 1);
  assert.equal(mixed.txSteps[0].txHash, H1);
  assert.equal(mixed.unbound.length, 4);
  assert.deepEqual(nativeX402EvidenceSteps(null), { txSteps: [], unbound: [] });
  assert.deepEqual(nativeX402EvidenceSteps({ steps: [] }),
    { txSteps: [], unbound: [] });
});

test("verify-live: present native evidence without bound settle FAILs; only absent SKIPs", () => {
  const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");
  const section = src.slice(src.indexOf("native-x402 vault"),
    src.indexOf("Third-party facilitator settles"));
  // Selection goes through the shared bound selector, not bare continue.
  assert.match(section, /nativeX402EvidenceSteps\(ev\)/);
  assert.doesNotMatch(section, /for \(const step of ev\.steps/);
  // Present-but-no-bound-settle and unbound recorded steps FAIL named.
  assert.match(section,
    /expect\("native x402 evidence records a successful settle", false/);
  assert.match(section,
    /expect\("native x402 evidence steps are all bound recorded steps", false/);
  // Absence still SKIPs visibly (section header before the vault line).
  assert.match(src, /SKIP {2}no native x402 evidence file/);
});

test("native steps selection: shipped evidence selects its settle and denials", () => {
  const ev = JSON.parse(readFileSync(
    new URL("../demo/native-x402-deployment.json", import.meta.url), "utf8"));
  const { txSteps, unbound } = nativeX402EvidenceSteps(ev);
  assert.equal(unbound.length, 0);
  assert.equal(txSteps.length, 3);
  const ok = txSteps.filter(
    (s) => s.label === "compliant settle" && s.txStatus === "SUCCESS");
  assert.equal(ok.length, 1);
  assert.match(ok[0].txHash, /^[0-9a-f]{64}$/i);
  assert.equal(txSteps.filter((s) => s.txStatus === "FAILED").length, 2);
});
