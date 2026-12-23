import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffPolicies, parseDiffArgs } from "../src/diff.js";
import { callTool, TOOLS } from "../src/mcp.js";

const M = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const M2 = "GA34XXDFDSHABHFHHLQJPZM5MG23YKKRII27SOQDAGN3G7FXQUJ6EX6S";
const OWNER = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const M3 = "GDYCF6VBK3AMVCJBFDGN2XJNHAXEJVTMPMOU5IBMRSCKZTD22EJ7ZDJF"; // capped-agent from demo/vaults.json
const AGENT = "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK";
const base = {
  perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
  maxTxsPerWindow: 20, approvalThreshold: "1",
  allowlist: [M, M2], merchantCaps: { [M]: "1.5" }, // M2 uncapped
  expiresLedger: 100000, owner: OWNER, agent: AGENT,
};
const dirs = (r) => r.changes.map((c) => `${c.field}:${c.direction}`);

test("diff: identical policies produce an empty, safe diff", () => {
  const r = diffPolicies(base, structuredClone(base));
  assert.equal(r.ok, true);
  assert.deepEqual(r.changes, []);
  assert.equal(r.verdict.level, "unchanged");
  assert.equal(r.verdict.safeWithoutReview, true);
  assert.equal(r.ceiling.ratio, 1);
});

test("diff: pure tightening is safe without review", () => {
  const r = diffPolicies(base, { ...base, perTxCap: "1", windowLimit: "3",
    approvalThreshold: "0.5", allowlist: [], merchantCaps: { [M]: "1" } });
  assert.ok(r.changes.length >= 4);
  assert.ok(r.changes.every((c) => c.direction === "tightening"), dirs(r).join());
  assert.equal(r.verdict.level, "tightening");
  assert.equal(r.verdict.safeWithoutReview, true);
  assert.equal(r.ceiling.oldStroops, "50000000");
  // allowlist emptied => default-deny, effective ceiling 0 (not the
  // 3 XLM windowLimit: nothing can be released at all)
  assert.equal(r.ceiling.newStroops, "0");
  assert.ok(r.ceiling.ratio < 1);
});

test("diff: pure weakening flags the worst change and quantifies ceiling", () => {
  const r = diffPolicies(base, { ...base, perTxCap: "4", windowLimit: "20" });
  assert.equal(r.verdict.level, "weakening");
  assert.equal(r.verdict.safeWithoutReview, false);
  assert.equal(r.ceiling.oldXlm, "5");
  assert.equal(r.ceiling.newXlm, "20");
  assert.equal(r.ceiling.ratio, 4);
  assert.equal(r.verdict.worst.field, "windowLimit"); // 4x beats 2x cap
  assert.match(r.verdict.summary, /weakening/i);
});

test("diff: velocity ceiling, not windowLimit, is the effective ceiling", () => {
  // 2 txs x 2 XLM = 4 < windowLimit 5; raising windowLimit alone
  // does not move the real ceiling.
  const oldP = { ...base, maxTxsPerWindow: 2 };
  const r = diffPolicies(oldP, { ...oldP, windowLimit: "50" });
  assert.equal(r.ceiling.oldXlm, "4");
  assert.equal(r.ceiling.newXlm, "4");
  assert.equal(r.ceiling.ratio, 1);
  const r2 = diffPolicies(oldP, { ...oldP, maxTxsPerWindow: 0 });
  assert.ok(dirs(r2).includes("maxTxsPerWindow:weakening")); // 0 = unlimited
  assert.equal(r2.ceiling.newXlm, "5");
});

test("diff: mixed changes report both directions, worst weakening named", () => {
  const r = diffPolicies(base, { ...base, perTxCap: "1.5", windowLimit: "10" });
  assert.equal(r.verdict.level, "mixed");
  assert.equal(r.verdict.weakening, 1);
  assert.equal(r.verdict.tightening, 1);
  assert.equal(r.verdict.worst.field, "windowLimit");
  assert.equal(r.verdict.safeWithoutReview, false);
});

