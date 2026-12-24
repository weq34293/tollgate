// echoArg redaction trust: echoArg (termSafe + 200-char cap) is the
// one renderer for operator-supplied values in refusals — registry
// entry got values, argv/env got values, unknown arguments, paths.
// It escaped controls but redacted nothing: a secret seed pasted
// into a registry contractId/merchant/network/name field, a PORT /
// --interval / --format value, or an unknown --<seed> flag rode the
// refusal whole into stderr/logs (2026-12-24 probe), and a
// credentialed URL pasted as a value leaked its password. Registry
// JSON parse errors also carried V8's excerpt of the file head.
// echoArg now redacts the S-seed shape (whole + bounded 32-char
// prefix) and URL shapes before the cap; public C/G ids, honest
// flag typos, format names and local paths stay byte-identical, and
// JSON parse refusals name the file without excerpting it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { echoArg, parseLintArgs } from "../src/lint.js";
import { loadRegistry, listenConfig, parseDashboardArgs }
  from "../src/dashboard.js";
import { parseArgs as parseNotifyArgs, loadState } from "../src/notify.js";
import { parseArgs as parseTtlArgs, fleetVaults } from "../src/ttl-keeper.js";
import { parseReportArgs } from "../src/report.js";

const SEED = "S" + "A".repeat(55); // seed-shaped, not a real key
const CRED = "https://user:hunter2pass@evil.test/hook";
const C1 = "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X";
const C2 = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G1 = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const dir = mkdtempSync(join(tmpdir(), "tollgate-echoarg-"));
const write = (name, text) => {
  const p = join(dir, name); writeFileSync(p, text); return p;
};
function refusal(fn) {
  try { fn(); } catch (e) { return e.message; }
  assert.fail("expected a refusal");
}
function assertNoSeed(msg, label) {
  assert.ok(!msg.includes(SEED), `${label}: seed echoed in ${msg}`);
  assert.ok(!msg.includes(SEED.slice(0, 32)),
    `${label}: seed prefix echoed in ${msg}`);
  assert.ok(!msg.includes("hunter2pass"),
    `${label}: password echoed in ${msg}`);
}

test("echoArg: seed and credentialed URL redacted, public ids and paths intact", () => {
  assert.equal(echoArg(SEED), "[strkey]");
  assert.equal(echoArg(`--${SEED}`), "--[strkey]");
  assert.equal(echoArg(CRED), "[url]");
  assert.equal(echoArg(C1), C1);
  assert.equal(echoArg(G1), G1);
  assert.equal(echoArg("/tmp/vaults.json"), "/tmp/vaults.json");
  assert.equal(echoArg("--bogus"), "--bogus");
  // Overlong honest value still capped with its true length.
  assert.match(echoArg("x".repeat(5000)), /\(5000 chars\)$/);
});

test("registry got values: seed in contractId/merchant/network/name never echoed", () => {
  const reg = (entries) =>
    () => loadRegistry(write("reg.json", JSON.stringify(entries)));
  assertNoSeed(refusal(reg([{ contractId: SEED, agent: G1 }])), "contractId");
  assertNoSeed(refusal(reg(
    [{ contractId: C1, agent: G1, merchant: SEED }])), "merchant");
  assertNoSeed(refusal(reg(
    [{ contractId: C1, agent: G1, network: SEED }])), "network");
  assertNoSeed(refusal(reg([
    { contractId: C1, agent: G1, name: SEED },
    { contractId: C2, agent: G1, name: SEED },
  ])), "duplicate name");
  // Honest got values stay readable: a checksum-typo C id and a
  // wrong network label are exactly what the operator must see.
  assert.match(refusal(reg([{ contractId: "C" + "B".repeat(55), agent: G1 }])),
    new RegExp(`got "C${"B".repeat(55)}"`));
  assert.match(refusal(reg([{ contractId: C1, agent: G1, network: "mainnet" }])),
    /got "mainnet"/);
});

test("argv/env got values and unknown arguments: seed and password never echoed", () => {
  assertNoSeed(refusal(() => listenConfig({ PORT: SEED })), "PORT seed");
  assertNoSeed(refusal(() => listenConfig({ PORT: CRED })), "PORT cred");
  assertNoSeed(refusal(() => parseDashboardArgs(["--" + SEED], {})),
    "dashboard unknown");
  assertNoSeed(refusal(() => parseNotifyArgs(["--interval", SEED], {})),
    "notify interval");
  assertNoSeed(refusal(() => parseNotifyArgs(["--interval", CRED], {})),
    "notify interval cred");
  assertNoSeed(refusal(() => parseNotifyArgs(["--webhook-format", SEED], {})),
    "notify format");
  assertNoSeed(refusal(() => parseTtlArgs(["--threshold-ledgers", SEED], {})),
    "ttl threshold");
  assertNoSeed(refusal(() => parseReportArgs(["--format", SEED])),
    "report format");
  assertNoSeed(refusal(() => parseLintArgs(["--" + SEED])), "lint unknown");
  // Honest refusals byte-identical.
  assert.equal(refusal(() => listenConfig({ PORT: "abc" })),
    "PORT must be an integer in [1, 65535], got abc");
  assert.equal(refusal(() => parseNotifyArgs(["--interval", "abc"], {})),
    "--interval must be a positive integer, got abc");
  assert.equal(refusal(() => parseReportArgs(["--format", "xml"])),
    "--format must be json or csv, got xml");
});

test("fleet registry got value and JSON parse excerpts never carry the seed", () => {
  const fleet = write("fleet.json", JSON.stringify([{ contractId: SEED }]));
  assertNoSeed(refusal(() => fleetVaults(fleet)), "fleet contractId");
  for (const [label, fn] of [
    ["dashboard registry", (p) => loadRegistry(p)],
    ["ttl fleet", (p) => fleetVaults(p)],
  ]) {
    const bad = write("bad.json", SEED + " not json");
    const msg = refusal(() => fn(bad));
    assert.ok(!msg.includes(SEED.slice(0, 10)),
      `${label}: JSON excerpt leaked in ${msg}`);
    assert.match(msg, /is not valid JSON/, `${label}: ${msg}`);
  }
  const state = write("state.json", SEED + " not json");
  const msg = refusal(() => loadState(state));
  assert.ok(!msg.includes(SEED.slice(0, 10)),
    `notify state: JSON excerpt leaked in ${msg}`);
  assert.match(msg, /is unreadable/, msg);
});
