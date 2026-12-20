// Demo/example env config must fail closed and named, before any
// secret is read, any network call, or any spend. Before this:
// AMOUNT_STROOPS="" parsed to 0n and "0x10" to 16 stroops (a silent
// wrong-amount settle), TIMEOUT_MS=abc became NaN and died as an
// unnamed RangeError deep in AbortSignal.timeout after the payment
// was built, TIMEOUT_MS>2^31 overflowed Node's timer to 1 ms, and
// approval/usdc demos with missing env died inside the SDK with
// "TypeError: encoded argument must be of type String" naming no
// variable at all. Numeric parsing also ran AFTER the secret read,
// so a bad number was masked by a missing-secret error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  assertEnvPresent, needEnv, envBigInt, envInt, needSecret, optionalSecret,
} from "../src/demo-env.js";

test("envBigInt/envInt: strict decimal, named errors, defaults only when unset", () => {
  assert.equal(envBigInt("AMOUNT_STROOPS", 5000000n, { env: {} }), 5000000n);
  assert.equal(envBigInt("AMOUNT_STROOPS", 5000000n,
    { env: { AMOUNT_STROOPS: "123" } }), 123n);
  assert.equal(envInt("TIMEOUT_MS", 120000, { env: {} }), 120000);
  assert.equal(envInt("TIMEOUT_MS", 120000,
    { env: { TIMEOUT_MS: "30000" } }), 30000);
  // Every one of these was silently accepted or died unnamed before:
  // "" -> 0, "0x10" -> 16, "1e5" -> 100000 (Number) / SyntaxError
  // (BigInt), "abc" -> NaN, "-5" -> negative amount, " 5 " / "+5" /
  // "5.0" -> 5. None may parse now, and the error must name the var.
  for (const bad of ["", "0x10", "1e5", "abc", "-5", " 5", "5 ", "+5",
                     "5.0", "Infinity", "NaN", "1_000"]) {
    assert.throws(
      () => envBigInt("AMOUNT_STROOPS", 5000000n, { env: { AMOUNT_STROOPS: bad } }),
      /AMOUNT_STROOPS must be a decimal integer/, JSON.stringify(bad));
    assert.throws(
      () => envInt("TIMEOUT_MS", 120000, { env: { TIMEOUT_MS: bad } }),
      /TIMEOUT_MS must be a decimal integer/, JSON.stringify(bad));
  }
  // Bounds: zero/negative amounts and timeouts are config errors, an
  // amount past i128 and a timeout past Node's 2^31-1 timer limit
  // (overflow silently becomes 1 ms) must fail named up front.
  assert.throws(() => envBigInt("AMOUNT_STROOPS", 1n,
    { env: { AMOUNT_STROOPS: "0" } }), /AMOUNT_STROOPS/);
  assert.throws(() => envBigInt("AMOUNT_STROOPS", 1n,
    { env: { AMOUNT_STROOPS: (2n ** 127n).toString() } }), /AMOUNT_STROOPS/);
  assert.equal(envBigInt("AMOUNT_STROOPS", 1n,
    { env: { AMOUNT_STROOPS: (2n ** 127n - 1n).toString() } }), 2n ** 127n - 1n);
  assert.throws(() => envInt("TIMEOUT_MS", 1,
    { env: { TIMEOUT_MS: "0" } }), /TIMEOUT_MS/);
  assert.throws(() => envInt("TIMEOUT_MS", 1,
    { env: { TIMEOUT_MS: "2147483648" } }), /TIMEOUT_MS/);
  assert.equal(envInt("TIMEOUT_MS", 1,
    { env: { TIMEOUT_MS: "2147483647" } }), 2147483647);
});

