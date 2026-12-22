// Facilitator demo deployment/evidence file trust: the demo read
// demo/native-x402-deployment.json and demo/facilitator-evidence.json
// with bare JSON.parse and blind field trust. Probe (2026-12-22)
// replicating its lines: merchant set to the token contract built a
// payment with payTo = the token contract (wrong payee, settles),
// merchant missing died late in the SDK ("Unsupported address type:
// undefined", after secret + RPC), agent missing blamed the secret,
// network:"mainnet" was ignored, malformed JSON named no file, and
// evidence with attempts not an array (or null/array evidence) died
// as an unnamed TypeError. The shipped evidence file's top-level
// vault also no longer matches the deployment contractId, so new
// attempts were appended under another vault's label.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import {
  parseDemoJson,
  validateFacilitatorDeployment,
  validateFacilitatorEvidence,
} from "../src/demo-env.js";

const dep = JSON.parse(readFileSync(
  new URL("../demo/native-x402-deployment.json", import.meta.url), "utf8"));

test("shipped deployment passes; wrong-kind/missing fields refuse named", () => {
  assert.equal(validateFacilitatorDeployment(dep), dep);
  const bad = [
    [{ ...dep, merchant: dep.token }, /merchant.*account \(G\.\.\.\)/],
    [{ ...dep, merchant: undefined }, /merchant/],
    [{ ...dep, agent: undefined }, /agent/],
    [{ ...dep, agent: dep.contractId }, /agent.*account/],
    [{ ...dep, contractId: dep.merchant }, /contractId.*contract \(C\.\.\.\)/],
    [{ ...dep, token: dep.agent }, /token.*contract/],
    [{ ...dep, contractId: "C" + "A".repeat(55) }, /contractId/],
    [{ ...dep, network: "mainnet" }, /network.*testnet/],
    [null, /deployment/],
    [[], /deployment/],
    ["x", /deployment/],
  ];
  for (const [value, re] of bad)
    assert.throws(() => validateFacilitatorDeployment(value), re, JSON.stringify(value));
  // Every bad field named in one pass, not one stack per run.
  assert.throws(
    () => validateFacilitatorDeployment({ network: "mainnet" }),
    (e) => ["contractId", "token", "merchant", "agent", "network"]
      .every((f) => e.message.includes(f)));
});

test("malformed demo JSON names its file", () => {
  assert.deepEqual(parseDemoJson('{"a":1}', "demo/x.json"), { a: 1 });
  assert.throws(() => parseDemoJson("{oops", "demo/x.json"),
    /demo\/x\.json is not valid JSON/);
});

test("evidence shape and vault label must match the deployment", () => {
  const ok = { network: "testnet", vault: dep.contractId, attempts: [] };
  assert.equal(validateFacilitatorEvidence(ok, dep), ok);
  for (const value of [null, [], "x", {}, { attempts: {} },
    { attempts: "x" }, { vault: dep.contractId }])
    assert.throws(() => validateFacilitatorEvidence(value, dep),
      /facilitator-evidence\.json/, JSON.stringify(value));
  // Another vault's evidence file: refuse before spend instead of
  // appending this vault's attempts under its label.
  assert.throws(
    () => validateFacilitatorEvidence({ ...ok, vault: dep.token }, dep),
    /archive or rename/);
});

test("facilitator demo validates files before secret/network/spend", () => {
  const demo = readFileSync(
    new URL("../demo/facilitator-demo.js", import.meta.url), "utf8");
  assert.match(demo, /validateFacilitatorDeployment\(/);
  assert.match(demo, /validateFacilitatorEvidence\(/);
  assert.match(demo, /parseDemoJson\(/);
  // Validation precedes the secret read and the first RPC call.
  assert.ok(demo.indexOf("validateFacilitatorDeployment(") <
    demo.indexOf("needSecret("));
  assert.ok(demo.indexOf("validateFacilitatorEvidence(") <
    demo.indexOf("needSecret("));
  assert.ok(demo.indexOf("validateFacilitatorEvidence(") <
    demo.indexOf("getLatestLedger"));
});
