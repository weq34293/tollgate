// approval / force-denials / fleet-native registry + env trust
// (2026-12-22 probe, demos run in a scratch copy with mutated
// demo/vaults.json / env and a dead loopback RPC): these were the
// last three bare JSON.parse(readFileSync(...)) reads in demo/.
// force-denials silently exited 0 having submitted nothing when
// every entry lacked merchant, when names were unknown, or when an
// entry had no name (attempts lookup missed and filtered out) — a
// fake-green audit trail; malformed/non-array registry crashed
// unnamed; merchant-as-contract / contractId-as-account were not
// refused before the secret demand. fleet-native same unnamed
// crashes and no kind check before the secret; with a matching
// secret and merchant = the vault contract it overwrote
// fleet-native-evidence.json, then died unnamed in the SDK.
// approval-demo read the registry only AFTER all spends landed
// (malformed registry = unnamed crash with money already moved),
// and its env addresses were presence-checked only: merchant =
// token contract, contract = account, token = account, junk
// contract, and owner secret == agent secret (human-in-the-loop
// in name only) all sailed into the RPC/spend path.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  validateFleetRegistry,
  validateVaultDeployment,
  forceDenialPlan,
} from "../src/demo-env.js";

const fleet = JSON.parse(readFileSync(
  new URL("../demo/vaults.json", import.meta.url), "utf8"));
const src = (name) => readFileSync(
  new URL(`../demo/${name}`, import.meta.url), "utf8");

test("fleet registry: entry name required, duplicates named", () => {
  assert.equal(validateFleetRegistry(fleet), fleet);
  const noName = fleet.map(({ name, ...rest }) => rest);
  assert.throws(() => validateFleetRegistry(noName), /name/);
  assert.throws(() => validateFleetRegistry(
    [{ ...fleet[0], name: "" }]), /name/);
  assert.throws(() => validateFleetRegistry(
    [{ ...fleet[0], name: 7 }]), /name/);
  assert.throws(() => validateFleetRegistry(
    [fleet[0], { ...fleet[1], name: fleet[0].name }]),
    /duplicate.*research-agent/);
});

test("force-denial plan: nothing planned or known entry without merchant refuses named", () => {
  const attemptsFor = (merchant) => ({
    "research-agent": [{ label: "#5", to: merchant, amount: 1n, probe: 1n }],
  });
  const planned = forceDenialPlan(fleet, attemptsFor);
  assert.deepEqual(planned.map((p) => p.entry.name), ["research-agent"]);
  // every merchant missing: used to exit 0 having forced nothing
  const noMerchant = fleet.map(({ merchant, ...rest }) => rest);
  assert.throws(() => forceDenialPlan(noMerchant, attemptsFor),
    /research-agent.*merchant/);
  // no known fleet entry at all: also fake-green before
  const renamed = fleet.map((f) => ({ ...f, name: `zzz-${f.name}` }));
  assert.throws(() => forceDenialPlan(renamed, attemptsFor),
    /no fleet entries.*force|nothing to force/);
  assert.throws(() => forceDenialPlan([], attemptsFor),
    /no fleet entries.*force|nothing to force/);
});

test("approval env deployment: wrong kinds named in one pass before secret/spend", () => {
  const dep = JSON.parse(readFileSync(
    new URL("../demo/approval-deployment.json", import.meta.url), "utf8"));
  const env = { contractId: dep.contractId, merchant: dep.merchant, token: dep.token };
  const require = ["contractId", "merchant", "token"];
  assert.equal(validateVaultDeployment(env, "approval env", { require }), env);
  for (const [bad, re] of [
    [{ ...env, merchant: dep.token }, /merchant.*account/],
    [{ ...env, contractId: dep.merchant }, /contractId.*contract/],
    [{ ...env, token: dep.merchant }, /token.*contract/],
    [{ ...env, contractId: "junk" }, /contractId/],
  ])
    assert.throws(
      () => validateVaultDeployment(bad, "approval env", { require }), re);
  assert.throws(
    () => validateVaultDeployment(
      { contractId: dep.merchant, merchant: dep.token, token: dep.merchant },
      "approval env", { require }),
    (e) => /contractId/.test(e.message) && /merchant/.test(e.message) &&
      /token/.test(e.message));
});

test("three demos validate registry/env before secret/RPC/spend; no bare parse", () => {
  for (const name of ["approval-demo.js", "force-denials.js", "fleet-native-demo.js"])
    assert.doesNotMatch(src(name), /JSON\.parse\(readFileSync/,
      `${name} still bare-parses the fleet registry`);
  for (const name of ["approval-demo.js", "force-denials.js", "fleet-native-demo.js"]) {
    const s = src(name);
    assert.ok(s.indexOf("validateFleetRegistry") > -1 &&
      s.indexOf("validateFleetRegistry") < s.indexOf("needSecret("),
      `${name} must validate the registry before reading any secret`);
  }
  const approval = src("approval-demo.js");
  // env kinds + registry both checked before the first spend, and
  // the registry is no longer first read after the money moved
  assert.ok(approval.indexOf("validateVaultDeployment") > -1 &&
    approval.indexOf("validateVaultDeployment") < approval.indexOf("needSecret("));
  assert.ok(approval.indexOf("validateFleetRegistry") <
    approval.indexOf("client.spend"));
  // owner and agent must be different keys (human-in-the-loop)
  assert.match(approval, /owner\.publicKey\(\) === agent\.publicKey\(\)/);
  // fleet-native: chosen entry's merchant is required, not optional
  const fleetNative = src("fleet-native-demo.js");
  assert.match(fleetNative, /require: \["contractId", "agent", "merchant"\]/);
  // force-denials: plan (incl. empty-plan refusal) before secrets
  const force = src("force-denials.js");
  assert.ok(force.indexOf("forceDenialPlan") > -1 &&
    force.indexOf("forceDenialPlan") < force.indexOf("needSecret("));
});