test("diff: allowlist add weakens, remove tightens, per address", () => {
  const added = diffPolicies(base, { ...base, allowlist: [M, M2, M3] });
  assert.deepEqual(dirs(added), ["allowlist:weakening"]);
  assert.match(added.changes[0].detail, new RegExp(M3));
  const removed = diffPolicies({ ...base, allowlist: [M, M2, M3] }, base);
  assert.deepEqual(dirs(removed), ["allowlist:tightening"]);
});

test("diff: approval tier removal and threshold crossing into dead tier", () => {
  const removed = diffPolicies(base, { ...base, approvalThreshold: "0" });
  assert.deepEqual(dirs(removed), ["approvalThreshold:weakening"]);
  assert.match(removed.changes[0].detail, /removed|never/i);
  // Threshold raised to >= perTxCap: tier can never fire (#5 beats #15).
  const dead = diffPolicies(base, { ...base, approvalThreshold: "2" });
  assert.equal(dead.changes[0].direction, "weakening");
  assert.match(dead.changes[0].detail, /never fire|dead/i);
  // Cap lowered below an unchanged threshold also kills the tier:
  // tightening cap, but the approval guard dies as a side effect.
  const side = diffPolicies(base, { ...base, perTxCap: "0.5" });
  assert.ok(dirs(side).includes("perTxCap:tightening"));
  assert.ok(dirs(side).includes("approvalThreshold:weakening"), dirs(side).join());
  // Adding a live tier tightens.
  const added = diffPolicies({ ...base, approvalThreshold: "0" }, base);
  assert.deepEqual(dirs(added), ["approvalThreshold:tightening"]);
});

test("diff: merchant sub-budget add/remove/raise directions", () => {
  const removed = diffPolicies(base, { ...base, merchantCaps: {} });
  assert.deepEqual(dirs(removed), [`merchantCaps.${M}:weakening`]);
  const added = diffPolicies({ ...base, merchantCaps: {} }, base);
  assert.deepEqual(dirs(added), [`merchantCaps.${M}:tightening`]);
  const raised = diffPolicies(base, { ...base, merchantCaps: { [M]: "3" } });
  assert.deepEqual(dirs(raised), [`merchantCaps.${M}:weakening`]);
});

test("diff: expiry extension/removal weakens; window shortening weakens", () => {
  assert.deepEqual(dirs(diffPolicies(base, { ...base, expiresLedger: 200000 })),
    ["expiresLedger:weakening"]);
  assert.deepEqual(dirs(diffPolicies(base, { ...base, expiresLedger: 0 })),
    ["expiresLedger:weakening"]); // 0 = never expires
  assert.deepEqual(dirs(diffPolicies({ ...base, expiresLedger: 0 }, base)),
    ["expiresLedger:tightening"]);
  // Same budget resetting twice as often doubles the spend rate.
  const faster = diffPolicies(base, { ...base, windowLedgers: 8640 });
  assert.deepEqual(dirs(faster), ["windowLedgers:weakening"]);
  assert.equal(faster.ceiling.perLedgerRatio, 2);
});

test("diff: owner/agent identity change is weakening, never silent", () => {
  const r = diffPolicies(base, { ...base, agent: M3 });
  assert.deepEqual(dirs(r), ["agent:weakening"]);
  assert.equal(r.verdict.safeWithoutReview, false);
  const r2 = diffPolicies(base, { ...base, owner: M3 });
  assert.equal(r2.verdict.worst.field, "owner");
});

test("diff: malformed input fails closed without throwing", () => {
  for (const [a, b] of [
    [null, base], [base, "nope"], [[], base],
    [base, { ...base, perTxCap: "abc" }],
    [base, { ...base, allowlist: "x" }],
    [base, { ...base, windowLedgers: 1.5 }],
    [{}, {}],
  ]) {
    const r = diffPolicies(a, b);
    assert.equal(r.ok, false, JSON.stringify([a, b]));
    assert.equal(r.verdict.level, "invalid");
    assert.equal(r.verdict.safeWithoutReview, false);
    assert.ok(r.errors.length > 0);
  }
});

