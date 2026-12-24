import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeEvent, decodeFailedSpend, summarizeFleet, extractContractErrorCode, fetchDenials, indexFleet, buildEventFilters, segmentRanges, cursorLedger } from "../src/indexer.js";

const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";

function spendEvent() {
  const topic = [
    StellarSdk.nativeToScVal("spend", { type: "symbol" }),
    StellarSdk.Address.fromString(MERCHANT).toScVal(),
  ].map((v) => v.toXDR("base64"));
  const value = StellarSdk.nativeToScVal(
    [15000000n, 15000000n, 6224345], { type: ["i128", "i128", "u32"] },
  ).toXDR("base64");
  return { contractId: VAULT, topic, value, ledger: 6224345, txHash: "ab".repeat(32), ledgerClosedAt: "2026-12-13T00:00:00Z" };
}

test("decodeEvent parses a spend event", () => {
  const e = decodeEvent(spendEvent());
  assert.equal(e.kind, "spend");
  assert.equal(e.to, MERCHANT);
  assert.equal(e.amount, 15000000n);
  assert.equal(e.windowSpent, 15000000n);
  assert.equal(e.ledger, 6224345);
});

test("decodeEvent parses a SEP-41 transfer as a native x402 spend", () => {
  const topic = [
    StellarSdk.nativeToScVal("transfer", { type: "symbol" }),
    StellarSdk.Address.fromString(VAULT).toScVal(),
    StellarSdk.Address.fromString(MERCHANT).toScVal(),
  ].map((v) => v.toXDR("base64"));
  const value = StellarSdk.nativeToScVal(5000000n, { type: "i128" }).toXDR("base64");
  const e = decodeEvent({ contractId: VAULT, topic, value, ledger: 6224400, txHash: "cd".repeat(32), ledgerClosedAt: "2026-12-18T00:00:00Z" });
  assert.equal(e.kind, "spend");
  assert.equal(e.via, "transfer");
  assert.equal(e.contractId, VAULT);
  assert.equal(e.to, MERCHANT);
  assert.equal(e.amount, 5000000n);
  assert.equal(e.windowSpent, null);
});

test("decodeEvent ignores foreign events", () => {
  const ev = spendEvent();
  ev.topic[0] = StellarSdk.nativeToScVal("transfer", { type: "symbol" }).toXDR("base64");
  assert.equal(decodeEvent(ev), null);
});

test("decodeFailedSpend extracts to/amount from a spend envelope", () => {
  const agent = StellarSdk.Keypair.random();
  const account = new StellarSdk.Account(agent.publicKey(), "1");
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(VAULT).call(
    "spend",
    StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(30000000n, { type: "i128" }),
  )).setTimeout(60).build();
  const d = decodeFailedSpend({ envelopeXdr: tx.toXDR(), resultXdr: null }, VAULT);
  assert.equal(d.kind, "denied");
  assert.equal(d.to, MERCHANT);
  assert.equal(d.amount, 30000000n);
  assert.equal(decodeFailedSpend({ envelopeXdr: tx.toXDR() }, "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"), null);
});

test("summarizeFleet aggregates spends, denials, budget left", () => {
  const vaults = [{
    name: "a", asset: "XLM",
    events: [
      { kind: "spend", amount: 15000000n },
      { kind: "spend", amount: 5000000n },
      { kind: "revoked" },
    ],
    denials: [{}, {}],
    state: {
      policy: { window_limit: 50000000n, revoked: false },
      window: { spent: 20000000n },
    },
  }];
  const totals = summarizeFleet(vaults);
  assert.equal(totals.agents, 1);
  assert.equal(totals.spends, 2);
  assert.deepEqual(totals.spentByAsset, { XLM: 20000000n });
  assert.equal(totals.denials, 2);
  assert.equal(vaults[0].budgetRemaining, 30000000n);
});

test("decodeEvent parses owner audit events, foreign events stay null", () => {
  const mk = (action, topics2, value, types) => ({
    contractId: VAULT,
    topic: [StellarSdk.nativeToScVal(action, { type: "symbol" }), ...topics2]
      .map((v) => v.toXDR("base64")),
    value: StellarSdk.nativeToScVal(value, { type: types }).toXDR("base64"),
    ledger: 6224400, txHash: "cd".repeat(32), ledgerClosedAt: "2026-12-13T00:00:00Z",
  });
  const paused = decodeEvent(mk("paused", [], 6224400, "u32"));
  assert.equal(paused.kind, "owner");
  assert.equal(paused.action, "paused");
  assert.equal(paused.ledger, 6224400);
  const added = decodeEvent(mk("m_added",
    [StellarSdk.Address.fromString(MERCHANT).toScVal()], [3, 6224401], ["u32", "u32"]));
  assert.equal(added.kind, "owner");
  assert.equal(added.merchant, MERCHANT);
  assert.deepEqual(added.data, [3, 6224401]);
  const deposit = decodeEvent(mk("deposit", [], [200000000n, 6224402], ["i128", "u32"]));
  assert.equal(deposit.action, "deposit");
  assert.equal(deposit.data[0], 200000000n);
  assert.equal(decodeEvent(mk("transfer", [], 1n, "i128")), null);
});

