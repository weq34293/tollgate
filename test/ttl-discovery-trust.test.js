// TTL discovery trust: checkVaultTtl discovers the allowlist, the
// policy token and the wasm hash from the instance storage, and
// tracks merchant cap/window, token-balance and code entries from
// what it found. Discovery was best-effort silent: an instance
// present with empty/non-array storage, a missing Allowlist or
// Policy item, a non-wasm/missing executable, or a null storage
// item first (aborting the whole scan) dropped those entries from
// tracking and summary.healthy stayed true while the untracked
// merchant/token/code entries counted down to archival — the
// keeper cron exited 0. Invalid merchant/token strings instead
// crashed unnamed in the SDK. Probe (mock RPC, instance/code ok,
// merchant-window/token/code due): every malformed shape above
// reported healthy=true hiding the due entry. A present instance
// whose discovery is incomplete is now named in discoveryProblems
// and breaks healthy, unless the caller explicitly supplied the
// merchants/token discovery could not see (the archived-instance
// escape hatch). An absent instance adds no discovery problem:
// it is already unhealthy as archived-or-absent.
import { test } from "node:test";
import assert from "node:assert";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  checkVaultTtl, maintainVaultTtl, instanceLedgerKey, codeLedgerKey,
  merchantWindowLedgerKey, tokenBalanceLedgerKey,
} from "../src/ttl.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const LATEST = 6_300_000;
const keyId = (k) => k.toXDR("base64");
const merchant = StellarSdk.Keypair.random().publicKey();
const token = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const wasmHash = Buffer.alloc(32, 7);
const keySym = (s) => StellarSdk.xdr.ScVal.scvVec(
  [StellarSdk.xdr.ScVal.scvSymbol(s)]);
const allow = { key: keySym("Allowlist"),
  val: StellarSdk.nativeToScVal([StellarSdk.Address.fromString(merchant)],
    { type: "address" }) };
const pol = { key: keySym("Policy"),
  val: StellarSdk.nativeToScVal({ token }) };
const W = { type: "contractExecutableWasm", value: wasmHash };

// instance/code ok; merchant-window/token/code due unless opted ok,
// so a variant that hides a due entry would read healthy pre-fix.
function mockRpc(instanceVal, { merchantDue = true, tokenDue = true,
  codeDue = false, instancePresent = true } = {}) {
  const live = new Map([
    [keyId(codeLedgerKey(wasmHash)), LATEST + (codeDue ? 1_000 : 400_000)],
    [keyId(merchantWindowLedgerKey(VAULT, merchant)),
      LATEST + (merchantDue ? 1_000 : 400_000)],
    [keyId(tokenBalanceLedgerKey(token, VAULT)),
      LATEST + (tokenDue ? 1_000 : 400_000)],
  ]);
  if (instancePresent)
    live.set(keyId(instanceLedgerKey(VAULT)), LATEST + 400_000);
  return {
    sent: 0,
    async getLedgerEntries(...keys) {
      const entries = [];
      for (const key of keys) {
        const id = keyId(key);
        if (!live.has(id)) continue;
        entries.push({ key, liveUntilLedgerSeq: live.get(id),
          val: id === keyId(instanceLedgerKey(VAULT))
            ? { contractData: { val: { instance: instanceVal } } }
            : { contractData: { val: StellarSdk.xdr.ScVal.scvVoid() } } });
      }
      return { entries, latestLedger: LATEST };
    },
    async getAccount(pub) { return new StellarSdk.Account(pub, "1"); },
    async sendTransaction() { this.sent++; return { status: "PENDING" }; },
  };
}

test("ttl discovery: empty/non-array storage is unhealthy, named", async () => {
  for (const storage of [[], "garbage"]) {
    const r = await checkVaultTtl({ contractId: VAULT,
      rpcImpl: mockRpc({ executable: W, storage }) });
    assert.equal(r.summary.healthy, false, JSON.stringify(storage));
    assert.ok(r.discoveryProblems.length >= 1);
    assert.match(r.discoveryProblems.join("; "), /Allowlist|storage/);
    assert.deepEqual(r.summary.discoveryProblems, r.discoveryProblems);
  }
});

test("ttl discovery: missing Allowlist breaks healthy; explicit merchants compensate", async () => {
  const rpc = () => mockRpc({ executable: W, storage: [pol] },
    { tokenDue: false });
  const r = await checkVaultTtl({ contractId: VAULT, rpcImpl: rpc() });
  assert.equal(r.summary.healthy, false);
  assert.match(r.discoveryProblems.join("; "), /Allowlist/);
  // Caller-supplied merchants are the completeness assertion when
  // discovery cannot see the allowlist; problem still reported.
  const ok = await checkVaultTtl({ contractId: VAULT, merchants: [merchant],
    rpcImpl: mockRpc({ executable: W, storage: [pol] },
      { merchantDue: false, tokenDue: false }) });
  assert.equal(ok.summary.healthy, true);
  assert.match(ok.discovered.problems.join("; "), /Allowlist/);
  assert.deepEqual(ok.summary.discoveryProblems, []);
});