test("diff: CLI reads two files, --json, --strict exits 1 on weakening", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-diff-"));
  const oldF = join(dir, "old.json"), newF = join(dir, "new.json");
  writeFileSync(oldF, JSON.stringify(base));
  writeFileSync(newF, JSON.stringify({ ...base, windowLimit: "50" }));
  const run = (...a) => spawnSync(process.execPath,
    ["src/diff.js", ...a], { encoding: "utf8" });
  const human = run(oldF, newF);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /WEAKENING/);
  assert.match(human.stdout, /ceiling/i);
  assert.equal(run("--strict", oldF, newF).status, 1);
  const json = run("--json", oldF, newF);
  assert.equal(JSON.parse(json.stdout).verdict.level, "weakening");
  assert.equal(run(oldF).status, 2); // usage error, not a crash trace
  assert.deepEqual(parseDiffArgs(["--json", "a", "b"]),
    { oldFile: "a", newFile: "b", json: true, strict: false });
});

test("diff: MCP tollgate_diff is the eighth, offline tool", async () => {
  assert.equal(TOOLS.length, 8);
  assert.ok(TOOLS.some((t) => t.name === "tollgate_diff"));
  const r = await callTool("tollgate_diff",
    { oldPolicy: base, newPolicy: { ...base, perTxCap: "10", windowLimit: "50" } });
  assert.equal(r.isError, undefined);
  assert.equal(r.structuredContent.verdict.level, "weakening");
  const bad = await callTool("tollgate_diff", { oldPolicy: null, newPolicy: base });
  assert.equal(bad.structuredContent.ok, false); // fail-closed, not a crash
});

test("diff: approval tier killed by lowering cap AND threshold is weakening", () => {
  // threshold 8 -> 6 looks like tightening, but cap 10 -> 5 crosses
  // under it: the tier dies (#5 beats #15). Reporting this as pure
  // tightening / safe-without-review was a fail-open.
  const o = { perTxCap: "10", windowLimit: "100", windowLedgers: 17280,
    approvalThreshold: "8", allowlist: [M] };
  const n = { ...o, perTxCap: "5", approvalThreshold: "6" };
  const r = diffPolicies(o, n);
  assert.equal(r.ok, true);
  assert.ok(r.changes.some((c) => c.field === "approvalThreshold"
    && c.direction === "weakening"), dirs(r).join());
  assert.equal(r.verdict.safeWithoutReview, false);
});

test("diff: startLedger change is never silent (needs review)", () => {
  const r = diffPolicies({ ...base, startLedger: 100 },
    { ...base, startLedger: 999999 });
  assert.equal(r.ok, true);
  assert.ok(r.changes.some((c) => c.field === "startLedger"
    && c.needsReview), dirs(r).join());
  assert.equal(r.verdict.safeWithoutReview, false);
});

test("diff: BigInt / circular unknown fields fail closed, never throw", () => {
  const circ = { ...base }; circ.self = circ;
  for (const [o, n] of [
    [{ ...base, x: 10n }, { ...base, x: 11n }],
    [{ ...base, x: 10n }, { ...base, x: 10n }],
    [circ, { ...base }],
    [{ ...base, windowLedgers: 10n }, base],
  ]) {
    const r = diffPolicies(o, n);
    assert.equal(r.verdict.safeWithoutReview, false);
  }
});