test("decodeEvent parses agent_rot owner event (new agent topic, old agent data)", () => {
  const mk = (action, topics2, value, types) => ({
    contractId: VAULT,
    topic: [StellarSdk.nativeToScVal(action, { type: "symbol" }), ...topics2]
      .map((v) => v.toXDR("base64")),
    value: StellarSdk.nativeToScVal(value, { type: types }).toXDR("base64"),
    ledger: 6224500, txHash: "ef".repeat(32), ledgerClosedAt: "2026-12-13T00:00:00Z",
  });
  const NEW_AGENT = "GBWNYY5C6Y3ZD46TOOBLF7ZL2KUPGPTD63KRYIEH3YIHN3TEZHMDA4B6";
  const OLD_AGENT = "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW";
  const rot = decodeEvent(mk("agent_rot",
    [StellarSdk.Address.fromString(NEW_AGENT).toScVal()],
    [OLD_AGENT, 6224500], ["address", "u32"]));
  assert.equal(rot.kind, "owner");
  assert.equal(rot.action, "agent_rot");
  assert.equal(rot.newAgent, NEW_AGENT);
  assert.equal(rot.oldAgent, OLD_AGENT);
  assert.equal(rot.merchant, null);
  assert.deepEqual(rot.data, [OLD_AGENT, 6224500]);
  assert.equal(rot.ledger, 6224500);
});

test("decodeEvent parses m_cap owner event (merchant topic, cap data)", () => {
  const mk = (value) => ({
    contractId: VAULT,
    topic: [
      StellarSdk.nativeToScVal("m_cap", { type: "symbol" }),
      StellarSdk.Address.fromString(MERCHANT).toScVal(),
    ].map((v) => v.toXDR("base64")),
    value: StellarSdk.nativeToScVal(value, { type: ["i128", "u32"] }).toXDR("base64"),
    ledger: 6224600, txHash: "12".repeat(32), ledgerClosedAt: "2026-12-13T00:00:00Z",
  });
  const set = decodeEvent(mk([20000000n, 6224600]));
  assert.equal(set.kind, "owner");
  assert.equal(set.action, "m_cap");
  assert.equal(set.merchant, MERCHANT);
  assert.equal(set.cap, 20000000n);
  assert.equal(set.ledger, 6224600);
  const cleared = decodeEvent(mk([0n, 6224601]));
  assert.equal(cleared.cap, 0n);
});

test("decodeEvent parses approval queue events (requested/approved/rejected)", () => {
  const mk = (action, value, types) => ({
    contractId: VAULT,
    topic: [
      StellarSdk.nativeToScVal(action, { type: "symbol" }),
      StellarSdk.Address.fromString(MERCHANT).toScVal(),
    ].map((v) => v.toXDR("base64")),
    value: StellarSdk.nativeToScVal(value, { type: types }).toXDR("base64"),
    ledger: 6224700, txHash: "34".repeat(32), ledgerClosedAt: "2026-12-14T00:00:00Z",
  });
  const req = decodeEvent(mk("requested", [1n, 20000000n, 6241980, 6224700], ["u64", "i128", "u32", "u32"]));
  assert.equal(req.kind, "approval");
  assert.equal(req.action, "requested");
  assert.equal(req.id, 1);
  assert.equal(req.to, MERCHANT);
  assert.equal(req.amount, 20000000n);
  assert.equal(req.expiresLedger, 6241980);
  assert.equal(req.ledger, 6224700);
  const app = decodeEvent(mk("approved", [1n, 20000000n, 6224701], ["u64", "i128", "u32"]));
  assert.equal(app.action, "approved");
  assert.equal(app.expiresLedger, null);
  assert.equal(app.ledger, 6224701);
  const rej = decodeEvent(mk("rejected", [2n, 20000000n, 6224702], ["u64", "i128", "u32"]));
  assert.equal(rej.action, "rejected");
  assert.equal(rej.id, 2);
});

test("summarizeFleet counts approvals and pending queue", () => {
  const vaults = [{
    name: "a", asset: "XLM",
    events: [
      { kind: "approval", action: "requested", amount: 20000000n },
      { kind: "approval", action: "approved", amount: 20000000n },
      { kind: "approval", action: "requested", amount: 20000000n },
      { kind: "approval", action: "rejected", amount: 20000000n },
    ],
    denials: [],
    state: {
      policy: { window_limit: 50000000n, revoked: false },
      window: { spent: 20000000n },
      pending: [{ id: 3 }],
    },
  }];
  const totals = summarizeFleet(vaults);
  assert.equal(totals.approvalsRequested, 2);
  assert.equal(totals.approvalsApproved, 1);
  assert.equal(totals.approvalsRejected, 1);
  assert.equal(totals.pending, 1);
  assert.equal(vaults[0].pendingCount, 1);
});

