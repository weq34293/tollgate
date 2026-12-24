import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeFailedSpend, fetchDenials } from "../src/indexer.js";

// Denial-envelope shape trust: decodeFailedSpend bare-converted
// envelope args with BigInt()/Number() inside a catch-all that
// returned null. Type-confused Horizon envelope XDR (hex string /
// bool / vec / u32 amount, hex/bool/rounded approval id, symbol
// payee, negative or past-i128 amount) was reinterpreted into a
// real denial record — or, when BigInt() threw (symbol amount,
// missing arg), the refusal vanished silently while fetchDenials
// coverage still reported complete. Honest contract shapes via
// scValToNative are i128/u64 -> bigint, u32 -> number, Address ->
// StrKey string, so malformed shapes are distinguishable and now
// refuse named; fetchDenials marks coverage incomplete instead of
// dropping the record. Non-vault / non-denial txs still decode null.
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const agent = StellarSdk.Keypair.random();
const mk = (fn, args) => new StellarSdk.TransactionBuilder(
  new StellarSdk.Account(agent.publicKey(), "1"),
  { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
).addOperation(new StellarSdk.Contract(VAULT).call(fn, ...args))
  .setTimeout(60).build().toXDR();
const A = StellarSdk.Address.fromString(MERCHANT).toScVal();
const i128 = (v) => StellarSdk.nativeToScVal(v, { type: "i128" });
const u32 = (v) => StellarSdk.nativeToScVal(v, { type: "u32" });
const u64 = (v) => StellarSdk.nativeToScVal(v, { type: "u64" });
const str = (v) => StellarSdk.nativeToScVal(v, { type: "string" });
const sym = (v) => StellarSdk.nativeToScVal(v, { type: "symbol" });
const bool = (v) => StellarSdk.nativeToScVal(v, { type: "bool" });
const vec = (v) => StellarSdk.xdr.ScVal.scvVec(v);
const I128_MAX = (1n << 127n) - 1n;
const malformed = (fn, args, field) => assert.throws(
  () => decodeFailedSpend({ envelopeXdr: mk(fn, args), resultXdr: null }, VAULT),
  new RegExp(`malformed denial: ${field} has the wrong shape`));

test("decodeFailedSpend refuses type-confused envelope args named", () => {
  malformed("spend", [A, str("0xe4e1c0")], "amount");
  malformed("spend", [A, bool(true)], "amount");
  malformed("spend", [A, vec([u32(20000000)])], "amount");
  malformed("spend", [A, sym("lots")], "amount");
  malformed("spend", [A, u32(20000000)], "amount");
  malformed("spend", [A, i128(-5n)], "amount");
  malformed("spend", [A, StellarSdk.nativeToScVal(1n << 127n, { type: "u128" })], "amount");
  malformed("spend", [A], "amount");
  malformed("spend", [bool(true), i128(5n)], "to");
  malformed("spend", [sym("notanaddress"), i128(5n)], "to");
  malformed("approve_spend", [str("0x2a")], "request id");
  malformed("approve_spend", [bool(true)], "request id");
  malformed("approve_spend", [u64((1n << 60n) + 1n)], "request id");
  malformed("reject_spend", [StellarSdk.nativeToScVal(-3n, { type: "i64" })], "request id");
  malformed("deposit", [str("0x10")], "amount");
  malformed("withdraw", [bool(false)], "amount");
  malformed("set_merchant_cap", [sym("shop"), i128(1n)], "merchant");
  malformed("set_merchant_cap", [A, bool(true)], "cap");
  malformed("add_merchant", [sym("shop")], "merchant");
  malformed("rotate_agent", [sym("newagent")], "new agent");
  malformed("set_allowlist", [str("everyone")], "allowlist");
  malformed("set_allowlist", [vec([sym("shop")])], "allowlist");
  malformed("update_limits",
    [bool(true), i128(1n), u32(1), u32(0), i128(0n)], "perTxCap");
  malformed("update_limits",
    [i128(1n), str("0x10"), u32(1), u32(0), i128(0n)], "windowLimit");
  malformed("update_limits",
    [i128(1n), i128(1n), bool(false), u32(0), i128(0n)], "maxTxsPerWindow");
  malformed("update_limits",
    [i128(1n), i128(1n), u32(1), vec([]), i128(0n)], "expiresLedger");
  malformed("update_limits",
    [i128(1n), i128(1n), u32(1), u32(0), i128(-1n)], "approvalThreshold");
});

test("fetchDenials marks malformed denial envelopes incomplete, keeps honest ones", async () => {
  const owner = StellarSdk.Keypair.random();
  const recs = [
    { successful: false, hash: "a1".repeat(32), ledger: 70,
      created_at: "2026-12-23T00:00:00Z",
      envelope_xdr: mk("spend", [A, sym("lots")]), result_xdr: null },
    { successful: false, hash: "a2".repeat(32), ledger: 71,
      created_at: "2026-12-23T00:01:00Z",
      envelope_xdr: mk("spend", [A, i128(30000000n)]),
      result_xdr: "Error(Contract, #5)" },
  ];
  const { denials, coverage } = await fetchDenials(
    { agent: agent.publicKey(), owner: owner.publicKey(), contractId: VAULT },
    async () => null,
    { fetchImpl: async (u) => ({ ok: true, json: async () => (
        { _embedded: { records: u.includes(agent.publicKey()) ? recs : [] },
          _links: {} }) }),
      getTransaction: async () => { throw new Error("retention dropped"); } });
  assert.equal(denials.length, 1);
  assert.equal(denials[0].txHash, "a2".repeat(32));
  assert.equal(coverage.complete, false);
  assert.match(coverage.error, /malformed denial: amount has the wrong shape/);
});

test("honest denial envelope boundaries stay exact, foreign txs still null", () => {
  const zero = decodeFailedSpend(
    { envelopeXdr: mk("spend", [A, i128(0n)]), resultXdr: null }, VAULT);
  assert.equal(zero.amount, 0n);
  assert.equal(zero.to, MERCHANT);
  const max = decodeFailedSpend(
    { envelopeXdr: mk("spend", [A, i128(I128_MAX)]), resultXdr: null }, VAULT);
  assert.equal(max.amount, I128_MAX);
  const id = decodeFailedSpend({ envelopeXdr: mk("approve_spend",
    [u64(BigInt(Number.MAX_SAFE_INTEGER))]), resultXdr: null }, VAULT);
  assert.equal(id.requestId, Number.MAX_SAFE_INTEGER);
  const limits = decodeFailedSpend({ envelopeXdr: mk("update_limits",
    [i128(0n), i128(I128_MAX), u32(4294967295), u32(4294967295), i128(0n)]),
    resultXdr: null }, VAULT);
  assert.equal(limits.limits.windowLimit, I128_MAX);
  assert.equal(limits.limits.maxTxsPerWindow, 4294967295);
  assert.equal(limits.limits.expiresLedger, 4294967295);
  const allow = decodeFailedSpend({ envelopeXdr: mk("set_allowlist",
    [StellarSdk.nativeToScVal([MERCHANT], { type: ["address"] })]),
    resultXdr: null }, VAULT);
  assert.equal(allow.merchantCount, 1);
  // Foreign contract / non-denial method / garbage envelope: null,
  // not a malformed-denial throw.
  assert.equal(decodeFailedSpend({ envelopeXdr: mk("spend", [A, i128(1n)]) },
    "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"), null);
  assert.equal(decodeFailedSpend(
    { envelopeXdr: mk("balance", []), resultXdr: null }, VAULT), null);
  assert.equal(decodeFailedSpend(
    { envelopeXdr: "not-xdr", resultXdr: null }, VAULT), null);
});
