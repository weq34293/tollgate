// summarizeFleet direct-feed trust: indexFleet now validates its
// registry, but summarizeFleet itself took hand-built vaults on
// faith (2026-12-25 probe). A seed/credentialed-URL/ANSI/bidi/huge
// asset minted that exact spentByAsset bucket, a string spend
// amount concatenated into the totals (a seed amount rode whole),
// negative/past-i128 amounts summed, unknown event kinds and
// string denials silently counted or vanished, a string pending
// queue counted its characters, revoked:"false" counted revoked,
// coverage complete:"yes" (or missing coverage) read complete,
// duplicate contractId/name/same-object double-counted, malformed
// containers crashed unnamed, and throwing getters threw the seed
// itself. summarizeFleet now snapshots + validates the fields it
// reads (asset label through echoArg, spend amounts through the
// decoded-event amount shape, identity through checkStrKey when
// present, duplicates refused, missing coverage counts incomplete,
// getters named + sanitized, no partial mutation on refusal);
// honest vaults aggregate byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeFleet } from "../src/indexer.js";

const SEED = "S" + "A".repeat(55); // seed-shaped, not a real key
const CRED = "https://user:hunter2pass@evil.test/hook";
const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const VAULT2 = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const good = (over = {}) => ({
  name: "v", contractId: VAULT, asset: "XLM",
  events: [{ kind: "spend", amount: 5n }],
  denials: [], denialsCoverage: { complete: true },
  state: null, ...over,
});
const json = (o) => JSON.stringify(o,
  (k, v) => (typeof v === "bigint" ? String(v) : v));
function refusal(fn, label) {
  try { fn(); } catch (e) {
    assert.ok(!String(e.message).includes(SEED),
      `${label}: seed echoed in ${e.message}`);
    assert.ok(!String(e.message).includes("hunter2pass"),
      `${label}: password echoed in ${e.message}`);
    return e.message;
  }
  assert.fail(`${label}: expected a refusal`);
}

test("summarizeFleet: container/entry/event/denial/state shapes refuse named", () => {
  for (const [label, vaults] of [["null", null], ["string", SEED],
      ["object", {}], ["hole", [,]], ["null vault", [null]],
      ["string vault", [SEED]], ["array vault", [[good()]]],
      ["empty vault", [{}]]])
    assert.match(refusal(() => summarizeFleet(vaults), label),
      /summarizeFleet/, label);
  for (const [label, over] of [
      ["events missing", { events: undefined }],
      ["events string", { events: SEED }],
      ["events hole", { events: [,] }],
      ["event null", { events: [null] }],
      ["event string", { events: [SEED] }],
      ["event kind seed", { events: [{ kind: SEED, amount: 5n }] }],
      ["event kind missing", { events: [{ amount: 5n }] }],
      ["approval action seed",
        { events: [{ kind: "approval", action: SEED, amount: 5n }] }],
      ["owner action seed",
        { events: [{ kind: "owner", action: SEED }] }],
      ["denials missing", { denials: undefined }],
      ["denials string", { denials: SEED }],
      ["denial null", { denials: [null] }],
      ["denial string", { denials: [SEED] }],
      ["denial via number", { denials: [{ via: 42 }] }],
      ["state string", { state: SEED }],
      ["state empty", { state: {} }],
      ["state policy null",
        { state: { policy: null, window: { spent: 0n } } }],
      ["state window null",
        { state: { policy: { window_limit: 10n }, window: null } }],
      ["seed contractId", { contractId: SEED }],
      ["object name", { name: { toString: () => SEED } }],
      ["blank name", { name: "  " }],
    ])
    assert.match(refusal(() => summarizeFleet([good(over)]), label),
      /summarizeFleet: vault 1/, label);
});

