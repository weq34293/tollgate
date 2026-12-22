// verify-live native getTransaction SKIP discipline: re-decoding a
// denial code from RPC diagnostics is capability-gated on RPC
// retention — a tx aged out of retention (status NOT_FOUND) SKIPs.
// But the gate was a bare catch-all: ANY getTransaction failure
// (HTTP 500, JSON-RPC error, malformed result) printed "RPC
// getTransaction failed" SKIP and the run exited 0 all-PASS, the
// denial codes never re-decoded. Probe (stub RPC/Horizon, real
// verify-live): NOT_FOUND, HTTP 500, RPC error, result null,
// status "MAYBE" and result "garbage" all SKIPped with exit 0 —
// a method-specific RPC fault was indistinguishable in outcome
// from genuine retention expiry. Only NOT_FOUND is retention;
// everything else is a named FAIL, like the fleet RPC faults and
// the bogus-signer probe. An unknown status carrying parseable
// XDR must not PASS on diagnostics alone either.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");

test("verify-live native: only NOT_FOUND SKIPs as beyond RPC retention", () => {
  assert.match(src, /got\.status === "NOT_FOUND"\) \{\s*\n\s*console\.log\(`SKIP {2}\$\{step\.label\} tx beyond RPC retention/);
  // No bare catch-all may SKIP a getTransaction failure.
  assert.doesNotMatch(src, /catch \{[^}]*SKIP {2}RPC getTransaction failed/s);
  assert.doesNotMatch(src, /SKIP {2}RPC getTransaction failed/);
});

test("verify-live native: getTransaction failure FAILs named, later checks still run", () => {
  assert.match(src, /catch \(e\) \{[^}]*expect\(`native x402 \$\{step\.label\} code re-decode runnable`, false/s);
  // The FAIL names the underlying error, not a bare label.
  assert.match(src, /code re-decode runnable`, false,\s*\n?\s*e\?\.message \?\? String\(e\)\)/);
});

test("verify-live native: unknown getTransaction status FAILs, never PASSes on diagnostics", () => {
  assert.match(src, /got\.status !== "SUCCESS" && got\.status !== "FAILED"/);
  assert.match(src, /expect\(`native x402 \$\{step\.label\} tx status readable via RPC`, false/);
});
