import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintPolicy, parseLintArgs } from "../src/lint.js";

const M = "G" + "M".repeat(55);
const M2 = "G" + "N".repeat(55);
const OWNER = "G" + "O".repeat(55);
const AGENT = "G" + "A".repeat(55);
const good = {
  perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
  maxTxsPerWindow: 20, approvalThreshold: "1",
  allowlist: [M], merchantCaps: { [M]: "1.5" },
  owner: OWNER, agent: AGENT,
};
const codes = (r, sev) => r.findings.filter((f) => !sev || f.severity === sev).map((f) => f.code);

test("lint: a sound policy passes clean with exact stroop summary", () => {
  const r = lintPolicy(good, { currentLedger: 1000 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
  assert.equal(r.summary.perTxCapStroops, "20000000");
  assert.equal(r.summary.windowLimitStroops, "50000000");
  assert.equal(r.summary.allowlistSize, 1);
});

test("lint: constructor-rejected policies are errors naming on-chain #10", () => {
  for (const [patch, code] of [
    [{ perTxCap: "0" }, "PER_TX_CAP_NOT_POSITIVE"],
    [{ perTxCap: "-1" }, "PER_TX_CAP_NOT_POSITIVE"],
    [{ windowLimit: "1" }, "WINDOW_LIMIT_BELOW_PER_TX_CAP"],
    [{ windowLedgers: 0 }, "WINDOW_LEDGERS_INVALID"],
    [{ approvalThreshold: "-0.5" }, "APPROVAL_THRESHOLD_NEGATIVE"],
    [{ perTxCap: "0.00000001" }, "AMOUNT_NOT_IN_STROOPS"],
    [{ perTxCap: "abc" }, "AMOUNT_NOT_IN_STROOPS"],
    [{ maxTxsPerWindow: 1.5 }, "MAX_TXS_INVALID"],
    [{ expiresLedger: -3 }, "EXPIRES_LEDGER_INVALID"],
  ]) {
    const r = lintPolicy({ ...good, ...patch });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(codes(r, "error").includes(code), `${code} in ${codes(r)}`);
    assert.ok(r.findings.find((f) => f.code === code).fix.length > 0);
  }
});

test("lint: already-expired expiry is an error only against a known ledger", () => {
  const p = { ...good, expiresLedger: 500 };
  assert.ok(!codes(lintPolicy(p)).includes("ALREADY_EXPIRED"));
  const r = lintPolicy(p, { currentLedger: 500 });
  assert.ok(codes(r, "error").includes("ALREADY_EXPIRED")); // ctor: expires <= now
  assert.ok(codes(lintPolicy(p, { currentLedger: 499 }), "warning")
    .includes("EXPIRY_WITHIN_ONE_WINDOW"));
});

test("lint: allowlist rules mirror set_allowlist (#12/#13, dedupe, empty brick)", () => {
  const many = Array.from({ length: 65 }, (_, i) => "G" + String(i).padStart(55, "X"));
  assert.ok(codes(lintPolicy({ ...good, allowlist: many }), "error")
    .includes("ALLOWLIST_TOO_LARGE"));
  // 65 entries but 64 unique: contract dedupes first, so not too large.
  const dup65 = [...many.slice(0, 64), many[0]];
  const r = lintPolicy({ ...good, allowlist: dup65, merchantCaps: {} });
  assert.ok(!codes(r).includes("ALLOWLIST_TOO_LARGE"));
  assert.ok(codes(r, "warning").includes("ALLOWLIST_DUPLICATES"));
  assert.ok(codes(lintPolicy({ ...good, allowlist: [AGENT] }), "error")
    .includes("ALLOWLIST_SELF_DEALING"));
  assert.ok(codes(lintPolicy({ ...good, allowlist: [] }), "warning")
    .includes("ALLOWLIST_EMPTY"));
  assert.ok(codes(lintPolicy({ ...good, allowlist: "nope" }), "error")
    .includes("ALLOWLIST_INVALID"));
});

test("lint: identity collapse is an error (owner/agent/token/vault distinct)", () => {
  const r = lintPolicy({ ...good, agent: OWNER });
  assert.ok(codes(r, "error").includes("IDENTITY_COLLAPSE"));
});

test("lint: dead guards warn — approval tier and merchant sub-budget that can never fire", () => {
  // threshold >= perTxCap: #5 fires first, #15 unreachable.
  assert.ok(codes(lintPolicy({ ...good, approvalThreshold: "2" }), "warning")
    .includes("APPROVAL_TIER_DEAD"));
  assert.ok(!codes(lintPolicy({ ...good, approvalThreshold: "1.9999999" }))
    .includes("APPROVAL_TIER_DEAD"));
  // merchant cap >= window limit: global #7 fires first, #14 unreachable.
  assert.ok(codes(lintPolicy({ ...good, merchantCaps: { [M]: "5" } }), "warning")
    .includes("MERCHANT_CAP_DEAD"));
  assert.ok(codes(lintPolicy({ ...good, merchantCaps: { [M]: "-1" } }), "error")
    .includes("MERCHANT_CAP_NEGATIVE"));
  assert.ok(codes(lintPolicy({ ...good, merchantCaps: { [AGENT]: "1" } }), "error")
    .includes("MERCHANT_CAP_SELF_DEALING"));
  // cap for a merchant not allowlisted: legal pre-config, but dormant.
  assert.ok(codes(lintPolicy({ ...good, merchantCaps: { [M2]: "1" } }), "warning")
    .includes("MERCHANT_CAP_NOT_ALLOWLISTED"));
});

test("lint: unreachable window budget under velocity warns with the real ceiling", () => {
  const r = lintPolicy({ ...good, maxTxsPerWindow: 2 }); // 2 x 2 < 5
  const f = r.findings.find((x) => x.code === "WINDOW_BUDGET_UNREACHABLE");
  assert.ok(f && f.severity === "warning");
  assert.match(f.message, /4/); // effective ceiling 4 XLM, not 5
  assert.equal(r.summary.effectiveWindowCeilingStroops, "40000000");
  const ok = lintPolicy({ ...good, maxTxsPerWindow: 3 });
  assert.ok(!codes(ok).includes("WINDOW_BUDGET_UNREACHABLE"));
  assert.equal(ok.summary.effectiveWindowCeilingStroops, "50000000");
});

test("lint: balance below per-tx cap / zero balance warns; garbage policy throws", () => {
  assert.ok(codes(lintPolicy({ ...good, balance: "1" }), "warning")
    .includes("BALANCE_BELOW_PER_TX_CAP"));
  assert.ok(codes(lintPolicy({ ...good, balance: "0" }), "warning")
    .includes("BALANCE_ZERO"));
  assert.throws(() => lintPolicy(null), /policy must be an object/);
  assert.throws(() => lintPolicy(good, { currentLedger: -1 }), /currentLedger/);
});

test("lint CLI: exit 1 on errors, 0 clean, --strict fails on warnings, --json parses", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-lint-"));
  const run = (obj, extra = []) => {
    const f = join(dir, "policy.json");
    writeFileSync(f, JSON.stringify(obj));
    return spawnSync(process.execPath, ["src/lint.js", f, ...extra],
      { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" });
  };
  assert.equal(run(good).status, 0);
  const bad = run({ ...good, perTxCap: "0" });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /PER_TX_CAP_NOT_POSITIVE/);
  const warn = { ...good, approvalThreshold: "9" };
  assert.equal(run(warn).status, 0);
  assert.equal(run(warn, ["--strict"]).status, 1);
  const j = run(warn, ["--json"]);
  assert.equal(JSON.parse(j.stdout).ok, true);
  assert.deepEqual(parseLintArgs(["p.json", "--strict", "--current-ledger", "42"]),
    { file: "p.json", strict: true, json: false, currentLedger: 42 });
  assert.throws(() => parseLintArgs(["--bogus"]), /unknown argument/);
});

test("lint: recommendPolicy output shape lints without errors (integration)", async () => {
  const { recommendPolicy } = await import("../src/recommend.js");
  const traffic = [
    { to: M, amount: "0.5", ledger: 100, kind: "legit" },
    { to: M, amount: "0.6", ledger: 200, kind: "legit" },
    { to: M2, amount: "9", ledger: 300, kind: "attack" },
  ];
  const { policy } = recommendPolicy(traffic);
  const r = lintPolicy(policy);
  assert.deepEqual(codes(r, "error"), [], JSON.stringify(r.findings));
});

test("lint via MCP tollgate_lint: dead approval tier, no env needed", async () => {
  const { callTool } = await import("../src/mcp.js");
  const res = await callTool("tollgate_lint",
    { policy: { ...good, approvalThreshold: "5" } }, { env: {} });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.ok, true);
  assert.ok(res.structuredContent.findings
    .some((f) => f.code === "APPROVAL_TIER_DEAD"));
});