// Real diagnostic event from testnet tx 852e7244…f976 (capped-agent
// vault CCQMGGGO… denied #14 MERCHANT_CAP_EXCEEDED on-chain).
const DIAG_ERROR_14 = "AAAAAAAAAAAAAAABoMMYzgB9/T58NvllQjcXV/e5NYj8xQnM0mqmHANN7g4AAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAAAAAAOAAAADgAAADZlc2NhbGF0aW5nIE9rKFNjRXJyb3JUeXBlOjpDb250cmFjdCkgZnJhbWUtZXhpdCB0byBFcnIAAA==";
const DIAG_HOST_14 = "AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAACAAAADwAAAA5ob3N0X2ZuX2ZhaWxlZAAAAAAAAgAAAAAAAAAOAAAAAQ==";
const CAPPED = "CCQMGGGOAB672PT4G34WKQRXC5L7POJVRD6MKCOM2JVKMHADJXXA5QVD";

test("extractContractErrorCode decodes the exact denial from diagnostics", () => {
  assert.equal(extractContractErrorCode([DIAG_ERROR_14, DIAG_HOST_14], CAPPED), 14);
  assert.equal(extractContractErrorCode([DIAG_HOST_14], CAPPED), 14); // host mirror
  assert.equal(extractContractErrorCode([DIAG_ERROR_14], VAULT), null); // other vault
  assert.equal(extractContractErrorCode([], CAPPED), null);
  assert.equal(extractContractErrorCode(["garbage"], CAPPED), null);
});

test("fetchDenials follows Horizon pagination and labels reason source", async () => {
  const agent = StellarSdk.Keypair.random();
  const mkTx = () => new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(agent.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(CAPPED).call(
    "spend", StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(10000000n, { type: "i128" }),
  )).setTimeout(60).build().toXDR();
  const rec = (hash, ledger) => ({ successful: false, hash, ledger,
    created_at: "2026-12-17T00:00:00Z", envelope_xdr: mkTx(), result_xdr: null });
  const pages = [
    { _embedded: { records: [rec("aa".repeat(32), 10)] },
      _links: { next: { href: "https://horizon.test/page2?cursor=42949672960" } } },
    { _embedded: { records: [rec("bb".repeat(32), 9)] }, _links: {} },
  ];
  let i = 0;
  const { denials, coverage } = await fetchDenials(
    { agent: agent.publicKey(), contractId: CAPPED }, null, {
      fetchImpl: async () => ({ ok: true, json: async () => pages[i++] }),
      getTransaction: async () => ({ diagnosticEventsXdr: [DIAG_ERROR_14] }),
    });
  assert.equal(denials.length, 2); // second page reached
  assert.deepEqual(denials.map((d) => d.ledger), [9, 10]);
  assert.ok(denials.every((d) => d.errorCode === 14
    && d.reason.code === "MERCHANT_CAP_EXCEEDED"
    && d.reasonSource === "diagnostic"));
  // No owner account passed: agent history ran to the end, but
  // refused approve_spend (owner history) was never scanned, so
  // coverage is honestly incomplete, not complete.
  assert.deepEqual(coverage,
    { complete: false, pagesFetched: 2, truncated: false, error: null,
      ownerScanned: false });
});

test("buildEventFilters keeps filters <=5 ids and narrows token transfers", () => {
  // 5 fleet vaults + 2 token contracts in one filter is rejected by
  // Soroban RPC ("maximum 5 contract IDs per filter"), and an
  // unfiltered native-SAC scan exceeds its processing limit.
  const vaults = [VAULT, CAPPED];
  const tokens = ["CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"];
  const filters = buildEventFilters([...vaults, VAULT], tokens);
  assert.ok(filters.every((f) => f.contractIds.length <= 5));
  assert.deepEqual(filters[0].contractIds, vaults); // deduped vault chunk
  const tokenFilters = filters.slice(1);
  assert.equal(tokenFilters.length, 1); // one per token, patterns per vault
  assert.deepEqual(tokenFilters[0].contractIds, tokens);
  assert.equal(tokenFilters[0].topics.length, 2);
  for (const [i, [sym, from, to]] of tokenFilters[0].topics.entries()) {
    assert.equal(StellarSdk.scValToNative(
      StellarSdk.xdr.ScVal.fromXDR(sym, "base64")), "transfer");
    assert.equal(StellarSdk.scValToNative(
      StellarSdk.xdr.ScVal.fromXDR(from, "base64")), vaults[i]);
    assert.equal(to, "*");
  }
  assert.deepEqual(buildEventFilters([]), []);
  assert.deepEqual(segmentRanges(1, 12_000),
    [[1, 5_000], [5_001, 10_000], [10_001, 12_000]]);
  assert.deepEqual(segmentRanges(7, 7), [[7, 7]]);
  // Exact TOID>>32: float division rounded this end-of-ledger cursor
  // (low bits all set) up to the next ledger, which could stop a
  // segment scan one ledger early.
  assert.equal(cursorLedger("0027092408890032127-4294967295"), 6307942);
  assert.equal(cursorLedger(null), null);
});

