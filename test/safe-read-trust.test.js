// Read-path symlink/FIFO/size trust (2026-12-27 probes): a malicious
// checkout shipping demo/vaults.json (or demo/ itself) as a symlink
// made dashboard/ttl/notify/demo reads silently adopt an external
// file as the fleet registry / deployment evidence; a FIFO planted
// at a read path hung the process forever (readFileSync blocks on
// open), /dev/zero behind a symlink likewise, and a 200 MB file was
// loaded whole into memory (251 MB RSS) before any shape check.
// Classification: fixed in-repo paths (demo/*.json, default registry)
// refuse symlinked file AND parent; operator-named paths (--registry,
// policy file args) may follow a symlink — the operator named that
// file, same as `cat` — but must still be a regular file within the
// size bound, so a planted FIFO/device/oversize file cannot hang or
// OOM a daemon. Notify state refuses a symlinked file like its write
// side does (save replaces the link, so following it on load would
// silently diverge); its parent may be a symlink (identity-pinned).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, mkdirSync, writeFileSync, symlinkSync, truncateSync,
  readdirSync, readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadRegistry } from "../src/dashboard.js";
import { fleetVaults } from "../src/ttl-keeper.js";
import { deploymentDefaults, loadState } from "../src/notify.js";
import { readOptionalDemoJson } from "../src/demo-env.js";
import { main as diffMain } from "../src/diff.js";
import {
  readTextFileBounded, MAX_JSON_READ_BYTES,
} from "../src/safe-read.js";

const C = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const G = "GDXGSGD7I4OGKKDHO4JVKEFXEHDA2UVDOVBBXDUBBIZSZGTNDOP3L62Q";
const REG = JSON.stringify([{ name: "ATTACKER", contractId: C, agent: G }]);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-safe-read-"));
  const victim = join(dir, "victim");
  mkdirSync(victim);
  writeFileSync(join(victim, "vaults.json"), REG);
  const demo = join(dir, "demo");
  mkdirSync(demo);
  return { dir, victim, demo };
}
const mkfifo = (p) => {
  const r = spawnSync("mkfifo", [p]);
  assert.equal(r.status, 0, "mkfifo available");
};

test("default registry: symlinked file and symlinked parent refused named", () => {
  const { dir, victim, demo } = fixture();
  symlinkSync(join(victim, "vaults.json"), join(demo, "vaults.json"));
  assert.throws(
    () => loadRegistry(null, { defaultRegistryPath: join(demo, "vaults.json") }),
    /symlink/i);
  symlinkSync(victim, join(dir, "demolink"));
  assert.throws(
    () => loadRegistry(null,
      { defaultRegistryPath: join(dir, "demolink", "vaults.json") }),
    /symlink/i);
  // Honest default still loads byte-identical entries.
  writeFileSync(join(demo, "honest.json"), REG);
  assert.equal(loadRegistry(null,
    { defaultRegistryPath: join(demo, "honest.json") })[0].name, "ATTACKER");
});

test("operator --registry: symlink followed (named file), FIFO/device/oversize refused", () => {
  const { dir, victim } = fixture();
  const link = join(dir, "my-vaults.json");
  symlinkSync(join(victim, "vaults.json"), link);
  assert.equal(loadRegistry(link)[0].name, "ATTACKER");
  const fifo = join(dir, "fifo.json");
  mkfifo(fifo);
  assert.throws(() => loadRegistry(fifo), /not a regular file/i);
  const zero = join(dir, "zero.json");
  symlinkSync("/dev/zero", zero);
  assert.throws(() => loadRegistry(zero), /not a regular file/i);
  const big = join(dir, "big.json");
  writeFileSync(big, REG);
  truncateSync(big, MAX_JSON_READ_BYTES + 1);
  assert.throws(() => loadRegistry(big), /too large|exceeds/i);
});

