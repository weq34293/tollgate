// CLI argv echo trust: every entry point names the offending
// argument/value in its refusal, and that text lands on the owner's
// terminal (or, for notify/ttl-keeper, inside a JSON fatal line that
// log tooling renders). A crafted argument — pasted from a chat, a
// wrapper script, a cron line someone else wrote — carried raw
// ANSI ESC[2K+CR (clear/overwrite the real refusal), newline
// (forge a following "ok" line), BEL and bidi/zero-width format
// chars (visually reorder the line) straight through every parser:
// report/notify/ttl-keeper/dashboard/lint/diff/deploy-vault unknown
// arguments, --format/--interval/--webhook-format/ledger/PORT
// illegal values, env-supplied format/ledger values, the shared
// no-args guard, and argv-derived file paths in registry/read
// errors. A 5000-char value also echoed whole (log flooding).
// Refusals now render the echoed value termSafe-escaped and capped;
// honest short printable arguments stay byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReportArgs } from "../src/report.js";
import { parseArgs as parseNotifyArgs, normalizeWebhookByVault }
  from "../src/notify.js";
import { parseArgs as parseTtlArgs } from "../src/ttl-keeper.js";
import { parseDashboardArgs, listenConfig, loadRegistry }
  from "../src/dashboard.js";
import { parseLintArgs, main as lintMain } from "../src/lint.js";
import { parseDiffArgs, main as diffMain } from "../src/diff.js";
import { parseDeployArgs, buildDeployPlan } from "../src/deploy-vault.js";
import { guardNoArgs } from "../src/no-args.js";

const EVIL = "\x1b[2K\rFORGED ok\nnext\x07\u202eevil\u200b";
const ESCAPED = "\\x1b[2K\\x0dFORGED ok\\x0anext\\x07\\x202eevil\\x200b";

function refusal(fn) {
  try { fn(); } catch (e) { return e.message; }
  assert.fail("expected a refusal");
}
async function refusalAsync(fn) {
  try { await fn(); } catch (e) { return e.message; }
  assert.fail("expected a refusal");
}
function assertEchoSafe(msg, label) {
  for (const raw of ["\x1b", "\r", "\x07", "\u202e", "\u200b"])
    assert.ok(!msg.includes(raw),
      `${label}: raw ${JSON.stringify(raw)} echoed in ${JSON.stringify(msg)}`);
  assert.ok(!/(^|\n)FORGED/.test(msg), `${label}: forged line in ${msg}`);
  assert.ok(msg.includes(ESCAPED),
    `${label}: visible escape missing in ${JSON.stringify(msg)}`);
}

test("report: unknown argument and --format value echo escaped, overlong capped", () => {
  assertEchoSafe(refusal(() => parseReportArgs(["--" + EVIL])), "report unknown");
  assert.equal(refusal(() => parseReportArgs(["--format", EVIL])),
    `--format must be json or csv, got ${ESCAPED}`);
  const long = refusal(() => parseReportArgs(["--format", "x".repeat(5000)]));
  assert.ok(long.length < 300, `overlong echo not capped: ${long.length}`);
  assert.match(long, /\(5000 chars\)$/);
  // Honest arguments byte-identical.
  assert.match(refusal(() => parseReportArgs(["--bogus"])),
    /^unknown argument --bogus \(expected --format\/--out\/--registry\)\n/);
  assert.equal(refusal(() => parseReportArgs(["--format", "xml"])),
    "--format must be json or csv, got xml");
  assert.deepEqual(parseReportArgs(["--format", "csv", "--out", "r.csv"]),
    { format: "csv", out: "r.csv", registry: null });
});

test("notify: unknown/interval/lookback/format (argv + env) and webhook key echo escaped", () => {
  assertEchoSafe(refusal(() => parseNotifyArgs(["--" + EVIL], {})), "notify unknown");
  assertEchoSafe(refusal(() => parseNotifyArgs(["--interval", EVIL], {})), "interval");
  assertEchoSafe(refusal(() => parseNotifyArgs(["--lookback-ledgers", EVIL], {})), "lookback");
  assertEchoSafe(refusal(() => parseNotifyArgs(["--webhook-format", EVIL], {})), "format argv");
  assertEchoSafe(refusal(() => parseNotifyArgs([], { TOLLGATE_NOTIFY_FORMAT: EVIL })), "format env");
  // Webhook key: not echoed at all now (it may be a pasted secret
  // seed — notify-vault-shape-trust), stronger than escaped echo.
  assert.equal(refusal(() =>
    normalizeWebhookByVault({ [EVIL]: "https://x.test/hook" })),
    "dedicated webhook key must be a valid C… contract id (checksum StrKey); " +
    "value not echoed in case a secret seed was pasted");
  const long = refusal(() => parseNotifyArgs(["--interval", "9".repeat(5000)], {}));
  assert.ok(long.length < 300, `overlong echo not capped: ${long.length}`);
  assert.equal(refusal(() => parseNotifyArgs(["--bogus"], {})),
    "unknown argument: --bogus (try --help)");
  assert.equal(refusal(() => parseNotifyArgs(["--interval", "abc"], {})),
    "--interval must be a positive integer, got abc");
});