test("summarizeFleet: asset label redacted, amounts/counts strict", () => {
  const seedAsset = summarizeFleet([good({ asset: SEED })]);
  assert.deepEqual(Object.keys(seedAsset.spentByAsset), ["[strkey]"]);
  assert.ok(!json(seedAsset).includes(SEED));
  const credAsset = summarizeFleet([good({ asset: CRED })]);
  assert.ok(!json(credAsset).includes("hunter2pass"));
  const ansi = summarizeFleet([good({ asset: "\x1b[31mX\u202eY" })]);
  assert.ok(!json(ansi).includes("\\u001b"), "ANSI rode raw");
  assert.ok(!json(ansi).includes("\u202e"), "bidi rode raw");
  const huge = summarizeFleet([good({ asset: "x".repeat(5000) })]);
  assert.match(Object.keys(huge.spentByAsset)[0], /\(5000 chars\)$/);
  for (const [label, over] of [
      ["amount string", { events: [{ kind: "spend", amount: "5" }] }],
      ["amount seed", { events: [{ kind: "spend", amount: SEED }] }],
      ["amount number", { events: [{ kind: "spend", amount: 5 }] }],
      ["amount bool", { events: [{ kind: "spend", amount: true }] }],
      ["amount negative", { events: [{ kind: "spend", amount: -1n }] }],
      ["amount past i128",
        { events: [{ kind: "spend", amount: 1n << 127n }] }],
      ["amount missing", { events: [{ kind: "spend" }] }],
      ["pending string", { state: { policy: { window_limit: 10n },
        window: { spent: 0n }, pending: SEED } }],
      ["pending object", { state: { policy: { window_limit: 10n },
        window: { spent: 0n }, pending: { length: 999 } } }],
      ["revoked string", { state: { policy: { window_limit: 10n,
        revoked: "false" }, window: { spent: 0n } } }],
      ["pendingError empty", { state: { policy: { window_limit: 10n },
        window: { spent: 0n }, pendingError: "" } }],
      ["merchantCapsError zero", { state: { policy: { window_limit: 10n },
        window: { spent: 0n }, merchantCapsError: 0 } }],
      ["coverage complete string",
        { denialsCoverage: { complete: "yes" } }],
      ["coverage complete zero", { denialsCoverage: { complete: 0 } }],
    ])
    assert.match(refusal(() => summarizeFleet([good(over)]), label),
      /summarizeFleet: vault 1/, label);
  // Missing coverage is unknown completeness, never complete.
  const noCoverage = good(); delete noCoverage.denialsCoverage;
  assert.equal(summarizeFleet([noCoverage]).denialsIncomplete, 1);
  assert.equal(summarizeFleet([good()]).denialsIncomplete, 0);
});

test("summarizeFleet: duplicates and frozen vaults refuse, no partial mutation", () => {
  assert.match(refusal(() => summarizeFleet(
    [good(), good({ name: "v2" })]), "dup id"), /duplicate contractId/);
  assert.match(refusal(() => summarizeFleet(
    [good(), good({ contractId: VAULT2 })]), "dup name"),
    /duplicate vault name/);
  const same = good(); delete same.name; delete same.contractId;
  assert.match(refusal(() => summarizeFleet([same, same]), "same object"),
    /duplicate vault/);
  const first = good();
  const frozen = Object.freeze(good({ name: "v2", contractId: VAULT2 }));
  assert.match(refusal(() => summarizeFleet([first, frozen]), "frozen"),
    /summarizeFleet: vault 2/);
  assert.equal(first.spentTotal, undefined,
    "refusal must not partially mutate earlier vaults");
});