test("needEnv/assertEnvPresent/needSecret: missing or malformed is named, secret never echoed", () => {
  assert.equal(needEnv("TOLLGATE_CONTRACT", { TOLLGATE_CONTRACT: "CABC" }), "CABC");
  assert.throws(() => needEnv("TOLLGATE_CONTRACT", {}), /set TOLLGATE_CONTRACT/);
  assert.throws(() => needEnv("TOLLGATE_CONTRACT", { TOLLGATE_CONTRACT: "" }),
    /set TOLLGATE_CONTRACT/);
  // All missing vars named in one error, not one SDK stack per run.
  assert.throws(
    () => assertEnvPresent(["A_ONE", "B_TWO", "C_THREE"], { B_TWO: "x" }),
    (e) => /A_ONE/.test(e.message) && /C_THREE/.test(e.message)
      && !/B_TWO/.test(e.message));
  assertEnvPresent(["A_ONE"], { A_ONE: "x" }); // no throw
  const kp = StellarSdk.Keypair.random();
  assert.equal(
    needSecret("TOLLGATE_AGENT_SECRET",
      { TOLLGATE_AGENT_SECRET: kp.secret() }).publicKey(), kp.publicKey());
  assert.throws(() => needSecret("TOLLGATE_AGENT_SECRET", {}),
    /set TOLLGATE_AGENT_SECRET/);
  assert.throws(
    () => needSecret("TOLLGATE_AGENT_SECRET",
      { TOLLGATE_AGENT_SECRET: "not-a-secret-value" }),
    (e) => /TOLLGATE_AGENT_SECRET/.test(e.message)
      && !e.message.includes("not-a-secret-value"));
  assert.equal(optionalSecret("TOLLGATE_MERCHANT_SECRET", {}), null);
  assert.equal(optionalSecret("TOLLGATE_MERCHANT_SECRET",
    { TOLLGATE_MERCHANT_SECRET: "" }), null);
  assert.throws(
    () => optionalSecret("TOLLGATE_MERCHANT_SECRET",
      { TOLLGATE_MERCHANT_SECRET: "bogus" }),
    /TOLLGATE_MERCHANT_SECRET/);
});

const runEntry = (file, env = {}) => spawnSync(
  process.execPath, [file],
  { encoding: "utf8", timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });

test("wired demos: missing env and bad numerics fail named before secret/network/spend", () => {
  // approval/usdc used to die in the SDK naming no variable.
  const approval = runEntry("demo/approval-demo.js");
  assert.notEqual(approval.status, 0);
  assert.match(approval.stderr, /TOLLGATE_CONTRACT/);
  assert.match(approval.stderr, /TOLLGATE_OWNER_SECRET/);
  assert.doesNotMatch(approval.stderr, /encoded argument must be of type String/);

  const usdc = runEntry("demo/usdc-setup.js");
  assert.notEqual(usdc.status, 0);
  assert.match(usdc.stderr, /TOLLGATE_USDC_ISSUER_SECRET/);
  assert.match(usdc.stderr, /TOLLGATE_MERCHANT/);
  assert.doesNotMatch(usdc.stderr, /encoded argument must be of type String/);

  // Bad numerics are reported even with no secret set (validated
  // first), and name the variable instead of settling 16 stroops.
  const fac = runEntry("demo/facilitator-demo.js", { AMOUNT_STROOPS: "0x10" });
  assert.notEqual(fac.status, 0);
  assert.match(fac.stderr, /AMOUNT_STROOPS must be a decimal integer/);

  const fleet = runEntry("demo/fleet-native-demo.js", { TIMEOUT_MS: "abc" });
  assert.notEqual(fleet.status, 0);
  assert.match(fleet.stderr, /TIMEOUT_MS must be a decimal integer/);

  const fleetEmpty = runEntry("demo/fleet-native-demo.js",
    { FLEET_AGENT_NAME: "" });
  assert.notEqual(fleetEmpty.status, 0);
  assert.match(fleetEmpty.stderr, /FLEET_AGENT_NAME/);

  // x402-merchant used to fetch the merchant balance over the network
  // before checking the secret; now it refuses first, printing nothing.
  const merchant = runEntry("demo/x402-merchant.js");
  assert.notEqual(merchant.status, 0);
  assert.match(merchant.stderr, /set TOLLGATE_AGENT_SECRET/);
  assert.equal(merchant.stdout, "");

  // Malformed secret names the variable, never echoes the value.
  const vault = runEntry("demo/vault-demo.js",
    { TOLLGATE_AGENT_SECRET: "not-a-secret-value" });
  assert.notEqual(vault.status, 0);
  assert.match(vault.stderr, /TOLLGATE_AGENT_SECRET/);
  assert.doesNotMatch(vault.stderr, /not-a-secret-value/);
});
