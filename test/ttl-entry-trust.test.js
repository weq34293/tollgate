// TTL entry trust: the residual scValToNative / ledger-entry surface
// past Policy.token. liveUntilLedgerSeq was bare-subtracted, so a
// type-confused RPC entry ("garbage"/{}/numeric-string/Infinity/
// float/past-u32 liveUntil) assessed "ok" with NaN/Infinity
// remaining and summary.healthy stayed true; a duplicate ledger
// entry (due first, ok second) overwrote the due one in the key
// map; null/keyless/non-array entries crashed unnamed. In instance
// storage, a second Allowlist (valid -> empty) or Policy item
// silently overwrote the first (merchant/token entries untracked,
// healthy), Allowlist keys in any shape scValToNative maps to the
// string "Allowlist" (scvString, bare symbol, vec[string],
// vec[symbol,address]) were accepted as the contract's
// vec[symbol] DataKey, scvString allowlist elements posed as
// addresses, and an allowlist past the contract's MAX_MERCHANTS=64
// tracked unbounded entries. Malformed shapes now name
// entryProblems/discoveryProblems and break healthy; duplicates
// keep the first/most-conservative reading; honest edges exact.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  assessTtl, summarizeTtl, checkVaultTtl, maintainVaultTtl,
  instanceLedgerKey, codeLedgerKey, merchantWindowLedgerKey,
  tokenBalanceLedgerKey,
} from "../src/ttl.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const LATEST = 6_300_000;
const keyId = (k) => k.toXDR("base64");
const merchant = StellarSdk.Keypair.random().publicKey();
const token = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const token2 = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 8));
const wasmHash = Buffer.alloc(32, 7);
const keySym = (s) => StellarSdk.xdr.ScVal.scvVec(
  [StellarSdk.xdr.ScVal.scvSymbol(s)]);
const allow = { key: keySym("Allowlist"),
  val: StellarSdk.nativeToScVal([StellarSdk.Address.fromString(merchant)],
    { type: "address" }) };
const allowEmpty = { key: keySym("Allowlist"),
  val: StellarSdk.nativeToScVal([], { type: "address" }) };
const pol = { key: keySym("Policy"),
  val: StellarSdk.nativeToScVal({ token }) };
const pol2 = { key: keySym("Policy"),
  val: StellarSdk.nativeToScVal({ token: token2 }) };

function mockRpc(storage, { liveOverride = {}, extra = null,
  entriesMut = null } = {}) {
  const live = new Map([
    [keyId(codeLedgerKey(wasmHash)), LATEST + 400_000],
    [keyId(merchantWindowLedgerKey(VAULT, merchant)), LATEST + 400_000],
    [keyId(tokenBalanceLedgerKey(token, VAULT)), LATEST + 400_000],
    [keyId(tokenBalanceLedgerKey(token2, VAULT)), LATEST + 400_000],
    [keyId(instanceLedgerKey(VAULT)), LATEST + 400_000],
  ]);
  return {
    sent: 0,
    async getLedgerEntries(...keys) {
      let entries = [];
      for (const key of keys) {
        const id = keyId(key);
        if (!live.has(id)) continue;
        entries.push({ key,
          liveUntilLedgerSeq: id in liveOverride
            ? liveOverride[id] : live.get(id),
          val: id === keyId(instanceLedgerKey(VAULT))
            ? { contractData: { val: { instance: {
                executable: { type: "contractExecutableWasm",
                  value: wasmHash }, storage } } } }
            : { contractData: { val: StellarSdk.xdr.ScVal.scvVoid() } } });
      }
      if (extra) entries = extra(entries);
      if (entriesMut) return entriesMut(entries);
      return { entries, latestLedger: LATEST };
    },
    async getAccount(pub) { return new StellarSdk.Account(pub, "1"); },
    async sendTransaction() { this.sent++; return { status: "PENDING" }; },
  };
}

