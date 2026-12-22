// Remaining demos' deployment/evidence file trust (2026-12-22 probe,
// replicating demo lines with a stub RPC): the shipped
// vault-deployment.json has no stranger field, so vault-demo step 2
// spend({to: undefined}) died "Unsupported address type: undefined"
// after step 1's RPC; merchant set to the token contract passed
// client encoding (checkSpend ok against the stub; only the
// on-chain allowlist would deny) and x402-merchant's selectQuote
// accepted payTo = token contract, while merchantBalance would
// loadAccount a contract id inside a handler with no try/catch;
// contractId as an account / missing and merchant missing died as
// unnamed SDK errors after the secret read + an RPC getAccount
// (x402-merchant read the deployment after the secret, too);
// network:"mainnet" was ignored by all three; malformed JSON named
// no file. verify-live was worse in the other direction: a
// malformed vault-deployment.json was silently swallowed (fleet
// only, all-PASS possible with the latest vault never checked),
// invalid fields were pushed into the fleet and died unnamed under
// a misleading "could not reach testnet RPC" banner, vaults.json
// malformed/non-array crashed unnamed, native evidence with steps
// missing/a string verified zero evidence txs yet could still PASS,
// facilitator evidence malformed/attempts-not-array was silently
// swallowed, and fleet-native steps-as-string threw an unnamed
// TypeError. Present-but-broken files must refuse/FAIL named;
// only a genuinely absent optional file may SKIP.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseDemoJson,
  readOptionalDemoJson,
  validateVaultDeployment,
  validateFleetRegistry,
  validateNativeX402Evidence,
  validateFleetNativeEvidence,
  validateFacilitatorEvidence,
} from "../src/demo-env.js";

const read = (name) => JSON.parse(readFileSync(
  new URL(`../demo/${name}`, import.meta.url), "utf8"));
const dep = read("vault-deployment.json");
const fleet = read("vaults.json");
const nativeEv = read("native-x402-deployment.json");
const fleetEv = read("fleet-native-evidence.json");
const facEv = read("facilitator-evidence.json");

test("vault deployment: shipped passes; wrong kinds/missing/network named in one pass", () => {
  assert.equal(validateVaultDeployment(dep), dep);
  // verify-live also needs agent; shipped file has it.
  assert.equal(
    validateVaultDeployment(dep, "demo/vault-deployment.json",
      { require: ["contractId", "agent", "merchant"] }), dep);
  const bad = [
    [{ ...dep, merchant: dep.token }, /merchant.*account \(G\.\.\.\)/],
    [{ ...dep, merchant: undefined }, /merchant/],
    [{ ...dep, contractId: dep.merchant }, /contractId.*contract \(C\.\.\.\)/],
    [{ ...dep, contractId: undefined }, /contractId/],
    [{ ...dep, network: "mainnet" }, /network.*testnet/],
    // optional-but-present fields are kind-checked too
    [{ ...dep, stranger: dep.contractId }, /stranger.*account/],
    [{ ...dep, agent: dep.token }, /agent.*account/],
    [{ ...dep, token: dep.merchant }, /token.*contract/],
    [null, /deployment/],
    [[], /deployment/],
  ];
  for (const [value, re] of bad)
    assert.throws(() => validateVaultDeployment(value), re, JSON.stringify(value));
  // every bad field named in one refusal, not one stack per run
  assert.throws(
    () => validateVaultDeployment(
      { contractId: dep.merchant, merchant: dep.token, network: "mainnet" }),
    (e) => /contractId/.test(e.message) && /merchant/.test(e.message) &&
      /network/.test(e.message));
  assert.throws(
    () => validateVaultDeployment({ ...dep, agent: undefined },
      "demo/vault-deployment.json", { require: ["contractId", "agent", "merchant"] }),
    /agent/);
});