test("decodeEvent surfaces owner money/policy values as structured fields", () => {
  const mk = (action, value, types) => ({
    contractId: VAULT,
    topic: [StellarSdk.nativeToScVal(action, { type: "symbol" })]
      .map((v) => v.toXDR("base64")),
    value: StellarSdk.nativeToScVal(value, { type: types }).toXDR("base64"),
    ledger: 6224800, txHash: "56".repeat(32), ledgerClosedAt: "2026-12-19T00:00:00Z",
  });
  assert.equal(decodeEvent(mk("deposit", [200000000n, 6224800], ["i128", "u32"])).amount, 200000000n);
  assert.equal(decodeEvent(mk("withdraw", [50000000n, 6224800], ["i128", "u32"])).amount, 50000000n);
  assert.equal(decodeEvent(mk("allowlist", [3, 6224800], ["u32", "u32"])).count, 3);
  const limits = decodeEvent(mk("limits",
    [20000000n, 100000000n, 5, 9999, 10000000n, 6224800],
    ["i128", "i128", "u32", "u32", "i128", "u32"]));
  assert.deepEqual(limits.limits, {
    perTxCap: 20000000n, windowLimit: 100000000n, maxTxsPerWindow: 5,
    expiresLedger: 9999, approvalThreshold: 10000000n,
  });
});