test("ttl entry: assessTtl/summarizeTtl strict u32 shapes, honest edges exact", () => {
  for (const v of ["6700000", "garbage", {}, [], [6700000], true,
    6700000.5, Infinity, NaN, -1, 4294967296]) {
    assert.throws(() => assessTtl(
      [{ kind: "instance", label: "i", liveUntilLedgerSeq: v }],
      { latestLedger: LATEST, thresholdLedgers: 100 }),
      /liveUntilLedgerSeq/, String(v));
  }
  for (const v of [String(LATEST), LATEST + 0.5, 4294967296, Infinity]) {
    assert.throws(() => assessTtl(
      [{ kind: "instance", label: "i", liveUntilLedgerSeq: LATEST + 400000 }],
      { latestLedger: v, thresholdLedgers: 100 }), /latestLedger/, String(v));
  }
  assert.throws(() => assessTtl(
    [{ kind: "instnace", label: "i", liveUntilLedgerSeq: null }],
    { latestLedger: LATEST, thresholdLedgers: 100 }), /kind/);
  assert.throws(() => summarizeTtl(
    [{ status: "ok ", remainingLedgers: 5 }]), /status/);
  // Honest: 0 and u32-max liveUntil, due at threshold, absent merchant.
  const a = assessTtl([
    { kind: "instance", label: "i", liveUntilLedgerSeq: 0 },
    { kind: "code", label: "c", liveUntilLedgerSeq: 4294967295 },
    { kind: "merchantCap", label: "m", liveUntilLedgerSeq: null },
  ], { latestLedger: LATEST, thresholdLedgers: 100 });
  assert.deepEqual(a.map((e) => e.status), ["due", "ok", "absent"]);
  assert.equal(summarizeTtl(a).healthy, false);
  assert.equal(summarizeTtl(a.slice(1)).healthy, true);
  assert.equal(summarizeTtl(a.slice(1)).malformed, 0);
});

test("ttl entry: malformed liveUntil is named malformed, never healthy ok; maintain sends nothing", async () => {
  const winId = keyId(merchantWindowLedgerKey(VAULT, merchant));
  for (const v of ["garbage", {}, String(LATEST + 400000), Infinity,
    LATEST + 400000.5, 4294967296, null, true]) {
    const r = await checkVaultTtl({ contractId: VAULT,
      rpcImpl: mockRpc([allow, pol], { liveOverride: { [winId]: v } }) });
    assert.equal(r.summary.healthy, false, String(v));
    assert.match(r.entryProblems.join("; "), /liveUntilLedgerSeq/);
    assert.deepEqual(r.summary.entryProblems, r.entryProblems);
    const win = r.entries.find((e) => e.kind === "merchantWindow");
    assert.equal(win.status, "malformed", String(v));
    assert.equal(win.remainingLedgers, null);
    assert.equal(r.summary.malformed, 1);
  }
  const rpc = mockRpc([allow, pol],
    { liveOverride: { [keyId(instanceLedgerKey(VAULT))]: "garbage" } });
  const m = await maintainVaultTtl({ contractId: VAULT,
    signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc,
    sleepImpl: async () => {} });
  assert.equal(m.healthy, false);
  assert.equal(rpc.sent, 0);
  // Honest check stays healthy with no entry problems.
  const ok = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([allow, pol]) });
  assert.equal(ok.summary.healthy, true);
  assert.deepEqual(ok.entryProblems, []);
});