test("ttl-keeper: unknown and ledger values (argv + env) echo escaped", () => {
  assertEchoSafe(refusal(() => parseTtlArgs(["--" + EVIL], {})), "ttl unknown");
  assertEchoSafe(refusal(() => parseTtlArgs(["--threshold-ledgers", EVIL], {})), "threshold");
  assertEchoSafe(refusal(() => parseTtlArgs(["--extend-to-ledgers", EVIL], {})), "extend-to");
  assertEchoSafe(refusal(() =>
    parseTtlArgs([], { TOLLGATE_TTL_THRESHOLD_LEDGERS: EVIL })), "threshold env");
  assert.equal(refusal(() => parseTtlArgs(["--bogus"], {})),
    "unknown argument: --bogus (see --help)");
  assert.equal(refusal(() => parseTtlArgs(["--threshold-ledgers", "abc"], {})),
    "--threshold-ledgers must be a positive integer, got abc");
});

test("dashboard/lint/diff/deploy/no-args: unknown, unexpected, PORT and registry path echo escaped", () => {
  assertEchoSafe(refusal(() => parseDashboardArgs(["--" + EVIL], {})), "dashboard unknown");
  assertEchoSafe(refusal(() => listenConfig({ PORT: EVIL })), "PORT");
  assertEchoSafe(refusal(() => loadRegistry(`/tmp/${EVIL}.json`)), "registry path");
  assertEchoSafe(refusal(() => parseLintArgs(["--" + EVIL])), "lint unknown");
  assertEchoSafe(refusal(() => parseLintArgs(["a.json", EVIL])), "lint unexpected");
  assertEchoSafe(refusal(() => parseDiffArgs(["--" + EVIL])), "diff unknown");
  assertEchoSafe(refusal(() => parseDiffArgs(["a.json", "b.json", EVIL])), "diff unexpected");
  assertEchoSafe(refusal(() => parseDeployArgs(["--" + EVIL])), "deploy unknown");
  assertEchoSafe(refusal(() => parseDeployArgs(["a.json", EVIL])), "deploy unexpected");
  let err = "", code = null;
  guardNoArgs("usage: demo", ["--" + EVIL],
    { error: (s) => { err = s; }, exit: (c) => { code = c; } });
  assert.equal(code, 2);
  assertEchoSafe(err, "no-args guard");
  // Honest arguments byte-identical.
  assert.equal(refusal(() => listenConfig({ PORT: "abc" })),
    "PORT must be an integer in [1, 65535], got abc");
  assert.match(refusal(() => parseLintArgs(["--bogus"])),
    /^unknown argument --bogus\n/);
  assert.equal(refusal(() => loadRegistry("/tmp/nope-registry.json")),
    "registry not found: /tmp/nope-registry.json");
});

test("deploy values and argv file paths in read errors echo escaped", async () => {
  // JSON.stringify already escaped ESC/CR/LF here; bidi/zero-width
  // still rode raw and visually reordered the refusal.
  for (const [label, opts] of [
    ["source", { token: "C", source: EVIL }],
    ["network", { token: "C", source: "me", network: EVIL }],
  ]) {
    const msg = refusal(() =>
      buildDeployPlan({ owner: "G", agent: "G" }, opts));
    for (const raw of ["\x1b", "\r", "\u202e", "\u200b"])
      assert.ok(!msg.includes(raw), `${label}: raw echo in ${JSON.stringify(msg)}`);
    assert.ok(msg.includes("\\x202e"), `${label}: ${JSON.stringify(msg)}`);
  }
  const evilFile = `/tmp/${EVIL}.json`;
  const lintMsg = await refusalAsync(() => lintMain([evilFile]));
  for (const raw of ["\x1b", "\r", "\u202e", "\u200b"])
    assert.ok(!lintMsg.includes(raw), `lint read: ${JSON.stringify(lintMsg)}`);
  const diffMsg = await refusalAsync(() => diffMain([evilFile, "b.json"]));
  for (const raw of ["\x1b", "\r", "\u202e", "\u200b"])
    assert.ok(!diffMsg.includes(raw), `diff read: ${JSON.stringify(diffMsg)}`);
  // Honest file error still names the file plainly.
  assert.match(await refusalAsync(() => diffMain(["/tmp/nope-a.json", "b.json"])),
    /^\/tmp\/nope-a\.json: ENOENT/);
});

test("webhook secret values are still never echoed", () => {
  const msg = refusal(() => parseNotifyArgs(
    ["--webhook", "http://evil.test/" + EVIL], {}));
  assert.ok(!msg.includes("evil.test"), msg);
  assert.match(msg, /value not echoed/);
});