test("ttl discovery: missing Policy/token breaks healthy; explicit token or no-balance compensates", async () => {
  const r = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc({ executable: W, storage: [allow] },
      { merchantDue: false }) });
  assert.equal(r.summary.healthy, false);
  assert.match(r.discoveryProblems.join("; "), /Policy|token/);
  const ok = await checkVaultTtl({ contractId: VAULT,
    tokenContractId: token,
    rpcImpl: mockRpc({ executable: W, storage: [allow] },
      { merchantDue: false, tokenDue: false }) });
  assert.equal(ok.summary.healthy, true);
  const noBal = await checkVaultTtl({ contractId: VAULT,
    includeTokenBalance: false,
    rpcImpl: mockRpc({ executable: W, storage: [allow] },
      { merchantDue: false }) });
  assert.equal(noBal.summary.healthy, true);
});

test("ttl discovery: missing/non-wasm executable breaks healthy (code untracked)", async () => {
  for (const executable of [undefined,
    { type: "contractExecutableStellarAsset" },
    { type: "contractExecutableWasm", value: Buffer.alloc(4) }]) {
    const r = await checkVaultTtl({ contractId: VAULT,
      rpcImpl: mockRpc({ executable, storage: [allow, pol] },
        { merchantDue: false, tokenDue: false, codeDue: true }) });
    assert.equal(r.summary.healthy, false, JSON.stringify(executable?.type));
    assert.match(r.discoveryProblems.join("; "), /executable|wasm|code/);
    assert.ok(!r.entries.some((e) => e.kind === "code"));
  }
});

test("ttl discovery: unparseable storage item named, later items still discovered", async () => {
  const r = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc({ executable: W, storage: [null, allow, pol] },
      { merchantDue: false, tokenDue: false }) });
  assert.deepEqual(r.discovered.merchants, [merchant]);
  assert.equal(r.discovered.token, token);
  assert.equal(r.summary.healthy, false);
  assert.match(r.discoveryProblems.join("; "), /storage item/);
});

test("ttl discovery: invalid merchant/token strings named, never unnamed SDK crash", async () => {
  const badAllow = { key: keySym("Allowlist"),
    val: StellarSdk.nativeToScVal(["not-an-address"]) };
  const r = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc({ executable: W, storage: [badAllow, pol] },
      { tokenDue: false }) });
  assert.equal(r.summary.healthy, false);
  assert.match(r.discoveryProblems.join("; "), /Allowlist/);
  assert.deepEqual(r.discovered.merchants, []);
  const badPol = { key: keySym("Policy"),
    val: StellarSdk.nativeToScVal({ token: "junk" }) };
  const r2 = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc({ executable: W, storage: [allow, badPol] },
      { merchantDue: false }) });
  assert.equal(r2.summary.healthy, false);
  assert.match(r2.discoveryProblems.join("; "), /Policy|token/);
  assert.equal(r2.discovered.token, null);
});

test("ttl discovery: present-but-unparseable instance unhealthy; absent instance no discovery problem", async () => {
  const rpc = mockRpc(undefined, { merchantDue: false, tokenDue: false });
  const orig = rpc.getLedgerEntries.bind(rpc);
  rpc.getLedgerEntries = async (...keys) => {
    const res = await orig(...keys);
    for (const e of res.entries)
      if (e.val?.contractData?.val?.instance !== undefined)
        e.val = { contractData: { val: {} } };
    return res;
  };
  const r = await checkVaultTtl({ contractId: VAULT, rpcImpl: rpc });
  assert.equal(r.summary.healthy, false);
  assert.match(r.discoveryProblems.join("; "), /instance/);
  const absent = await checkVaultTtl({ contractId: VAULT,
    rpcImpl: mockRpc(null, { instancePresent: false }) });
  assert.deepEqual(absent.discoveryProblems, []);
  assert.equal(absent.summary.healthy, false); // archived-or-absent
});

test("ttl discovery: maintain sends nothing and reports unhealthy on incomplete discovery", async () => {
  const rpc = mockRpc({ executable: W, storage: [] });
  const r = await maintainVaultTtl({ contractId: VAULT,
    signerKeypair: StellarSdk.Keypair.random(), rpcImpl: rpc,
    sleepImpl: async () => {} });
  assert.equal(r.healthy, false);
  assert.equal(rpc.sent, 0);
  assert.ok(r.after.discoveryProblems.length >= 1);
});