test("fetchDenials labels Horizon failure and page-cap truncation as incomplete coverage", async () => {
  const agent = StellarSdk.Keypair.random().publicKey();
  // Horizon 503 on the first page: zero denials found must not read
  // as "this agent was never denied".
  const down = await fetchDenials({ agent, contractId: CAPPED }, null, {
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.deepEqual(down.denials, []);
  assert.equal(down.coverage.complete, false);
  assert.match(down.coverage.error, /503/);
  // Network throw mid-pagination keeps the pages already fetched and
  // still labels the result incomplete.
  let calls = 0;
  const flaky = await fetchDenials({ agent, contractId: CAPPED }, null, {
    fetchImpl: async () => {
      if (++calls === 1) return { ok: true, json: async () => ({
        _embedded: { records: [{ successful: true }] },
        _links: { next: { href: "https://horizon.test/p2?cursor=42949672960" } } }) };
      throw new Error("socket hang up");
    },
  });
  assert.equal(flaky.coverage.complete, false);
  assert.equal(flaky.coverage.pagesFetched, 1);
  assert.match(flaky.coverage.error, /socket hang up/);
  // Page cap reached with a next link outstanding: older denials may
  // exist beyond the cap — truncated, not complete.
  let cappedCalls = 0;
  const capped = await fetchDenials({ agent, contractId: CAPPED }, null, {
    maxPages: 2,
    fetchImpl: async () => ({ ok: true, json: async () => ({
      _embedded: { records: [{ successful: true }] },
      _links: { next: { href:
        `https://horizon.test/next?cursor=${42949672960 - cappedCalls++ * 4294967296}` } } }) }),
  });
  assert.equal(capped.coverage.complete, false);
  assert.equal(capped.coverage.truncated, true);
  assert.equal(capped.coverage.pagesFetched, 2);
  assert.equal(capped.coverage.error, null);
});

test("indexFleet keeps partial-failure evidence instead of silent null/empty", async () => {
  const registry = [
    { name: "ok", contractId: VAULT, agent: MERCHANT, asset: "XLM" },
    { name: "dark", contractId: CAPPED, agent: "GAAGIY7J4VZM2LG63TJ43OGR2ZNNGKFFSEXLQW7HW2VILUXMXWHZXHKW", asset: "XLM" },
  ];
  const state = {
    policy: { window_limit: 100n, revoked: false, token: null },
    window: { spent: 0n, effective_spent: 0n }, balance: 0n,
    allowlist: [], merchantCaps: {}, merchantWindows: {}, pending: [],
  };
  const fleet = await indexFleet(registry, {
    fetchState: async (e) => {
      if (e.name === "dark") throw new Error("RPC timeout");
      return state;
    },
    fetchEvents: async () => [],
    fetchDenialsImpl: async (e) => e.name === "dark"
      ? { denials: [], coverage: { complete: false, pagesFetched: 0,
          truncated: false, error: "Horizon HTTP 503" } }
      : { denials: [], coverage: { complete: true, pagesFetched: 1,
          truncated: false, error: null } },
  });
  const dark = fleet.vaults.find((v) => v.name === "dark");
  assert.equal(dark.state, null);
  assert.match(dark.stateError, /RPC timeout/);
  assert.equal(dark.denialsCoverage.complete, false);
  assert.deepEqual(fleet.coverage,
    { complete: false, stateUnavailable: 1, denialsIncomplete: 1,
      pendingUnavailable: 0, merchantCapsUnavailable: 0,
      eventsError: null });
  assert.equal(fleet.totals.stateUnavailable, 1);
  assert.equal(fleet.totals.denialsIncomplete, 1);
  const okFleet = await indexFleet([registry[0]], {
    fetchState: async () => state,
    fetchEvents: async () => [],
    fetchDenialsImpl: async () => ({ denials: [], coverage: {
      complete: true, pagesFetched: 1, truncated: false, error: null } }),
  });
  assert.deepEqual(okFleet.coverage,
    { complete: true, stateUnavailable: 0, denialsIncomplete: 0,
      pendingUnavailable: 0, merchantCapsUnavailable: 0,
      eventsError: null });
});

test("indexFleet salvages partial events instead of rejecting the whole fleet", async () => {
  const registry = [{ name: "ok", contractId: VAULT, agent: MERCHANT, asset: "XLM" }];
  const state = {
    policy: { window_limit: 100n, revoked: false, token: null },
    window: { spent: 0n, effective_spent: 0n }, balance: 0n,
    allowlist: [], merchantCaps: {}, merchantWindows: {}, pending: [],
  };
  const salvaged = [{ kind: "spend", contractId: VAULT, to: MERCHANT,
    amount: 5000000n, ledger: 10, txHash: "aa", at: null }];
  // One getEvents segment died after others succeeded: the scan
  // throws, but the events already fetched ride along as
  // partialEvents. State and denials read fine, so the fleet must
  // resolve with the salvaged spend labelled incomplete — never
  // reject everything (dashboard boot / report CLI) over one
  // segment, and never present the partial spend total as complete.
  const fleet = await indexFleet(registry, {
    fetchState: async () => state,
    fetchEvents: async () => {
      const e = new Error("getEvents failed for 1 of 24 segments: RPC 503");
      e.partialEvents = salvaged;
      throw e;
    },
    fetchDenialsImpl: async () => ({ denials: [], coverage: {
      complete: true, pagesFetched: 1, truncated: false, error: null } }),
  });
  assert.equal(fleet.vaults[0].events.length, 1);
  assert.equal(fleet.totals.spends, 1);
  assert.deepEqual(fleet.totals.spentByAsset, { XLM: 5000000n });
  assert.match(fleet.coverage.eventsError, /RPC 503/);
  assert.equal(fleet.coverage.complete, false);
  assert.match(fleet.vaults[0].eventsError, /RPC 503/);
  // A scan that fails before fetching anything (RPC down at
  // getLatestLedger) has no partialEvents: still resolves, with
  // zero events labelled unknown-incomplete, not "never spent".
  const dark = await indexFleet(registry, {
    fetchState: async () => state,
    fetchEvents: async () => { throw new Error("RPC unreachable"); },
    fetchDenialsImpl: async () => ({ denials: [], coverage: {
      complete: true, pagesFetched: 1, truncated: false, error: null } }),
  });
  assert.equal(dark.vaults[0].events.length, 0);
  assert.match(dark.coverage.eventsError, /RPC unreachable/);
  assert.equal(dark.coverage.complete, false);
});

test("denial history covers request_spend: a refused approval request is not invisible", async () => {
  // request_spend runs the same validate() as spend (minus the
  // approval threshold) and denies on the spot — per-tx cap, queue
  // full (#18), self-dealing. Decoding only "spend" dropped every
  // such refusal from the owner's denial history.
  const agent = StellarSdk.Keypair.random();
  const mkTx = (fn) => new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(agent.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(VAULT).call(
    fn, StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(900000000n, { type: "i128" }),
  )).setTimeout(60).build().toXDR();
  const d = decodeFailedSpend({ envelopeXdr: mkTx("request_spend"), resultXdr: null }, VAULT);
  assert.equal(d.kind, "denied");
  assert.equal(d.via, "request_spend");
  assert.equal(d.to, MERCHANT);
  assert.equal(d.amount, 900000000n);
  assert.equal(decodeFailedSpend({ envelopeXdr: mkTx("spend") }, VAULT).via, "spend");

  // fetchDenials surfaces it, and the replay fallback must replay
  // request_spend semantics — check_spend would mislabel any
  // above-threshold request APPROVAL_REQUIRED (#15), a code
  // request_spend itself never returns.
  const rec = { successful: false, hash: "a1".repeat(32), ledger: 42,
    created_at: "2026-12-20T00:00:00Z", envelope_xdr: mkTx("request_spend"), result_xdr: null };
  let replayVia = null;
  const { denials } = await fetchDenials(
    { agent: agent.publicKey(), contractId: VAULT },
    async (to, amount, via) => {
      replayVia = via;
      return { denied: { errorCode: 18, code: "APPROVAL_QUEUE_FULL" } };
    },
    { fetchImpl: async () => ({ ok: true, json: async () => (
        { _embedded: { records: [rec] }, _links: {} }) }),
      getTransaction: async () => { throw new Error("retention dropped"); } });
  assert.equal(denials.length, 1);
  assert.equal(denials[0].via, "request_spend");
  assert.equal(replayVia, "request_spend");
  assert.equal(denials[0].errorCode, 18);
  assert.equal(denials[0].reason.code, "APPROVAL_QUEUE_FULL");
  assert.equal(denials[0].reasonSource, "replay");
});

test("denial history covers refused approve_spend: owner's failed approval is not invisible", async () => {
  // approve_spend re-runs validate() at approval time: window full,
  // balance drained, request expired (#17), revoked — the contract
  // refuses the owner's own approval and the pending request just
  // sits there. The tx source is the owner, not the agent, and
  // decodeFailedSpend only knew spend/request_spend, so the refusal
  // left no trace in denial history, dashboard or audit export.
  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const approveTx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(owner.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(VAULT).call(
    "approve_spend", StellarSdk.nativeToScVal(7n, { type: "u64" }),
  )).setTimeout(60).build().toXDR();
  const d = decodeFailedSpend({ envelopeXdr: approveTx, resultXdr: null }, VAULT);
  assert.equal(d.kind, "denied");
  assert.equal(d.via, "approve_spend");
  assert.equal(d.requestId, 7);
  assert.equal(d.to, null);
  assert.equal(d.amount, null);

  const rec = { successful: false, hash: "a2".repeat(32), ledger: 50,
    created_at: "2026-12-20T00:00:00Z", envelope_xdr: approveTx, result_xdr: null };
  let replayCalls = 0;
  const fetchImpl = async (u) => ({ ok: true, json: async () => (
    { _embedded: { records: u.includes(owner.publicKey()) ? [rec] : [] },
      _links: {} }) });
  const { denials, coverage } = await fetchDenials(
    { agent: agent.publicKey(), owner: owner.publicKey(), contractId: VAULT },
    async () => { replayCalls += 1; return null; },
    { fetchImpl, getTransaction: async () => { throw new Error("retention dropped"); } });
  assert.equal(denials.length, 1);
  assert.equal(denials[0].via, "approve_spend");
  assert.equal(denials[0].requestId, 7);
  // No replay: approve needs owner auth and its validate() inputs
  // (the queued to/amount) are not in the envelope — a check_spend
  // replay would invent a code. Diagnostic-or-unknown only.
  assert.equal(replayCalls, 0);
  assert.equal(denials[0].reason, null);
  assert.equal(coverage.ownerScanned, true);
  assert.equal(coverage.complete, true);

  // Without the owner account the approval refusals were never
  // scanned: coverage must say so, not read complete.
  const unscanned = await fetchDenials(
    { agent: agent.publicKey(), contractId: VAULT }, null,
    { fetchImpl, getTransaction: async () => { throw new Error("retention"); } });
  assert.equal(unscanned.coverage.ownerScanned, false);
  assert.equal(unscanned.coverage.complete, false);
});

test("denial history covers refused reject_spend: owner's failed rejection is not invisible", async () => {
  // reject_spend's only typed refusal is PENDING_NOT_FOUND (#16):
  // the owner rejects an id already approved/rejected/expired out
  // of the queue and nothing happens — but decodeFailedSpend only
  // knew spend/request_spend/approve_spend, so the failed cleanup
  // left no trace and the owner could not tell whether the queue
  // was actually cleared. Fourth and last spend entry point.
  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const rejectTx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(owner.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(VAULT).call(
    "reject_spend", StellarSdk.nativeToScVal(9n, { type: "u64" }),
  )).setTimeout(60).build().toXDR();
  const d = decodeFailedSpend({ envelopeXdr: rejectTx, resultXdr: null }, VAULT);
  assert.equal(d.kind, "denied");
  assert.equal(d.via, "reject_spend");
  assert.equal(d.requestId, 9);
  assert.equal(d.to, null);
  assert.equal(d.amount, null);

  const rec = { successful: false, hash: "a3".repeat(32), ledger: 51,
    created_at: "2026-12-20T00:00:00Z", envelope_xdr: rejectTx,
    result_xdr: "Error(Contract, #16)" };
  let replayCalls = 0;
  const fetchImpl = async (u) => ({ ok: true, json: async () => (
    { _embedded: { records: u.includes(owner.publicKey()) ? [rec] : [] },
      _links: {} }) });
  const { denials, coverage } = await fetchDenials(
    { agent: agent.publicKey(), owner: owner.publicKey(), contractId: VAULT },
    async () => { replayCalls += 1; return null; },
    { fetchImpl, getTransaction: async () => { throw new Error("retention dropped"); } });
  assert.equal(denials.length, 1);
  assert.equal(denials[0].via, "reject_spend");
  assert.equal(denials[0].requestId, 9);
  assert.equal(denials[0].errorCode, 16);
  assert.equal(denials[0].reason.code, "PENDING_NOT_FOUND");
  assert.equal(denials[0].reasonSource, "diagnostic");
  // No replay, ever: reject needs owner auth and the envelope holds
  // only the id — a check_spend replay on null to/amount would
  // invent a code. Diagnostic-or-unknown, like approve_spend.
  assert.equal(replayCalls, 0);
  assert.equal(coverage.ownerScanned, true);
  assert.equal(coverage.complete, true);

});

test("default replay path replays the same entry point, not always check_spend", async () => {
  // The checkSpend-callback path already received via, but the
  // default RPC replay hardcoded check_spend: a refused
  // request_spend above the approval threshold would be mislabelled
  // APPROVAL_REQUIRED (#15), a code request_spend never returns
  // (its validate() skips the threshold; queue-full is #18).
  // There is no check_request_spend on the contract — simulating
  // request_spend itself is the read-only replay (no signing, the
  // simulation never queues). approve_spend stays unreplayed.
  const agent = StellarSdk.Keypair.random();
  const owner = StellarSdk.Keypair.random();
  const mkTx = (fn, args, src = agent) => new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(src.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(VAULT).call(fn, ...args))
    .setTimeout(60).build().toXDR();
  const spendArgs = [StellarSdk.Address.fromString(MERCHANT).toScVal(),
    StellarSdk.nativeToScVal(900000000n, { type: "i128" })];
  const recs = {
    [agent.publicKey()]: [
      { successful: false, hash: "a4".repeat(32), ledger: 60,
        created_at: "2026-12-20T00:00:00Z",
        envelope_xdr: mkTx("request_spend", spendArgs), result_xdr: null },
      { successful: false, hash: "a5".repeat(32), ledger: 61,
        created_at: "2026-12-20T00:01:00Z",
        envelope_xdr: mkTx("spend", spendArgs), result_xdr: null },
    ],
    [owner.publicKey()]: [
      { successful: false, hash: "a6".repeat(32), ledger: 62,
        created_at: "2026-12-20T00:02:00Z",
        envelope_xdr: mkTx("approve_spend",
          [StellarSdk.nativeToScVal(3n, { type: "u64" })], owner),
        result_xdr: null },
    ],
  };
  const simulated = [];
  const replayRpc = {
    getAccount: async (a) => new StellarSdk.Account(a, "1"),
    simulateTransaction: async (tx) => {
      const fn = Buffer.from(
        tx.operations[0].func.invokeContract.functionName.bytes).toString();
      simulated.push(fn);
      return { error: fn === "request_spend"
        ? "Error(Contract, #18)" : "Error(Contract, #15)" };
    },
  };
  const { denials } = await fetchDenials(
    { agent: agent.publicKey(), owner: owner.publicKey(), contractId: VAULT },
    null, // no callback: the default RPC replay path under test
    { fetchImpl: async (u) => ({ ok: true, json: async () => ({
        _embedded: { records: Object.entries(recs)
          .find(([k]) => u.includes(k))?.[1] ?? [] }, _links: {} }) }),
      getTransaction: async () => { throw new Error("retention dropped"); },
      replayRpc });
  assert.deepEqual(simulated, ["request_spend", "check_spend"]);
  const byVia = Object.fromEntries(denials.map((d) => [d.via, d]));
  assert.equal(byVia.request_spend.errorCode, 18);
  assert.equal(byVia.request_spend.reason.code, "APPROVAL_QUEUE_FULL");
  assert.equal(byVia.request_spend.reasonSource, "replay");
  assert.equal(byVia.spend.errorCode, 15);
  assert.equal(byVia.spend.reason.code, "APPROVAL_REQUIRED");
  assert.equal(byVia.approve_spend.reason, null);
  assert.equal(byVia.approve_spend.reasonSource, null);
});

test("summarizeFleet never sums spent across assets", () => {
  // report.js states the principle ("XLM and USDC are never summed
  // into one number"); the indexer totals violated it: a mixed
  // fleet's totals.spent added XLM stroops to USDC stroops, a
  // number in no currency, exported via indexFleet and /api/fleet.
  // Unique vault names (duplicate identity refuses at the
  // summarizeFleet boundary); the asset label is the subject.
  const mk = (asset, amounts) => ({
    name: `${asset ?? "unlabeled"}-${amounts[0]}`, asset,
    events: amounts.map((amount) => ({ kind: "spend", amount })),
    denials: [], state: null,
  });
  const totals = summarizeFleet([
    mk("XLM", [15000000n, 5000000n]),
    mk("USDC", [5000000n]),
    mk("XLM", [10000000n]),
    mk(undefined, [1000000n]),
  ]);
  assert.deepEqual(totals.spentByAsset,
    { XLM: 30000000n, USDC: 5000000n, unknown: 1000000n });
  assert.equal("spent" in totals, false,
    "no cross-asset spent total may exist to be misread");
  assert.equal(totals.spends, 5); // counts are unitless, still summed
});

test("denial history covers refused owner admin txs: failed pause/cap/limits are not invisible", async () => {
  // Denial history covered the four spend entry points only. The
  // owner admin surface also refuses with typed codes — deposit/
  // withdraw NON_POSITIVE_AMOUNT #4 (+ withdraw
  // INSUFFICIENT_VAULT_BALANCE #9), set_allowlist/add_merchant
  // SELF_DEALING #13 / ALLOWLIST_TOO_LARGE #12, update_limits
  // INVALID_POLICY #10, rotate_agent REVOKED #1 / #10,
  // set_merchant_cap #13 / #10 — and pause/unpause/revoke/
  // remove_merchant have no typed error at all, so their failure
  // (auth/resource) is exactly the kill-switch-did-not-take case.
  // All of it left no trace: the owner could not tell from the
  // dashboard or audit export whether a cap, limit change or
  // pause actually landed. Fields come from the envelope only.
  const owner = StellarSdk.Keypair.random();
  const agent = StellarSdk.Keypair.random();
  const merchant = StellarSdk.Keypair.random().publicKey();
  const adminTx = (method, ...args) => new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(owner.publicKey(), "1"),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  ).addOperation(new StellarSdk.Contract(VAULT).call(method, ...args))
    .setTimeout(60).build().toXDR();
  const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
  const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });

  const cap = decodeFailedSpend({ envelopeXdr: adminTx(
    "set_merchant_cap", addr(merchant), i128(15_000_000n)),
    resultXdr: "Error(Contract, #13)" }, VAULT);
  assert.equal(cap.kind, "denied");
  assert.equal(cap.via, "set_merchant_cap");
  assert.equal(cap.merchant, merchant);
  assert.equal(cap.cap, 15_000_000n);
  assert.equal(cap.to, null); // a cap is not a payment
  assert.equal(cap.amount, null);
  assert.equal(cap.errorCode, 13);

  const pause = decodeFailedSpend(
    { envelopeXdr: adminTx("pause"), resultXdr: null }, VAULT);
  assert.equal(pause.via, "pause");
  assert.equal(pause.to, null);
  assert.equal(pause.amount, null);
  assert.equal(pause.errorCode, null); // no typed error exists

  const limits = decodeFailedSpend({ envelopeXdr: adminTx(
    "update_limits", i128(0n), i128(50_000_000n),
    StellarSdk.nativeToScVal(20, { type: "u32" }),
    StellarSdk.nativeToScVal(0, { type: "u32" }), i128(0n)),
    resultXdr: "Error(Contract, #10)" }, VAULT);
  assert.equal(limits.via, "update_limits");
  assert.equal(limits.limits.perTxCap, 0n);
  assert.equal(limits.limits.windowLimit, 50_000_000n);
  assert.equal(limits.limits.maxTxsPerWindow, 20);
  assert.equal(limits.errorCode, 10);

  const withdraw = decodeFailedSpend({ envelopeXdr: adminTx(
    "withdraw", i128(999_000_000n)),
    resultXdr: "Error(Contract, #9)" }, VAULT);
  assert.equal(withdraw.via, "withdraw");
  assert.equal(withdraw.amount, 999_000_000n); // attempted, from envelope
  assert.equal(withdraw.to, null);
  assert.equal(withdraw.errorCode, 9);

  const rotate = decodeFailedSpend({ envelopeXdr: adminTx(
    "rotate_agent", addr(agent.publicKey())),
    resultXdr: "Error(Contract, #1)" }, VAULT);
  assert.equal(rotate.via, "rotate_agent");
  assert.equal(rotate.newAgent, agent.publicKey());
  assert.equal(rotate.errorCode, 1);

  const allowlist = decodeFailedSpend({ envelopeXdr: adminTx(
    "set_allowlist", StellarSdk.nativeToScVal([merchant],
      { type: ["address"] })),
    resultXdr: "Error(Contract, #13)" }, VAULT);
  assert.equal(allowlist.via, "set_allowlist");
  assert.equal(allowlist.merchantCount, 1);
  assert.equal(allowlist.errorCode, 13);

  // Through fetchDenials: diagnostic code labelled, never replayed
  // (owner auth; check_spend on null to/amount would invent a
  // code), and a codeless pause stays reason-null, not invented.
  const recs = [
    { successful: false, hash: "a7".repeat(32), ledger: 60,
      created_at: "2026-12-20T00:00:00Z",
      envelope_xdr: adminTx("set_merchant_cap", addr(merchant), i128(1n)),
      result_xdr: "Error(Contract, #13)" },
    { successful: false, hash: "a8".repeat(32), ledger: 61,
      created_at: "2026-12-20T00:01:00Z",
      envelope_xdr: adminTx("pause"), result_xdr: null },
  ];
  let replayCalls = 0;
  const fetchImpl = async (u) => ({ ok: true, json: async () => (
    { _embedded: { records: u.includes(owner.publicKey()) ? recs : [] },
      _links: {} }) });
  const { denials, coverage } = await fetchDenials(
    { agent: agent.publicKey(), owner: owner.publicKey(), contractId: VAULT },
    async () => { replayCalls += 1; return null; },
    { fetchImpl, getTransaction: async () => { throw new Error("retention dropped"); } });
  assert.equal(denials.length, 2);
  assert.equal(denials[0].via, "set_merchant_cap");
  assert.equal(denials[0].reason.code, "SELF_DEALING");
  assert.equal(denials[0].reasonSource, "diagnostic");
  assert.equal(denials[1].via, "pause");
  assert.equal(denials[1].errorCode, null);
  assert.equal(denials[1].reason, null);
  assert.equal(denials[1].reasonSource, null);
  assert.equal(replayCalls, 0);
  assert.equal(coverage.ownerScanned, true);
  assert.equal(coverage.complete, true);

  // Fleet totals count admin refusals apart: they ride in
  // denials but must not inflate the brake metric.
  const totals = summarizeFleet([{ asset: "XLM", events: [],
    denials, state: null }]);
  assert.equal(totals.denials, 2);
  assert.equal(totals.adminDenials, 2);
});
