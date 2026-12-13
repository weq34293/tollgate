import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { decodeEvent, decodeFailedSpend, summarizeFleet } from "../src/indexer.js";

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
  assert.equal(totals.spent, 20000000n);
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
