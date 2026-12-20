import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { buildDeployPlan, renderDeployScript, runDeployPlan }
  from "../src/deploy-vault.js";

// Buyer onboarding gap: lint/diff/recommend all speak policy JSON, but
// the only deploy paths were demo shell scripts with hardcoded
// policies, generated identities, friendbot funding and demo spends
// (one even revokes the vault). An owner with their own linted policy
// had no way to deploy THAT policy. buildDeployPlan turns the same
// policy JSON into the exact stellar CLI sequence; dry-run is the
// default, execution needs --execute.
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const policy = {
  perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
  maxTxsPerWindow: 20, approvalThreshold: "1",
  allowlist: [M], merchantCaps: { [M]: "1.5" },
  owner: OWNER, agent: AGENT,
};
const opts = { token: TOKEN, source: "my-owner", fund: "20" };

test("deploy plan: linted policy -> exact constructor/allowlist/cap/fund sequence", () => {
  const plan = buildDeployPlan(policy, opts);
  assert.deepEqual(plan.commands.map((c) => c.label),
    ["deploy", "set_allowlist", "set_merchant_cap", "deposit"]);
  const deploy = plan.commands[0].argv;
  assert.deepEqual(deploy.slice(0, 8),
    ["stellar", "contract", "deploy", "--wasm",
     "contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm",
     "--source", "my-owner", "--network"]);
  const arg = (name) => deploy[deploy.indexOf(name) + 1];
  assert.equal(arg("--owner"), OWNER);
  assert.equal(arg("--agent"), AGENT);
  assert.equal(arg("--token"), TOKEN);
  assert.equal(arg("--per_tx_cap"), "20000000");
  assert.equal(arg("--window_limit"), "50000000");
  assert.equal(arg("--window_ledgers"), "17280");
  assert.equal(arg("--max_txs_per_window"), "20");
  assert.equal(arg("--expires_ledger"), "0");
  assert.equal(arg("--approval_threshold"), "10000000");
  // Allowlist before caps: set_allowlist replacement clears caps of
  // dropped merchants, so caps set first would be wiped.
  assert.ok(plan.commands[1].argv.includes(JSON.stringify([M])));
  assert.ok(plan.commands[2].argv.includes("15000000"));
  assert.ok(plan.commands[3].argv.includes("200000000"));
  const script = renderDeployScript(plan);
  assert.match(script, /^VAULT=\$\(stellar contract deploy /m);
  assert.match(script, /--id "\$VAULT"/);
  assert.match(script, /set_allowlist --merchants '\["GACW/);
});

test("deploy plan fails closed: lint errors, missing identities, simulate-only fields, secret source", () => {
  assert.throws(
    () => buildDeployPlan({ ...policy, perTxCap: "9" }, opts),
    /WINDOW_LIMIT_BELOW_PER_TX_CAP/);
  assert.throws(
    () => buildDeployPlan({ ...policy, owner: undefined }, opts),
    /owner/);
  assert.throws(
    () => buildDeployPlan({ ...policy, agent: undefined }, opts),
    /agent/);
  assert.throws(
    () => buildDeployPlan(policy, { source: "my-owner" }), /token/);
  assert.throws(
    () => buildDeployPlan(policy, { token: TOKEN }), /source/);
  // balance/revoked/paused/startLedger are simulate() what-if state,
  // not constructor inputs: dropping them silently would deploy a
  // different policy than the owner backtested.
  for (const field of ["balance", "revoked", "paused", "startLedger", "vault"])
    assert.throws(
      () => buildDeployPlan({ ...policy, [field]: field === "vault"
        ? "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG" : 1 }, opts),
      new RegExp(field), field);
  assert.throws(
    () => buildDeployPlan(policy,
      { token: TOKEN, source: "S" + "A".repeat(55) }),
    /secret/);
});

test("deploy execute: vault id substituted in order; mid-sequence failure names step and vault", async () => {
  const plan = buildDeployPlan(policy, opts);
  const seen = [];
  const vault = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
  const r = await runDeployPlan(plan, async (argv) => {
    seen.push(argv);
    return seen.length === 1 ? `deploying...\n${vault}\n` : "ok";
  });
  assert.equal(r.vaultId, vault);
  assert.equal(seen.length, 4);
  assert.ok(seen.slice(1).every((a) => a.includes(vault)));
  assert.ok(!seen.flat().some((a) => a.includes("__VAULT__")));

  let n = 0;
  await assert.rejects(
    runDeployPlan(plan, async () => {
      n++;
      if (n === 1) return vault;
      throw new Error("rpc down");
    }),
    new RegExp(`set_allowlist.*${vault}|${vault}.*set_allowlist`, "s"));
});

test("deploy CLI: dry-run by default prints the script; unknown args and --help handled", () => {
  const run = (args) => spawnSync("node",
    ["src/deploy-vault.js", ...args],
    { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" });
  const dry = run(["examples/policy.json", "--token", TOKEN,
    "--source", "my-owner", "--fund", "20"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /VAULT=\$\(stellar contract deploy/);
  assert.match(dry.stdout, /--per_tx_cap 20000000/);
  assert.match(dry.stdout, /dry-run/i);
  const bad = run(["examples/policy.json", "--token", TOKEN,
    "--source", "my-owner", "--execut"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--execut/);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--execute/);
});
