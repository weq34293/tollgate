// verify-live fleet SKIP discipline: the merchant-cap (#14) and
// approval (#15) blocks are capability-gated — a vault deployed
// before those guards SKIPs. But the gate was a bare catch-all:
// ANY failure (RPC 500, malformed retval, contract panic) printed
// "vault predates merchant caps/approvals" and the run exited 0
// all-PASS. Probe (stub RPC/Horizon, real verify-live): readCall
// HTTP 500 on every vault produced byte-identical SKIP lines to a
// genuine legacy vault (non-existent contract function), exit 0;
// a malformed string retval for get_merchant_cap also SKIPped as
// predates, exit 0. Only a missing method is a legacy vault;
// everything else is a named FAIL. The fleet checkSpend dry-runs
// were bare top-level awaits: a non-denial simulation error
// (wasm trap) crashed with a raw stack trace — the
// unhandledRejection handler does not catch top-level await —
// and no later vault/section was checked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");

test("verify-live fleet: only a missing contract method SKIPs as predates", () => {
  assert.match(src, /function isMissingMethod\(e\) \{[^}]*non-existent contract function/s);
  // No bare catch-all may print a predates SKIP.
  assert.doesNotMatch(src, /catch \{[^}]*SKIP {2}vault predates/s);
  assert.match(src, /catch \(e\) \{[^}]*isMissingMethod\(e\)[^}]*SKIP {2}vault predates merchant caps/s);
  assert.match(src, /catch \(e\) \{[^}]*isMissingMethod\(e\)[^}]*SKIP {2}vault predates approvals/s);
});

test("verify-live fleet: non-legacy merchant/approval failures FAIL named", () => {
  assert.match(src, /expect\("merchant sub-budget check runnable", false/);
  assert.match(src, /expect\("approval check runnable", false/);
  // The inner merchant-cap read inside the approval block may only
  // swallow a missing method; other failures rethrow to the named
  // approval FAIL instead of silently unbinding #14.
  assert.match(src, /catch \(e\) \{ if \(!isMissingMethod\(e\)\) throw e; \}/);
  // A malformed get_policy retval (string, not a struct) must not
  // read as threshold 0 / no approval guard.
  assert.match(src, /typeof policy !== "object"/);
});

test("verify-live fleet: checkSpend dry-runs cannot crash the run bare", () => {
  // Every fleet checkSpend goes through the guarded helper; the
  // only direct client.checkSpend calls left are inside the
  // merchant/approval try blocks whose catch now FAILs named.
  assert.match(src, /async function spendCheck\(label, fn\)/);
  assert.match(src, /catch \(e\) \{[^}]*expect\(`\$\{label\} runnable`, false/s);
  for (const label of ["compliant spend check", "over-cap spend check",
    "self-dealing spend check", "stranger spend check"]) {
    assert.ok(src.includes(`spendCheck("${label}"`), `missing guarded ${label}`);
  }
});