test("fleet registry: shipped passes; non-array and bad entries named", () => {
  assert.equal(validateFleetRegistry(fleet), fleet);
  assert.throws(() => validateFleetRegistry({}), /vaults\.json.*array/);
  assert.throws(() => validateFleetRegistry("x"), /array/);
  assert.throws(() => validateFleetRegistry(
    [{ ...fleet[0], contractId: fleet[0].agent }]), /contractId.*contract/);
  assert.throws(() => validateFleetRegistry(
    [{ ...fleet[0], agent: undefined }]), /agent/);
  assert.throws(() => validateFleetRegistry(
    [{ ...fleet[0], merchant: fleet[0].contractId }]), /merchant.*account/);
  assert.throws(() => validateFleetRegistry([null]), /entry 0/);
});

test("verify-live evidence shapes: steps/attempts must be arrays, kinds checked", () => {
  assert.equal(validateNativeX402Evidence(nativeEv), nativeEv);
  assert.throws(() => validateNativeX402Evidence(
    { ...nativeEv, steps: undefined }), /steps.*array/);
  assert.throws(() => validateNativeX402Evidence(
    { ...nativeEv, steps: "abc" }), /steps.*array/);
  assert.throws(() => validateNativeX402Evidence(
    { ...nativeEv, merchant: nativeEv.token }), /merchant.*account/);
  assert.throws(() => validateNativeX402Evidence(
    { ...nativeEv, token: nativeEv.merchant }), /token.*contract/);
  assert.equal(validateFleetNativeEvidence(fleetEv), fleetEv);
  assert.throws(() => validateFleetNativeEvidence(
    { ...fleetEv, steps: "abc" }), /steps.*array/);
  assert.throws(() => validateFleetNativeEvidence(
    { ...fleetEv, vault: fleetEv.merchant }), /vault.*contract/);
  // facilitator evidence shape without the vault-label check
  // (verify-live filters attempts by payer; historical labels pass)
  assert.equal(validateFacilitatorEvidence(facEv, null), facEv);
  assert.throws(() => validateFacilitatorEvidence(
    { attempts: {} }, null), /attempts array/);
});

test("readOptionalDemoJson: absent is null, malformed refuses named", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-demo-json-"));
  assert.equal(readOptionalDemoJson(
    pathToFileURL(join(dir, "nope.json")), "demo/nope.json"), null);
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{oops");
  assert.throws(
    () => readOptionalDemoJson(pathToFileURL(bad), "demo/bad.json"),
    /demo\/bad\.json is not valid JSON/);
  const good = join(dir, "good.json");
  writeFileSync(good, '{"a":1}');
  assert.deepEqual(
    readOptionalDemoJson(pathToFileURL(good), "demo/good.json"), { a: 1 });
  assert.throws(() => parseDemoJson("{oops", "demo/x.json"),
    /demo\/x\.json is not valid JSON/);
});

test("demos validate deployment files before secret/RPC/spend; no bare parse, no silent swallow", () => {
  const src = (name) => readFileSync(
    new URL(`../demo/${name}`, import.meta.url), "utf8");
  for (const name of ["vault-demo.js", "x402-merchant.js", "verify-live.js"])
    assert.doesNotMatch(src(name), /JSON\.parse\(readFileSync/,
      `${name} still bare-parses a deployment/evidence file`);
  for (const name of ["vault-demo.js", "x402-merchant.js"]) {
    const s = src(name);
    assert.ok(s.indexOf("validateVaultDeployment") > -1 &&
      s.indexOf("validateVaultDeployment") < s.indexOf("needSecret("),
      `${name} must validate the deployment before reading the secret`);
  }
  const vl = src("verify-live.js");
  assert.doesNotMatch(vl, /catch \{ \/\* no deployment record/);
  assert.doesNotMatch(vl, /catch \{ \/\* no facilitator evidence/);
  for (const fn of ["validateFleetRegistry", "validateVaultDeployment",
    "validateNativeX402Evidence", "validateFleetNativeEvidence",
    "validateFacilitatorEvidence", "readOptionalDemoJson"])
    assert.ok(vl.includes(fn), `verify-live must use ${fn}`);
  // vault-demo must not spend to a possibly-undefined stranger
  assert.match(src("vault-demo.js"), /dep\.stranger \?\?/);
});
