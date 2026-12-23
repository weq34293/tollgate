import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintPolicy, parseLintArgs } from "../src/lint.js";

// Real public addresses from demo/vaults.json (fleet vaults/merchants):
// StrKey checksums must validate, so fixtures cannot be fake strings.
const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const M2 = "GA34XXDFDSHABHFHHLQJPZM5MG23YKKRII27SOQDAGN3G7FXQUJ6EX6S";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const VAULT = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CONTRACT_MERCHANT = "CBGOAOMEJTL3VTGIY7QHDHHNH3JWLEQVWW4X5ZOIWVUVRYAVDQZCWPZ4";
const MUXED = "MACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QAAAAAAAAAAAFLBZ2";
const good = {
  perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
  maxTxsPerWindow: 20, approvalThreshold: "1",
  allowlist: [M, M2], merchantCaps: { [M]: "1.5" }, // M2 uncapped: window ceiling binds
  owner: OWNER, agent: AGENT,
};
const codes = (r, sev) => r.findings.filter((f) => !sev || f.severity === sev).map((f) => f.code);

test("lint: a sound policy passes clean with exact stroop summary", () => {
  const r = lintPolicy(good, { currentLedger: 1000 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
  assert.equal(r.summary.perTxCapStroops, "20000000");
  assert.equal(r.summary.windowLimitStroops, "50000000");
  assert.equal(r.summary.allowlistSize, 2);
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

test("lint: allowlist rules mirror set_allowlist (#12/#13, dedupe, empty brick)", async () => {
  const { StrKey } = await import("@stellar/stellar-sdk");
  const many = Array.from({ length: 65 }, (_, i) =>
    StrKey.encodeEd25519PublicKey(Buffer.from([i, ...new Array(31).fill(7)])));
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
  assert.ok(codes(lintPolicy({ ...good, merchantCaps: { [CONTRACT_MERCHANT]: "1" } }), "warning")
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

test("lint: merchant sub-budgets bound the effective ceiling when every merchant is capped", () => {
  // sole merchant capped at 1.5, windowLimit 5 — the window can
  // never release more than 1.5, so the ceiling must say 1.5, not 5.
  const r = lintPolicy({ ...good, allowlist: [M] });
  const f = r.findings.find((x) => x.code === "MERCHANT_CAPS_CEILING");
  assert.ok(f && f.severity === "warning");
  assert.match(f.message, /1\.5/);
  assert.equal(r.summary.effectiveWindowCeilingStroops, "15000000");
  // Two capped merchants: ceiling is the sum of the caps.
  const two = lintPolicy({ ...good, allowlist: [M, M2],
    merchantCaps: { [M]: "1.5", [M2]: "2" } });
  assert.equal(two.summary.effectiveWindowCeilingStroops, "35000000");
  // One uncapped merchant can still eat the whole window: no bound.
  const uncapped = lintPolicy({ ...good, allowlist: [M, M2] });
  assert.ok(!codes(uncapped).includes("MERCHANT_CAPS_CEILING"));
  assert.equal(uncapped.summary.effectiveWindowCeilingStroops, "50000000");
  // Caps summing past the window limit do not bind below it.
  const roomy = lintPolicy({ ...good, allowlist: [M, M2],
    merchantCaps: { [M]: "3", [M2]: "3" } });
  assert.ok(!codes(roomy).includes("MERCHANT_CAPS_CEILING"));
  assert.equal(roomy.summary.effectiveWindowCeilingStroops, "50000000");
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
  // Strict decimal ledger: 0x10/1e5 used to be silently read as
  // ledger 16/100000, shifting every expiry verdict.
  for (const bad of ["0x10", "1e5", "1.5", "-5", "--strict"]) {
    assert.throws(() => parseLintArgs(["--current-ledger", bad, "p.json"]),
      /--current-ledger needs a ledger number/, bad);
  }
  assert.throws(() => parseLintArgs(["--current-ledger"]), /needs a ledger number/);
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

test("lint: real fleet StrKey addresses pass; contract merchant/contract-account agent ok", () => {
  const r = lintPolicy({ ...good, vault: VAULT, token: TOKEN,
    allowlist: [M, CONTRACT_MERCHANT], merchantCaps: { [M]: "1.5" } });
  assert.deepEqual(r.findings, []);
  // Contract-account agent (C...) is a supported spend path, not an error.
  const ca = lintPolicy({ ...good, agent: CONTRACT_MERCHANT });
  assert.ok(!codes(ca).some((c) => c.startsWith("ADDRESS")), codes(ca).join());
});

test("lint: malformed StrKey (bad checksum/truncated/illegal char) is an error with fix", () => {
  const badChecksum = M.slice(0, -1) + (M.endsWith("A") ? "B" : "A");
  for (const [patch, field] of [
    [{ owner: badChecksum }, "owner"],
    [{ agent: M.slice(0, 40) }, "agent"], // truncated
    [{ allowlist: [M.replace("G", "G!").slice(0, 56)] }, "allowlist"],
    [{ allowlist: [M.toLowerCase()] }, "allowlist"],
    [{ merchantCaps: { [badChecksum]: "1" } }, `merchantCaps.${badChecksum}`],
    [{ owner: 42 }, "owner"],
  ]) {
    const r = lintPolicy({ ...good, ...patch });
    const f = r.findings.find((x) => x.code === "ADDRESS_INVALID" && x.field === field);
    assert.ok(f && f.severity === "error" && f.fix.length > 0,
      `${field}: ${JSON.stringify(r.findings)}`);
    assert.equal(r.ok, false);
  }
});

test("lint: wrong StrKey type for the field is an error (vault/token must be contracts)", () => {
  for (const [patch, field] of [
    [{ vault: M }, "vault"],       // account where a contract belongs
    [{ token: M }, "token"],
    [{ owner: "S" + "A".repeat(55) }, "owner"], // secret-seed-shaped, never an address
  ]) {
    const r = lintPolicy({ ...good, ...patch });
    const f = r.findings.find((x) => x.code === "ADDRESS_WRONG_TYPE" && x.field === field);
    assert.ok(f && f.severity === "error" && f.fix.length > 0,
      `${field}: ${JSON.stringify(r.findings)}`);
  }
});

test("lint: muxed M... merchant warns (identity mismatch risk), bad-checksum muxed errors", () => {
  const r = lintPolicy({ ...good, allowlist: [MUXED], merchantCaps: {} });
  const f = r.findings.find((x) => x.code === "ADDRESS_MUXED");
  assert.ok(f && f.severity === "warning" && f.fix.length > 0, JSON.stringify(r.findings));
  assert.equal(r.ok, true);
  const bad = MUXED.slice(0, -1) + (MUXED.endsWith("A") ? "B" : "A");
  assert.ok(codes(lintPolicy({ ...good, allowlist: [bad], merchantCaps: {} }), "error")
    .includes("ADDRESS_INVALID"));
});

test("lint: merchant cap beyond i128 is an error, not a dead-cap warning", () => {
  // set_merchant_cap takes an i128; a cap past i128 max can never be
  // deployed, so lint must not call the policy ok (amount fields
  // already enforce this — merchantCaps was the one gap).
  const r = lintPolicy({ ...good, merchantCaps: { [M]: "1e40" } });
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => f.severity === "error"
    && f.field === `merchantCaps.${M}`), JSON.stringify(r.findings));
});

test("lint: empty allowlist effective ceiling is 0 (default-deny releases nothing)", () => {
  const r = lintPolicy({ ...good, allowlist: [], merchantCaps: {} });
  assert.equal(r.summary.effectiveWindowCeilingStroops, "0");
  assert.ok(codes(r, "warning").includes("ALLOWLIST_EMPTY"));
});

test("lint: BigInt / circular field values fail closed, never throw", () => {
  for (const patch of [{ windowLedgers: 10n }, { maxTxsPerWindow: 10n },
    { expiresLedger: 10n }, { owner: 10n }, { agent: {} }]) {
    const r = lintPolicy({ ...good, ...patch });
    assert.equal(r.ok, false, JSON.stringify(Object.keys(patch)));
  }
  const circ = { ...good }; circ.self = circ;
  assert.equal(lintPolicy({ ...circ, windowLedgers: circ }).ok, false);
});

test("lint: engaged kill switch warns and zeroes the effective ceiling", () => {
  // paused/revoked are first-class policy state (simulate denies #2/#1,
  // MCP schema declares booleans, dashboard live policy carries both),
  // but lint ignored them: a paused vault linted clean with the full
  // window ceiling, and paused:"false" (truthy; simulate reads it as
  // paused) passed with zero findings.
  for (const [over, code] of [[{ paused: true }, "POLICY_PAUSED"],
                              [{ revoked: true }, "POLICY_REVOKED"]]) {
    const r = lintPolicy({ ...good, ...over });
    assert.equal(r.ok, true, code); // deployable state, not a structural error
    assert.ok(codes(r, "warning").includes(code), JSON.stringify(r.findings));
    assert.equal(r.summary.effectiveWindowCeilingStroops, "0", code);
  }
  for (const over of [{ paused: "false" }, { revoked: "" }, { paused: 0 }]) {
    const r = lintPolicy({ ...good, ...over });
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.ok(codes(r, "error").includes("KILL_SWITCH_INVALID"),
      JSON.stringify(r.findings));
  }
  // Absent / false / null = not engaged: no finding, ceiling untouched.
  const clean = lintPolicy({ ...good, paused: false, revoked: null });
  assert.deepEqual(clean.findings, []);
  assert.notEqual(clean.summary.effectiveWindowCeilingStroops, "0");
});

test("lint: merchantCaps key cannot forge CLI lines (terminal injection)", () => {
  // Finding field/message interpolate the raw merchantCaps key:
  // "merchantCaps.<key>" with a newline forged extra ERROR/verdict
  // lines in the lint CLI (and in diff errors embedding findings).
  const evil = "GXXX\nERROR none\nverdict: no policy change\x1b[2K\r";
  const r = lintPolicy({ perTxCap: "2", windowLimit: "5",
    windowLedgers: 17280, allowlist: [M],
    merchantCaps: { [evil]: "1" } });
  assert.equal(r.ok, false);
  assert.ok(r.findings.length > 0);
  for (const f of r.findings) {
    assert.doesNotMatch(f.field, /[\x00-\x1f\x7f]/);
    assert.doesNotMatch(f.message, /[\x00-\x1f\x7f]/);
  }
  // Honest merchant key renders exactly as before.
  const honest = lintPolicy({ perTxCap: "2", windowLimit: "5",
    windowLedgers: 17280, allowlist: [M], merchantCaps: { [M2]: "1" } });
  assert.ok(honest.findings.some(
    (f) => f.field === `merchantCaps.${M2}`));
});
