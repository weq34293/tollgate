import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeployPlan, renderDeployScript, runDeployPlan,
  parseDeployArgs } from "../src/deploy-vault.js";

// Deploy-entry opts trust (2026-12-25 probe): buildDeployPlan /
// renderDeployScript / runDeployPlan destructured bare — unknown
// keys (netwrok believed to pick mainnet while testnet served, an
// ownerKeypair seed believed to sign, policy allowList typo
// silently deploying with NO allowlist) and extra arguments were
// silently ignored, null opts/plan threw unnamed, a throwing
// getter threw the seed itself, a numeric/object source and a
// null network were coerced into argv, a seed-shaped network/wasm
// landed whole in the copy-paste script, fund leaked a seed-shaped
// prefix, render accepted newline label/warning injection and
// non-string/seed argv, and runDeployPlan reported success with
// vaultId null for an empty/no-deploy plan (substituting null for
// __VAULT__). Same standaloneOpts snapshot philosophy as the
// standalone/constructor/invoke-submit entries; all validation
// before any command runs. Honest undefined optionals, the
// policy.token fallback and exact argv/script bytes unchanged.
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const VAULT = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const SEED = "S" + "B".repeat(55);
const policy = {
  perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
  maxTxsPerWindow: 20, approvalThreshold: "1",
  allowlist: [M], merchantCaps: { [M]: "1.5" },
  owner: OWNER, agent: AGENT,
};
const opts = { token: TOKEN, source: "my-owner", fund: "20" };
const refusal = (fn) => {
  try { fn(); } catch (e) { return e.message; }
  assert.fail("expected a refusal");
};
const noSeed = (msg) => {
  assert.ok(!msg.includes(SEED), "seed echoed whole");
  assert.ok(!msg.includes(SEED.slice(0, 24)), "seed prefix echoed");
};