test("ttl entry: duplicate/malformed ledger entries named, due never overwritten", async () => {
  const winId = keyId(merchantWindowLedgerKey(VAULT, merchant));
  const dup = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([allow, pol], {
      liveOverride: { [winId]: LATEST + 1000 },
      extra: (entries) => {
        const e = entries.find((x) => keyId(x.key) === winId);
        if (e) entries.push({ ...e, liveUntilLedgerSeq: LATEST + 400000 });
        return entries;
      } }) });
  assert.equal(dup.summary.healthy, false);
  assert.match(dup.entryProblems.join("; "), /duplicate/);
  assert.equal(dup.entries.find((e) => e.kind === "merchantWindow").status,
    "due");
  for (const mut of [
    (entries) => [...entries, null],
    (entries) => [...entries, { liveUntilLedgerSeq: LATEST + 400000 }],
    (entries) => [...entries, { key: "junk",
      liveUntilLedgerSeq: LATEST + 400000 }],
  ]) {
    const r = await checkVaultTtl({ contractId: VAULT,
      rpcImpl: mockRpc([allow, pol], { extra: mut }) });
    assert.equal(r.summary.healthy, false);
    assert.match(r.entryProblems.join("; "), /ledger entr/);
  }
  const nonArray = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([allow, pol],
      { entriesMut: () => ({ entries: "garbage", latestLedger: LATEST }) }) });
  assert.equal(nonArray.summary.healthy, false);
  assert.match(nonArray.entryProblems.join("; "), /ledger entr/);
});

test("ttl discovery residual: duplicate/key-shape/string-element/oversize storage named, first kept", async () => {
  // Duplicate Allowlist valid->empty must not untrack the merchant.
  const dupAllow = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([allow, allowEmpty, pol], {
      liveOverride: {
        [keyId(merchantWindowLedgerKey(VAULT, merchant))]: LATEST + 1000 } }) });
  assert.deepEqual(dupAllow.discovered.merchants, [merchant]);
  assert.equal(dupAllow.summary.healthy, false);
  assert.match(dupAllow.discoveryProblems.join("; "), /duplicate.*Allowlist/);
  // Duplicate Policy keeps the first token.
  const dupPol = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([allow, pol, pol2]) });
  assert.equal(dupPol.discovered.token, token);
  assert.equal(dupPol.summary.healthy, false);
  assert.match(dupPol.discoveryProblems.join("; "), /duplicate.*Policy/);
  // Key shapes scValToNative flattens to "Allowlist" are not DataKey.
  for (const key of [
    StellarSdk.xdr.ScVal.scvString("Allowlist"),
    StellarSdk.xdr.ScVal.scvSymbol("Allowlist"),
    StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvString("Allowlist")]),
    StellarSdk.xdr.ScVal.scvVec([StellarSdk.xdr.ScVal.scvSymbol("Allowlist"),
      StellarSdk.Address.fromString(merchant).toScVal()]),
  ]) {
    const r = await checkVaultTtl({ contractId: VAULT,
      rpcImpl: mockRpc([{ key, val: allow.val }, pol]) });
    assert.equal(r.summary.healthy, false, key.type);
    assert.deepEqual(r.discovered.merchants, []);
    assert.match(r.discoveryProblems.join("; "), /Allowlist/);
  }
  // scvString element posing as an address is not an address.
  const strElem = { key: keySym("Allowlist"),
    val: StellarSdk.nativeToScVal([merchant]) };
  const rStr = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([strElem, pol]) });
  assert.deepEqual(rStr.discovered.merchants, []);
  assert.equal(rStr.summary.healthy, false);
  assert.match(rStr.discoveryProblems.join("; "), /Allowlist/);
  // Past MAX_MERCHANTS=64: named, tracked set capped; exactly 64 honest.
  const mk = (n) => ({ key: keySym("Allowlist"),
    val: StellarSdk.nativeToScVal(
      Array.from({ length: n }, () =>
        StellarSdk.Address.fromString(
          StellarSdk.Keypair.random().publicKey())),
      { type: "address" }) });
  const over = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([mk(65), pol]) });
  assert.equal(over.discovered.merchants.length, 64);
  assert.equal(over.summary.healthy, false);
  assert.match(over.discoveryProblems.join("; "), /Allowlist.*64/);
  const exact = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc([mk(64), pol]) });
  assert.equal(exact.discovered.merchants.length, 64);
  assert.deepEqual(exact.discoveryProblems, []);
  assert.equal(exact.summary.healthy, true);
});