test("diff: JSON-invisible unknown-field changes never diff unchanged/safe", () => {
  // JSON.stringify drops undefined/function/Symbol values and
  // rewrites NaN/Infinity to null, -0 to 0, Dates to strings: an
  // unknown field appearing/changing only in those shapes used to
  // compare "same" and verdict unchanged + safeWithoutReview,
  // breaking the recorded-so-nothing-changes-silently rule.
  const fn = () => 1, sym = Symbol("s");
  for (const [o, n] of [
    [base, { ...base, x: sym }],
    [base, { ...base, x: fn }],
    [base, { ...base, x: undefined }],
    [{ ...base, x: NaN }, { ...base, x: null }],
    [{ ...base, x: Infinity }, { ...base, x: null }],
    [{ ...base, x: -0 }, { ...base, x: 0 }],
    [{ ...base, x: { a: undefined } }, { ...base, x: {} }],
    [{ ...base, x: [undefined] }, { ...base, x: [null] }],
    [{ ...base, x: new Date(0) }, { ...base, x: new Date(0).toISOString() }],
    [{ ...base, x: Symbol("s") }, { ...base, x: Symbol("s") }],
  ]) {
    const r = diffPolicies(o, n);
    assert.equal(r.ok, true);
    assert.equal(r.verdict.safeWithoutReview, false);
    assert.ok(r.changes.some((c) => c.field === "x" && c.needsReview),
      r.changes.map((c) => c.field).join());
  }
  // Honest edges stay exact: identical nested JSON, same symbol /
  // function reference, and NaN on both sides are unchanged+safe.
  for (const [o, n] of [
    [{ ...base, x: { a: [1, "s", null, true] } },
     { ...base, x: { a: [1, "s", null, true] } }],
    [{ ...base, x: sym }, { ...base, x: sym }],
    [{ ...base, x: fn }, { ...base, x: fn }],
    [{ ...base, x: NaN }, { ...base, x: NaN }],
  ]) {
    const r = diffPolicies(o, n);
    assert.deepEqual(r.changes, []);
    assert.equal(r.verdict.safeWithoutReview, true);
  }
});

test("diff: emptying the allowlist cannot raise the effective ceiling", () => {
  const o = { perTxCap: "10", windowLimit: "100", windowLedgers: 17280,
    allowlist: [M], merchantCaps: { [M]: "10" } };
  const r = diffPolicies(o, { ...o, allowlist: [] });
  assert.equal(r.ok, true);
  assert.equal(r.ceiling.oldXlm, "10");
  assert.equal(r.ceiling.newXlm, "0"); // default-deny releases nothing
});

test("diff: kill-switch state is assessed, not unknown-neutral", () => {
  // paused/revoked are first-class policy state (simulate, MCP schema,
  // dashboard live policy): lifting either re-enables every spend, so
  // it must rank as weakening — never "unknown field, not assessed"
  // with verdict neutral / weakening 0.
  const unpaused = diffPolicies({ ...base, paused: true },
    { ...base, paused: false });
  assert.equal(unpaused.ok, true);
  assert.deepEqual(dirs(unpaused), ["paused:weakening"]);
  assert.equal(unpaused.verdict.level, "weakening");
  assert.equal(unpaused.verdict.safeWithoutReview, false);
  assert.match(unpaused.changes[0].detail, /PAUSED|kill switch|unpause/i);
  const unrevoked = diffPolicies({ ...base, revoked: true },
    { ...base, revoked: false });
  assert.deepEqual(dirs(unrevoked), ["revoked:weakening"]);
  assert.ok(unrevoked.changes[0].score >= 90);
  // Engaging the kill switch tightens; absent means false (simulate).
  const paused = diffPolicies(base, { ...base, paused: true });
  assert.deepEqual(dirs(paused), ["paused:tightening"]);
  assert.equal(paused.verdict.safeWithoutReview, true);
  assert.deepEqual(diffPolicies(base, { ...base, paused: false }).changes, []);
  // A truthy string is not a boolean: simulate would read "false" as
  // paused, so the diff must fail closed instead of assessing it.
  const bad = diffPolicies({ ...base, paused: "false" }, base);
  assert.equal(bad.ok, false);
  assert.equal(bad.verdict.level, "invalid");
  assert.match(bad.errors.join(" "), /paused must be a boolean/);
});

