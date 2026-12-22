// runScenario's attempted/spent summary must use the same exact
// stroop arithmetic as simulate()/the contract. The old float form
// (Math.round(amount * 1e7), Number(fromStroops(...))) crashed unnamed
// on junk/missing amounts simulate() denies #4 gracefully, counted
// negative/bool/sub-stroop attempts the chain can never move (spent 3
// "of -2 attempted"; 0.12345678 rounded up to 0.1234568), and was off
// by a stroop at large magnitudes (900719925.4740993 -> ...992).
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { SCENARIOS, runScenario } from "../examples/scenarios.js";

const POL = {
  perTxCap: 10, windowLimit: 100, windowLedgers: 17_280,
  allowlist: ["G"], startLedger: 1,
};
const run = (traffic) => runScenario({ policy: POL, traffic });

test("unrepresentable/non-positive attempts deny #4 and add nothing to attempted", () => {
  const r = run([
    { to: "G", amount: "abc", ledger: 1 },
    { to: "G", ledger: 2 },
    { to: "G", amount: null, ledger: 3 },
    { to: "G", amount: true, ledger: 4 },
    { to: "G", amount: -5, ledger: 5 },
    { to: "G", amount: "0.12345678", ledger: 6 },
    { to: "G", amount: 3, ledger: 7 },
  ]);
  assert.equal(r.denied, 6);
  assert.equal(r.attempted, 3);
  assert.equal(r.attemptedExact, "3");
  assert.equal(r.spent, 3);
  assert.equal(r.spentExact, "3");
});

test("large exact amounts keep every stroop in the exact summary", () => {
  const r = runScenario({
    policy: { ...POL, perTxCap: "2000000000", windowLimit: "2000000000" },
    traffic: [
      { to: "G", amount: "900719925.4740993", ledger: 1 },
      { to: "G", amount: "0.0000001", ledger: 2 },
    ],
  });
  assert.equal(r.attemptedExact, "900719925.4740994");
  assert.equal(r.spentExact, "900719925.4740994");
});

test("shipped scenarios: numeric summary unchanged, exact strings agree", () => {
  const byId = Object.fromEntries(SCENARIOS.map((s) => [s.id, runScenario(s)]));
  assert.equal(byId["api-credits"].spent, 2.1);
  assert.equal(byId["api-credits"].spentExact, "2.1");
  assert.equal(byId["api-credits"].attemptedExact, "3.6");
  assert.equal(byId.compromised.attempted, 24);
  assert.equal(byId.compromised.attemptedExact, "24");
  assert.equal(byId.compromised.spentExact, "5");
});

test("examples carry no float stroop conversion", () => {
  for (const f of ["examples/scenarios.js", "examples/buyer-quickstart.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.ok(!/Math\.round\([^)]*\*\s*1e7\)/.test(src),
      `${f} must convert amounts via amount.js, not Math.round(x * 1e7)`);
  }
});
