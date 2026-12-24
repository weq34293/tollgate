// indexFleet registry entry direct-feed trust: dashboard/report
// load through loadRegistry (validated), but indexFleet itself took
// the registry array on faith and spread each entry verbatim into
// the fleet result (2026-12-25 probe). A seed pasted as name/asset/
// contractId/agent/owner/merchant or any unknown extra field rode
// the result whole (asset also minted a seed-named spentByAsset
// bucket), a credentialed-URL/ANSI/bidi name rode raw, a duplicate
// contractId double-counted every spend in the totals, null/string/
// array entries silently became nameless vaults (or crashed unnamed
// on a hole), a throwing entry getter rejected with the seed
// itself, and sync-throwing injected fetchers/checkSpendFor
// rejected raw instead of landing in stateError/coverage like
// their async twins. indexFleet now snapshots + validates entries
// at its own boundary (same shapes loadRegistry enforces, labels
// through echoArg, unknown fields dropped, values never echoed in
// refusals); honest entries pass byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { indexFleet } from "../src/indexer.js";

const SEED = "S" + "A".repeat(55); // seed-shaped, not a real key
const CRED = "https://user:hunter2pass@evil.test/hook";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const VAULT2 = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const state = {
  policy: { window_limit: 100n, revoked: false, token: null, owner: AGENT },
  window: { spent: 0n, effective_spent: 0n }, balance: 0n,
  allowlist: [], merchantCaps: {}, merchantWindows: {}, pending: [],
};
const opts = (over = {}) => ({
  fetchState: async () => state,
  fetchEvents: async () => [],
  fetchDenialsImpl: async () => ({ denials: [], coverage: {
    complete: true, pagesFetched: 1, truncated: false, error: null } }),
  ...over,
});
const good = { name: "v", contractId: VAULT, agent: AGENT, asset: "XLM" };
const json = (o) => JSON.stringify(o,
  (k, v) => (typeof v === "bigint" ? String(v) : v));
async function refusal(promise, label) {
  try { await promise; } catch (e) {
    assert.ok(!String(e.message).includes(SEED),
      `${label}: seed echoed in ${e.message}`);
    assert.ok(!String(e.message).includes("hunter2pass"),
      `${label}: password echoed in ${e.message}`);
    return e.message;
  }
  assert.fail(`${label}: expected a refusal`);
}

test("indexFleet: registry/entry shape refusals are named, never echo", async () => {
  assert.match(await refusal(indexFleet(null, opts()), "null registry"),
    /registry must be an array/);
  assert.match(await refusal(indexFleet(SEED, opts()), "string registry"),
    /registry must be an array/);
  assert.match(await refusal(indexFleet([], opts()), "empty registry"),
    /names no vaults/);
  for (const [label, entry] of [["null", null], ["string", SEED],
      ["array", [VAULT]], ["number", 42], ["missing fields", {}],
      ["seed contractId", { ...good, contractId: SEED }],
      ["seed agent", { ...good, agent: SEED }],
      ["missing agent", { contractId: VAULT, name: "x" }],
      ["seed owner", { ...good, owner: SEED }],
      ["seed merchant", { ...good, merchant: SEED }],
      ["cred network", { ...good, network: CRED }],
      ["object name", { ...good, name: { toString: () => SEED } }],
      ["blank asset", { ...good, asset: "  " }]]) {
    assert.match(await refusal(indexFleet([entry], opts()), label),
      /registry entry 1/, label);
  }
  assert.match(await refusal(indexFleet([,], opts()), "hole"),
    /registry entry 1/);
  const getter = { ...good };
  Object.defineProperty(getter, "name", { enumerable: true,
    get() { throw new Error("boom " + SEED); } });
  assert.match(await refusal(indexFleet([getter], opts()), "getter"),
    /registry entry 1/);
});

test("indexFleet: labels redacted/escaped/capped, extras dropped", async () => {
  const circ = { ...good, name: SEED, asset: SEED, note: SEED,
    big: 10n, url: CRED };
  circ.self = circ;
  const fleet = await indexFleet([circ], opts({
    fetchEvents: async () => [{ kind: "spend", contractId: VAULT,
      to: AGENT, amount: 7n, ledger: 1, txHash: "aa" }] }));
  assert.ok(!json(fleet).includes(SEED), "seed rode the result");
  assert.ok(!json(fleet).includes("hunter2pass"), "password rode");
  assert.equal(fleet.vaults[0].name, "[strkey]");
  assert.deepEqual(Object.keys(fleet.totals.spentByAsset), ["[strkey]"]);
  assert.equal(fleet.vaults[0].note, undefined);
  const ansi = await indexFleet(
    [{ ...good, name: "\x1b[31mred\u202eevil", asset: CRED }], opts());
  assert.ok(!json(ansi).includes("\\u001b"), "ANSI rode raw");
  assert.ok(!json(ansi).includes("\u202e"), "bidi rode raw");
  assert.ok(!json(ansi).includes("hunter2pass"), "password rode");
  const huge = await indexFleet(
    [{ ...good, name: "x".repeat(5000) }], opts());
  assert.match(huge.vaults[0].name, /\(5000 chars\)$/);
});

test("indexFleet: duplicate contractId/name refuse, no double count", async () => {
  assert.match(await refusal(
    indexFleet([good, { ...good, name: "v2" }], opts()), "dup id"),
    /duplicate contractId/);
  assert.match(await refusal(indexFleet(
    [good, { ...good, contractId: VAULT2 }], opts()), "dup name"),
    /duplicate entry name/);
});

test("indexFleet: sync-throwing fetchers land in coverage, sanitized", async () => {
  const boom = () => { throw new Error("sync " + SEED); };
  const a = await indexFleet([good], opts({ fetchState: boom }));
  assert.ok(!a.vaults[0].stateError.includes(SEED));
  assert.match(a.vaults[0].stateError, /sync \[strkey\]/);
  const b = await indexFleet([good], opts({ fetchDenialsImpl: boom }));
  assert.match(b.vaults[0].denialsCoverage.error, /sync \[strkey\]/);
  assert.equal(b.coverage.complete, false);
  const c = await indexFleet([good],
    { ...opts(), checkSpendFor: boom });
  assert.match(c.vaults[0].denialsCoverage.error, /sync \[strkey\]/);
});

test("indexFleet: honest entry byte-identical, defaults like registry", async () => {
  const fleet = await indexFleet(
    [{ ...good, merchant: AGENT, owner: AGENT, network: "testnet" }],
    opts({ fetchEvents: async () => [{ kind: "spend",
      contractId: VAULT, to: AGENT, amount: 5000000n, ledger: 1,
      txHash: "aa" }] }));
  const v = fleet.vaults[0];
  assert.equal(v.name, "v");
  assert.equal(v.contractId, VAULT);
  assert.equal(v.agent, AGENT);
  assert.equal(v.asset, "XLM");
  assert.equal(v.merchant, AGENT);
  assert.equal(v.network, "testnet");
  assert.equal(fleet.totals.spends, 1);
  assert.deepEqual(fleet.totals.spentByAsset, { XLM: 5000000n });
  assert.equal(fleet.coverage.complete, true);
  const bare = await indexFleet(
    [{ contractId: VAULT, agent: AGENT }], opts());
  assert.equal(bare.vaults[0].name, `vault-${VAULT.slice(1, 7)}`);
  assert.equal(bare.vaults[0].asset, "unknown");
  const np = await indexFleet(
    [Object.assign(Object.create(null), good)], opts());
  assert.equal(np.vaults[0].name, "v");
});
