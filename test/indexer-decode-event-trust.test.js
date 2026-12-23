import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeEvent } from "../src/indexer.js";

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const sym = (s) => StellarSdk.nativeToScVal(s, { type: "symbol" });
const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const b64 = (v) => v.toXDR("base64");
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const u32 = (n) => StellarSdk.nativeToScVal(n, { type: "u32" });
const vec = (xs) => StellarSdk.xdr.ScVal.scvVec(xs);
const str = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });

const spendEv = (amount, windowSpent = i128(15000000n), ledger = u32(6224345)) => ({
  contractId: VAULT,
  topic: [sym("spend"), addr(MERCHANT)].map(b64),
  value: b64(vec([amount, windowSpent, ledger])),
  ledger: 6224345, txHash: "ab".repeat(32),
});
const ownerEv = (action, data, topics2 = []) => ({
  contractId: VAULT,
  topic: [sym(action), ...topics2].map(b64),
  value: b64(data), ledger: 6224400, txHash: "cd".repeat(32),
});

// A type-confused RPC event (compromised/malformed endpoint XDR)
// must fail closed named — fetchVaultEvents already turns a decode
// throw into salvaged partialEvents + incomplete coverage — never
// BigInt()/Number()-reinterpret a string/bool/vec shape into a
// real spend amount, ledger or guard value in the audit trail.
test("decodeEvent refuses type-confused amount/ledger shapes", () => {
  const badAmounts = [
    str("0xe4e1c0"), str("15000000"), str(" 15000000 "), str(""),
    bool(true), bool(false), u32(15000000),
    StellarSdk.nativeToScVal(-5, { type: "i32" }),
    vec([u32(15000000)]), vec([]), sym("15000000"),
    i128(-5n), // negative spend
    StellarSdk.nativeToScVal(1n << 127n, { type: "u128" }), // past i128
    StellarSdk.xdr.ScVal.scvVoid(),
  ];
  for (const bad of badAmounts) {
    assert.throws(() => decodeEvent(spendEv(bad)), /malformed event/);
    assert.throws(() => decodeEvent(spendEv(i128(1n), bad)), /malformed event/);
  }
  const badLedgers = [
    str("0x5f0001"), bool(true), vec([u32(6224345)]),
    i128(99999999999999999999n), i128(6224345n),
  ];
  for (const bad of badLedgers) {
    assert.throws(() => decodeEvent(spendEv(i128(1n), i128(1n), bad)),
      /malformed event/);
  }
  // Transfer (native x402 spend record) amount + RPC ledger field.
  const transfer = (value, ledger = 6224400) => ({
    contractId: VAULT,
    topic: [sym("transfer"), addr(VAULT), addr(MERCHANT)].map(b64),
    value: b64(value), ledger, txHash: "cd".repeat(32),
  });
  assert.throws(() => decodeEvent(transfer(str("0x4c4b40"))), /malformed event/);
  assert.throws(() => decodeEvent(transfer(bool(true))), /malformed event/);
  assert.throws(() => decodeEvent(transfer(i128(-1n))), /malformed event/);
  assert.throws(() => decodeEvent(transfer(i128(1n), "6224400")), /malformed event/);
  assert.throws(() => decodeEvent(transfer(i128(1n), 6224400.5)), /malformed event/);
  // Approval: id is u64 (bigint), amount i128, expires/ledger u32.
  const approval = (data) => ownerEv("requested", vec(data), [addr(MERCHANT)]);
  const good = [StellarSdk.nativeToScVal(1n, { type: "u64" }),
    i128(20000000n), u32(6241980), u32(6224700)];
  assert.throws(() => decodeEvent(approval([str("0x1"), ...good.slice(1)])),
    /malformed event/);
  assert.throws(() => decodeEvent(approval(
    [StellarSdk.nativeToScVal(1n << 60n, { type: "u64" }), ...good.slice(1)])),
    /malformed event/); // id past safe-integer: Number() would round it
  assert.throws(() => decodeEvent(approval(
    [good[0], bool(true), good[2], good[3]])), /malformed event/);
  assert.throws(() => decodeEvent(approval(
    [good[0], good[1], bool(false), good[3]])), /malformed event/);
  assert.throws(() => decodeEvent(approval(good.slice(0, 3))),
    /malformed event/); // truncated requested tuple
  // Owner money/policy: cap/deposit/limits amounts i128, count and
  // maxTxs/expires u32, short tuples never silently null.
  assert.throws(() => decodeEvent(ownerEv("m_cap",
    vec([str("0x1312d00"), u32(6224600)]), [addr(MERCHANT)])), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("deposit",
    vec([bool(true), u32(6224800)]))), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("allowlist",
    vec([str("0x3"), u32(6224800)]))), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("limits", vec([
    i128(1n), i128(2n), bool(false), u32(0), i128(3n), u32(6224800)]))),
    /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("limits", vec([
    i128(1n), i128(2n), u32(20), bool(false), i128(3n), u32(6224800)]))),
    /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("limits",
    vec([i128(1n), u32(6224800)]))), /malformed event/);
  assert.throws(() => decodeEvent(ownerEv("paused", str("6224400"))),
    /malformed event/);
  // Non-tuple spend value.
  assert.throws(() => decodeEvent({ ...spendEv(i128(1n)), value: b64(i128(1n)) }),
    /malformed event/);
});

test("decodeEvent honest edges stay exact", () => {
  const e = decodeEvent(spendEv(i128(0n), i128((1n << 127n) - 1n),
    u32(4294967295)));
  assert.equal(e.amount, 0n);
  assert.equal(e.windowSpent, (1n << 127n) - 1n);
  assert.equal(e.ledger, 4294967295);
  const req = decodeEvent(ownerEv("requested", vec([
    StellarSdk.nativeToScVal(BigInt(Number.MAX_SAFE_INTEGER), { type: "u64" }),
    i128(20000000n), u32(0), u32(6224700)]), [addr(MERCHANT)]));
  assert.equal(req.id, Number.MAX_SAFE_INTEGER);
  assert.equal(req.expiresLedger, 0);
  const cap = decodeEvent(ownerEv("m_cap",
    vec([i128(0n), u32(6224601)]), [addr(MERCHANT)]));
  assert.equal(cap.cap, 0n); // cleared sub-budget stays 0, not refused
  const limits = decodeEvent(ownerEv("limits", vec([
    i128(0n), i128(0n), u32(0), u32(4294967295), i128(0n), u32(6224800)])));
  assert.deepEqual(limits.limits, {
    perTxCap: 0n, windowLimit: 0n, maxTxsPerWindow: 0,
    expiresLedger: 4294967295, approvalThreshold: 0n,
  });
  const paused = decodeEvent(ownerEv("paused", u32(6224400)));
  assert.equal(paused.ledger, 6224400);
});