test("summarizeFleet: throwing getters refuse named + sanitized", () => {
  const boom = (obj, field) => Object.defineProperty(obj, field,
    { enumerable: true, get() { throw new Error("boom " + SEED); } });
  for (const field of ["name", "contractId", "asset", "events",
      "denials", "state", "denialsCoverage"]) {
    const v = good(); boom(v, field);
    assert.match(refusal(() => summarizeFleet([v]), `getter ${field}`),
      /summarizeFleet: vault 1/, field);
  }
  const ev = { kind: "spend" }; boom(ev, "amount");
  assert.match(refusal(() => summarizeFleet([good({ events: [ev] })]),
    "getter amount"), /summarizeFleet: vault 1/);
  const denial = {}; boom(denial, "via");
  assert.match(refusal(() => summarizeFleet([good({ denials: [denial] })]),
    "getter via"), /summarizeFleet: vault 1/);
  const state = { window: { spent: 0n } }; boom(state, "policy");
  assert.match(refusal(() => summarizeFleet([good({ state })]),
    "getter policy"), /summarizeFleet: vault 1/);
  const coverage = {}; boom(coverage, "complete");
  assert.match(refusal(() => summarizeFleet(
    [good({ denialsCoverage: coverage })]), "getter complete"),
    /summarizeFleet: vault 1/);
});

test("summarizeFleet: honest vaults aggregate byte-identical", () => {
  const v = {
    name: "a", contractId: VAULT, asset: "XLM",
    events: [
      { kind: "spend", amount: 15000000n },
      { kind: "spend", amount: 5000000n },
      { kind: "revoked" },
      { kind: "owner", action: "paused" },
      { kind: "approval", action: "requested", amount: 20000000n },
      { kind: "approval", action: "approved", amount: 20000000n },
    ],
    denials: [{ via: "spend" }, { via: "pause" }],
    denialsCoverage: { complete: true },
    state: {
      policy: { window_limit: 50000000n, revoked: false },
      window: { spent: 20000000n }, pending: [{ id: 3 }],
      pendingError: null, merchantCapsError: null,
    },
  };
  const totals = summarizeFleet([v]);
  assert.deepEqual(totals, {
    agents: 1, spentByAsset: { XLM: 20000000n }, spends: 2,
    denials: 2, adminDenials: 1, revoked: 0, ownerActions: 1,
    approvalsRequested: 1, approvalsApproved: 1, approvalsRejected: 0,
    pending: 1, stateUnavailable: 0, denialsIncomplete: 0,
    pendingUnavailable: 0, merchantCapsUnavailable: 0,
  });
  assert.equal(v.spentTotal, 20000000n);
  assert.equal(v.spendCount, 2);
  assert.equal(v.denialCount, 2);
  assert.equal(v.ownerActionCount, 1);
  assert.deepEqual(v.approvalCounts,
    { requested: 1, approved: 1, rejected: 0 });
  assert.equal(v.pendingCount, 1);
  assert.equal(v.budgetRemaining, 30000000n);
  // Minimal hand-built shapes that were always accepted stay so:
  // unlabeled/non-string asset buckets unknown, __proto__ survives,
  // state null is unavailable, malformed budget amounts are null.
  const mk = (asset, amount) => ({
    asset, events: [{ kind: "spend", amount }], denials: [],
    denialsCoverage: { complete: true }, state: null,
  });
  const t = summarizeFleet([mk("__proto__", 5n), mk(42, 13n),
    mk(undefined, 23n)]);
  assert.equal(t.spentByAsset["__proto__"], 5n);
  assert.equal(t.spentByAsset.unknown, 36n);
  assert.equal(t.stateUnavailable, 3);
  const bad = { asset: "XLM", events: [], denials: [],
    denialsCoverage: { complete: true },
    state: { policy: { window_limit: "0x5f5e100", revoked: false },
      window: { effective_spent: false }, pending: [] } };
  summarizeFleet([bad]);
  assert.equal(bad.budgetRemaining, null);
  assert.deepEqual(summarizeFleet([]), {
    agents: 0, spentByAsset: {}, spends: 0, denials: 0,
    adminDenials: 0, revoked: 0, ownerActions: 0,
    approvalsRequested: 0, approvalsApproved: 0, approvalsRejected: 0,
    pending: 0, stateUnavailable: 0, denialsIncomplete: 0,
    pendingUnavailable: 0, merchantCapsUnavailable: 0,
  });
});