test("diff: zero-ceiling ratios are null/1, never Infinity/NaN", () => {
  // Old ceiling 0 (paused / empty allowlist) -> positive: the increase
  // is unbounded, so both ratios are null (ratio already was;
  // perLedgerRatio was Infinity, which JSON silently rewrote to null
  // while the CLI/preview printed "Infinityx"/"nullx"). Both zero is
  // no change: 1, not NaN.
  const lifted = diffPolicies({ ...base, paused: true }, base);
  assert.equal(lifted.ok, true);
  assert.equal(lifted.ceiling.oldStroops, "0");
  assert.equal(lifted.ceiling.ratio, null);
  assert.equal(lifted.ceiling.perLedgerRatio, null);
  assert.deepEqual(JSON.parse(JSON.stringify(lifted.ceiling)),
    lifted.ceiling); // wire form identical to in-memory form
  assert.doesNotMatch(lifted.verdict.summary, /Infinity|NaN|nullx/);
  const bothZero = diffPolicies({ ...base, paused: true },
    { ...base, paused: true, windowLedgers: 8640 });
  assert.equal(bothZero.ceiling.ratio, 1);
  assert.equal(bothZero.ceiling.perLedgerRatio, 1);
  // CLI human output names the unbounded increase, no nullx/Infinityx.
  const dir = mkdtempSync(join(tmpdir(), "tollgate-diff-zero-"));
  const oldF = join(dir, "old.json"), newF = join(dir, "new.json");
  writeFileSync(oldF, JSON.stringify({ ...base, paused: true }));
  writeFileSync(newF, JSON.stringify(base));
  const human = spawnSync(process.execPath, ["src/diff.js", oldF, newF],
    { encoding: "utf8" });
  assert.equal(human.status, 0, human.stderr);
  assert.doesNotMatch(human.stdout, /Infinity|NaN|nullx/);
  assert.match(human.stdout, /unbounded/);
});

test("diff: policy-derived names cannot forge CLI lines (terminal injection)", async () => {
  // Unknown field names and merchantCaps keys are arbitrary JSON
  // strings interpolated raw into change field/detail and error
  // lines: a proposed policy could print a forged
  // "verdict: no policy change" / "SAFE WITHOUT REVIEW: yes" line,
  // ANSI clear-line and CR overwrite over the real weakening line
  // in the owner's terminal (dashboard already esc()s; the CLI did
  // not). Control chars must render visibly escaped, never raw.
  const { ceilingRatioText } = await import("../src/diff.js");
  const evilKey = "note\nverdict: no policy change\nSAFE WITHOUT REVIEW: yes"
    + "\x1b[2K\rTIGHTENING perTxCap: 2 -> 1 XLM";
  const r = diffPolicies(base, { ...base, perTxCap: "4", [evilKey]: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.verdict.safeWithoutReview, false);
  for (const c of r.changes) {
    assert.doesNotMatch(c.field, /[\x00-\x1f\x7f]/);
    assert.doesNotMatch(c.detail, /[\x00-\x1f\x7f]/);
  }
  assert.doesNotMatch(r.verdict.summary, /[\x00-\x1f\x7f]/);
  // CLI human output: exactly one verdict line, the real one.
  const dir = mkdtempSync(join(tmpdir(), "tollgate-diff-inject-"));
  const oldF = join(dir, "old.json"), newF = join(dir, "new.json");
  writeFileSync(oldF, JSON.stringify(base));
  writeFileSync(newF, JSON.stringify({ ...base, perTxCap: "4", [evilKey]: 1 }));
  const human = spawnSync(process.execPath, ["src/diff.js", oldF, newF],
    { encoding: "utf8" });
  assert.equal(human.status, 0, human.stderr);
  assert.doesNotMatch(human.stdout, /\x1b|\r/);
  assert.equal(human.stdout.split("\n")
    .filter((l) => l.startsWith("verdict:")).length, 1);
  assert.match(human.stdout, /verdict: 1 weakening/);
  // merchantCaps key injection on the errors path.
  const evilMerchant = "GXXX\nERROR none\nverdict: no policy change";
  const bad = diffPolicies(base,
    { ...base, merchantCaps: { [evilMerchant]: "5" } });
  assert.equal(bad.ok, false);
  for (const e of bad.errors) assert.doesNotMatch(e, /[\x00-\x1f\x7f]/);
  // Honest edges: plain unknown field name renders unchanged, and a
  // foreign negative ceiling ratio is not presented as fact (zero
  // and positive ratios stay exact).
  const plain = diffPolicies(base, { ...base, note: 1 });
  assert.equal(plain.changes[0].field, "note");
  assert.equal(ceilingRatioText({ ratio: 0 }), "0x");
  assert.equal(ceilingRatioText({ ratio: 2.5 }), "2.5x");
  assert.doesNotMatch(ceilingRatioText({ ratio: -5 }), /-5x/);
  assert.doesNotMatch(
    ceilingRatioText({ ratio: 2, perLedgerRatio: -3 }), /-3x/);
});