test("deploy honest paths unchanged: undefined optionals, policy.token, exact argv/script", async () => {
  const plan = buildDeployPlan({ ...policy, token: TOKEN }, {
    source: "my-owner", network: undefined, wasm: undefined,
    fund: undefined, currentLedger: undefined, token: undefined,
  });
  assert.deepEqual(plan.commands.map((c) => c.label),
    ["deploy", "set_allowlist", "set_merchant_cap"]);
  assert.equal(plan.network, "testnet");
  const script = renderDeployScript(plan);
  assert.match(script, /^VAULT=\$\(stellar contract deploy /m);
  // warnings omitted entirely renders the same script body.
  assert.equal(renderDeployScript({ commands: plan.commands }),
    renderDeployScript({ commands: plan.commands, warnings: [] }));
  const seen = [];
  const r = await runDeployPlan(plan, async (argv) => {
    seen.push(argv);
    return seen.length === 1 ? `${VAULT}\n` : "ok";
  });
  assert.equal(r.vaultId, VAULT);
  assert.ok(seen.slice(1).every((a) => a.includes(VAULT)));
});

test("deploy unknown/typo/identity keys and extra arguments refuse named", () => {
  for (const [label, fn, re] of [
    ["netwrok typo", () => buildDeployPlan(policy,
      { ...opts, netwrok: "mainnet" }), /netwrok/],
    ["ownerKeypair", () => buildDeployPlan(policy,
      { ...opts, ownerKeypair: SEED }), /ownerKeypair.*source|source.*ownerKeypair/s],
    ["rpcUrl", () => buildDeployPlan(policy,
      { ...opts, rpcUrl: "https://example.com" }), /rpcUrl/],
    ["execute", () => buildDeployPlan(policy,
      { ...opts, execute: true }), /execute/],
    ["allowList typo", () => buildDeployPlan(
      { ...policy, allowlist: undefined, allowList: [M] }, opts),
      /allowList/],
    ["policy unknown", () => buildDeployPlan(
      { ...policy, zzz: 1 }, opts), /zzz/],
    ["extra positional", () => buildDeployPlan(policy, opts, "x"),
      /extra arguments/],
    ["render extra", () => renderDeployScript(
      buildDeployPlan(policy, opts), "x"), /extra arguments/],
    ["render unknown plan key", () => renderDeployScript(
      { ...buildDeployPlan(policy, opts), zzz: 1 }), /zzz/],
    ["parse extra", () => parseDeployArgs(["a.json"], "x"),
      /extra arguments/],
  ]) {
    const msg = refusal(fn);
    assert.match(msg, re, label);
    noSeed(msg);
  }
});

test("deploy non-object shapes and throwing getters refuse named, seed never thrown", async () => {
  for (const [label, fn] of [
    ["opts null", () => buildDeployPlan(policy, null)],
    ["opts string", () => buildDeployPlan(policy, "x")],
    ["opts array", () => buildDeployPlan(policy, [])],
    ["policy string", () => buildDeployPlan("x", opts)],
    ["opts getter", () => buildDeployPlan(policy,
      { ...opts, get source() { throw new Error(SEED); } })],
    ["policy getter", () => buildDeployPlan(
      { ...policy, get owner() { throw new Error(SEED); } }, opts)],
    ["allowlist getter", () => {
      const a = [M];
      Object.defineProperty(a, "0",
        { get() { throw new Error(SEED); } });
      return buildDeployPlan({ ...policy, allowlist: a }, opts);
    }],
    ["plan null", () => renderDeployScript(null)],
    ["plan getter", () => renderDeployScript(
      { get commands() { throw new Error(SEED); }, warnings: [] })],
    ["argv not array", () => parseDeployArgs("--execute")],
    ["argv non-string", () => parseDeployArgs([42])],
  ]) {
    const msg = refusal(fn);
    assert.match(msg, /buildDeployPlan|renderDeployScript|parseDeployArgs/,
      label);
    noSeed(msg);
  }
  await assert.rejects(
    runDeployPlan({ get commands() { throw new Error(SEED); } },
      async () => "ok"),
    (e) => { noSeed(e.message); return /runDeployPlan/.test(e.message); });
  // Unknown-key getters are never read: the key refuses by name,
  // its getter (and seed) never fires.
  const msg = refusal(() => buildDeployPlan(policy, { ...opts,
    get zzz() { throw new Error(SEED); } }));
  assert.match(msg, /zzz/);
  noSeed(msg);
});

test("deploy source/network/wasm/fund shapes refuse before any plan, no seed echo", () => {
  for (const [label, o, re] of [
    ["source number", { ...opts, source: 42 }, /source/],
    ["source object", { ...opts, source: { toString: () => "me" } },
      /source/],
    ["network null", { ...opts, network: null }, /network/],
    ["network seed", { ...opts, network: SEED }, /network/],
    ["wasm seed", { ...opts, wasm: SEED }, /wasm/],
    ["wasm number", { ...opts, wasm: 42 }, /wasm/],
    ["wasm empty", { ...opts, wasm: "" }, /wasm/],
    ["wasm newline", { ...opts, wasm: "x.wasm\nrm -rf /" }, /wasm/],
    ["fund seed", { ...opts, fund: SEED }, /fund/],
    ["fund junk", { ...opts, fund: "abc" }, /fund/],
    ["token seed", { ...opts, token: SEED }, /token/],
    ["owner seed", opts, /owner/],
  ]) {
    const p = label === "owner seed" ? { ...policy, owner: SEED } : policy;
    const msg = refusal(() => buildDeployPlan(p, o));
    assert.match(msg, re, label);
    noSeed(msg);
  }
  // Honest fund refusal bytes for a parsed non-positive amount.
  assert.match(refusal(() => buildDeployPlan(policy,
    { ...opts, fund: 0 })), /fund 0 must be positive/);
});

test("render refuses injection/junk plan shapes; honest warnings term-safe", () => {
  const plan = buildDeployPlan(policy, opts);
  for (const [label, p] of [
    ["empty commands", { commands: [], warnings: [] }],
    ["commands junk", { commands: "x", warnings: [] }],
    ["label newline", { commands: [{ label: "deploy\nrm -rf /",
      argv: ["stellar"] }], warnings: [] }],
    ["argv non-string", { commands: [{ label: "deploy",
      argv: [42] }], warnings: [] }],
    ["argv seed", { commands: [{ label: "deploy",
      argv: ["stellar", SEED] }], warnings: [] }],
    ["argv control", { commands: [{ label: "deploy",
      argv: ["stellar\nrm -rf /"] }], warnings: [] }],
    ["command unknown key", { commands: [{ label: "deploy",
      argv: ["stellar"], zzz: 1 }], warnings: [] }],
    ["warning junk", { commands: plan.commands,
      warnings: [{ code: "X" }] }],
  ]) {
    const msg = refusal(() => renderDeployScript(p));
    assert.match(msg, /renderDeployScript/, label);
    noSeed(msg);
  }
  // A warning message can never break out of its comment line.
  const script = renderDeployScript({ commands: plan.commands,
    warnings: [{ code: "X", field: "f", message: "m\nrm -rf /" }] });
  assert.ok(!script.includes("\nrm -rf"), "warning injection rendered");
});

test("run refuses junk plan/runner before any step runs", async () => {
  const plan = buildDeployPlan(policy, opts);
  let calls = 0;
  const runner = async () => { calls++; return VAULT; };
  for (const [label, p, r, rest] of [
    ["plan null", null, runner, []],
    ["runner missing", plan, undefined, []],
    ["runner string", plan, "x", []],
    ["empty commands", { commands: [] }, runner, []],
    ["no deploy first", { commands: [{ label: "set_allowlist",
      argv: ["stellar", "__VAULT__"] }] }, runner, []],
    ["placeholder in deploy", { commands: [{ label: "deploy",
      argv: ["stellar", "__VAULT__"] }] }, runner, []],
    ["duplicate deploy", { commands: [
      { label: "deploy", argv: ["stellar"] },
      { label: "deploy", argv: ["stellar"] }] }, runner, []],
    ["argv non-string", { commands: [{ label: "deploy",
      argv: [42] }] }, runner, []],
    ["extra argument", plan, runner, ["x"]],
  ]) {
    await assert.rejects(runDeployPlan(p, r, ...rest),
      /runDeployPlan/, label);
  }
  assert.equal(calls, 0, "no step ran for a junk plan");
  // Runner output junk refuses named, seed not echoed.
  await assert.rejects(
    runDeployPlan(plan, async () => SEED),
    (e) => { noSeed(e.message); return /no contract id/.test(e.message); });
  await assert.rejects(
    runDeployPlan(plan, async () => ({ toString: () => VAULT })),
    /runDeployPlan/);
});
