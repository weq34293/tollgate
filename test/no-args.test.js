// No-argument entry points must not silently ignore argv: --help used
// to start the dashboard / run the examples, and --dry-run on a demo
// still headed for the secret and the spend. The guard is shared
// (src/no-args.js); these tests pin its semantics and prove the wired
// entry points exit before doing any work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { guardNoArgs } from "../src/no-args.js";

function runGuard(argv) {
  const out = { log: [], error: [], exit: null };
  guardNoArgs("usage: demo", argv, {
    log: (s) => out.log.push(s),
    error: (s) => out.error.push(s),
    exit: (code) => { out.exit = code; },
  });
  return out;
}

test("guardNoArgs: no args runs, sole --help/-h prints usage exit 0, anything else exits 2 named", () => {
  assert.deepEqual(runGuard([]), { log: [], error: [], exit: null });
  for (const flag of ["--help", "-h"]) {
    const r = runGuard([flag]);
    assert.equal(r.exit, 0, flag);
    assert.match(r.log.join("\n"), /usage: demo/);
    assert.equal(r.error.length, 0, flag);
  }
  // --dry-run is the dangerous one: it must not read as "safe to run".
  for (const argv of [["--dry-run"], ["--bogus"], ["extra"],
                      ["--help", "--dry-run"], ["--", "--help"]]) {
    const r = runGuard(argv);
    assert.equal(r.exit, 2, argv.join(" "));
    assert.match(r.error.join("\n"), new RegExp(
      `unknown argument: ${argv[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(r.log.length, 0, argv.join(" "));
  }
});

const runEntry = (file, args, env = {}) => spawnSync(
  process.execPath, [file, ...args],
  { encoding: "utf8", timeout: 15_000,
    env: { ...process.env, ...env } });

test("wired entry points: --help exits 0 without starting, unknown args exit 2", () => {
  // Dashboard --help previously bound the port and started indexing.
  const dash = runEntry("src/dashboard.js", ["--help"]);
  assert.equal(dash.status, 0, dash.stderr);
  assert.match(dash.stdout, /usage: npm run dashboard/);
  assert.doesNotMatch(dash.stdout, /dashboard on http/);

  const mcp = runEntry("src/mcp.js", ["--bogus"]);
  assert.equal(mcp.status, 2, mcp.stdout);
  assert.match(mcp.stderr, /unknown argument: --bogus/);

  const scenarios = runEntry("examples/scenarios.js", ["--help"]);
  assert.equal(scenarios.status, 0, scenarios.stderr);
  assert.match(scenarios.stdout, /usage: npm run scenarios/);
  assert.doesNotMatch(scenarios.stdout, /Research agent/);
});

test("spending demos reject --dry-run before reading secrets or env", () => {
  // With no secret set, the old vault-demo died on the missing secret
  // (i.e. it was already on the spend path); now the argument itself
  // is the error, and --help works with no env at all.
  const env = { TOLLGATE_AGENT_SECRET: "", FACILITATOR_URL: "" };
  for (const file of ["demo/vault-demo.js", "demo/facilitator-demo.js",
                      "demo/approval-demo.js", "demo/usdc-setup.js"]) {
    const r = runEntry(file, ["--dry-run"], env);
    assert.equal(r.status, 2, `${file}: ${r.stdout} ${r.stderr}`);
    assert.match(r.stderr, /unknown argument: --dry-run/, file);
    const h = runEntry(file, ["--help"], env);
    assert.equal(h.status, 0, `${file}: ${h.stderr}`);
    assert.match(h.stdout, /usage:/, file);
  }
});

test("policy/operate CLIs: sole --help/-h prints usage exit 0, unknown args carry usage", () => {
  // lint/diff/report are the ADOPTION step-2/5 tools a new adopter
  // touches first, and were the only entry points whose --help was
  // an "unknown argument" error (lint -h even tried to open a file
  // named "-h"); every other entry point answers sole --help/-h
  // with usage exit 0 before any file/stdin/network work.
  const cases = [
    ["src/lint.js", /usage: npm run lint/, /examples\/policy\.json/],
    ["src/diff.js", /usage: npm run diff/, /examples\/policy-proposed\.json/],
    ["src/report.js", /usage: npm run report/, /--registry/],
  ];
  for (const [file, usage, pointer] of cases) {
    for (const flag of ["--help", "-h"]) {
      const r = runEntry(file, [flag]);
      assert.equal(r.status, 0, `${file} ${flag}: ${r.stdout} ${r.stderr}`);
      assert.match(r.stdout, usage, file);
      assert.match(r.stdout, pointer, file);
    }
    const bad = runEntry(file, ["--bogus"]);
    assert.notEqual(bad.status, 0, file);
    assert.match(bad.stderr, /unknown argument/, file);
    assert.match(bad.stderr, usage, `${file}: error must carry usage`);
    // Sole-only, like dashboard/deploy-vault: --help mixed with real
    // args is still an unknown argument, never a silent no-op run.
    const mixed = runEntry(file, ["--help", "--json"]);
    assert.notEqual(mixed.status, 0, `${file} mixed --help`);
  }
});
