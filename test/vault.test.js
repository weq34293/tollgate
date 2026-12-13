import { test } from "node:test";
import assert from "node:assert";
import { toStroops, fromStroops, DENY_REASONS } from "../src/vault.js";
test("stroops conversion is exact", () => {
  assert.equal(toStroops("1.5"), 15000000n);
  assert.equal(toStroops(2), 20000000n);
  assert.equal(toStroops("0.0000001"), 1n);
  assert.equal(fromStroops(15000000n), "1.5");
  assert.equal(fromStroops(20000000n), "2");
});
test("rejects more than 7 decimals and junk", () => {
  assert.throws(() => toStroops("0.00000001"));
  assert.throws(() => toStroops("abc"));
  assert.throws(() => toStroops("-1"));
});
test("every contract error code has a machine-readable reason", () => {
  for (let i = 1; i <= 18; i++) {
    assert.ok(DENY_REASONS[i].code && DENY_REASONS[i].message && DENY_REASONS[i].fix, `code ${i}`);
  }
  assert.equal(DENY_REASONS[12].code, "ALLOWLIST_TOO_LARGE");
  assert.equal(DENY_REASONS[13].code, "SELF_DEALING");
  assert.equal(DENY_REASONS[14].code, "MERCHANT_CAP_EXCEEDED");
  assert.equal(DENY_REASONS[15].code, "APPROVAL_REQUIRED");
  assert.match(DENY_REASONS[15].fix, /requestSpend/);
  assert.equal(DENY_REASONS[16].code, "PENDING_NOT_FOUND");
  assert.equal(DENY_REASONS[17].code, "PENDING_EXPIRED");
  assert.equal(DENY_REASONS[18].code, "APPROVAL_QUEUE_FULL");
});