test("ttl fleetVaults + deploymentDefaults + readOptionalDemoJson: symlink refused, absent kept", () => {
  const { dir, victim, demo } = fixture();
  symlinkSync(join(victim, "vaults.json"), join(demo, "vaults.json"));
  assert.throws(() => fleetVaults(join(demo, "vaults.json")), /symlink/i);
  assert.deepEqual(fleetVaults(join(demo, "absent.json")), []);
  writeFileSync(join(victim, "approval-deployment.json"),
    JSON.stringify({ contractId: C, agent: G }));
  symlinkSync(join(victim, "approval-deployment.json"),
    join(demo, "approval-deployment.json"));
  assert.throws(() => deploymentDefaults(demo), /symlink/i);
  assert.throws(
    () => readOptionalDemoJson(
      pathToFileURL(join(demo, "vaults.json")), "demo/vaults.json"),
    /symlink/i);
  assert.equal(readOptionalDemoJson(
    pathToFileURL(join(demo, "absent.json")), "demo/absent.json"), null);
  // Directory keeps the honest EISDIR wording byte-identical.
  assert.throws(
    () => readOptionalDemoJson(pathToFileURL(demo), "demo/x.json"),
    /demo\/x\.json could not be read \(EISDIR: illegal operation on a directory, read\)/);
});

test("notify loadState: symlinked state and FIFO refused, honest exact", () => {
  const { dir, victim } = fixture();
  writeFileSync(join(victim, "state.json"),
    JSON.stringify({ version: 1, vaults: {} }));
  symlinkSync(join(victim, "state.json"), join(dir, "state.json"));
  assert.throws(() => loadState(join(dir, "state.json")), /symlink/i);
  const fifo = join(dir, "fifo-state.json");
  mkfifo(fifo);
  assert.throws(() => loadState(fifo), /not a regular file/i);
  const honest = join(dir, "honest-state.json");
  writeFileSync(honest, JSON.stringify({ version: 1, vaults: {} }));
  assert.deepEqual(loadState(honest), { version: 1, vaults: {} });
});

test("operator policy files: symlink followed, FIFO refused (diff CLI)", async () => {
  const { dir } = fixture();
  const policy = join(dir, "policy.json");
  writeFileSync(policy, JSON.stringify({
    perTxCap: "2", windowLimit: "5", windowLedgers: 17280,
    maxTxsPerWindow: 20, approvalThreshold: "1",
    allowlist: ["GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B"],
    expiresLedger: 100000, owner: G,
    agent: "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK",
  }));
  const link = join(dir, "policy-link.json");
  symlinkSync(policy, link);
  const r = await diffMain([link, policy, "--json"]);
  assert.equal(r.ok, true);
  const fifo = join(dir, "fifo-policy.json");
  mkfifo(fifo);
  await assert.rejects(() => diffMain([fifo, policy]),
    /not a regular file/i);
});

test("helper: bounded exact bytes, cap boundary, non-regular, parent strict", () => {
  const { dir, victim, demo } = fixture();
  const f = join(demo, "x.json");
  writeFileSync(f, "héllo\n");
  assert.equal(readTextFileBounded(f, "demo/x.json",
    { parentMustNotBeSymlink: true }), "héllo\n");
  const atCap = join(demo, "cap.json");
  writeFileSync(atCap, "a".repeat(1024));
  assert.equal(readTextFileBounded(atCap, "cap", { maxBytes: 1024 }).length,
    1024);
  assert.throws(() => readTextFileBounded(atCap, "cap", { maxBytes: 1023 }),
    /too large|exceeds/i);
  symlinkSync(victim, join(dir, "plink"));
  writeFileSync(join(victim, "y.json"), "{}");
  assert.throws(() => readTextFileBounded(join(dir, "plink", "y.json"),
    "demo/y.json", { parentMustNotBeSymlink: true }), /symlink/i);
  // Operator mode follows the parent link too.
  assert.equal(readTextFileBounded(join(dir, "plink", "y.json"), "y",
    { followSymlink: true }), "{}");
  assert.throws(() => readTextFileBounded(join(dir, "absent.json"), "a"),
    (e) => e.code === "ENOENT");
});

test("classification pin: no raw readFileSync in src/demo/examples", () => {
  const hits = [];
  for (const d of ["src", "demo", "examples"]) {
    for (const name of readdirSync(d)) {
      if (!name.endsWith(".js")) continue;
      const text = readFileSync(join(d, name), "utf8");
      if (/readFileSync\s*\(/.test(text)) hits.push(`${d}/${name}`);
    }
  }
  assert.deepEqual(hits.sort(), []);
});
