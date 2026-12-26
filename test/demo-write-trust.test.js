// demo/*.js evidence/registry writes + notify state tmp + CHECKPOINT_LOG
// append followed symlinks (2026-12-27 probe): a malicious checkout that
// ships demo/facilitator-evidence.json (or demo/ itself) as a symlink to
// ~/.bashrc gets it overwritten with evidence JSON when the operator runs
// the demo; a pre-planted symlink at notify's predictable
// `<state>.tmp-<pid>` overwrites its target with state JSON and the rename
// then leaves the state path itself a symlink to the victim. The shell
// deploy scripts were sealed last round; this is the JS half, same
// caliber: refuse named, value not echoed, honest bytes unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  appendFileNoFollow, assertWriteTargetNoFollow,
  writeFileNoFollow, writeNewFileNoFollow,
} from "../src/safe-write.js";
import { saveState } from "../src/notify.js";

const dir = () => mkdtempSync(join(tmpdir(), "tg-write-"));
const victim = (d, name = "victim") => {
  const p = join(d, name);
  writeFileSync(p, "victim-original\n");
  return p;
};

test("writeFileNoFollow refuses a symlinked evidence file, victim intact", () => {
  const d = dir(), v = victim(d), target = join(d, "evidence.json");
  symlinkSync(v, target);
  assert.throws(() => writeFileNoFollow(target, '{"x":1}\n', "demo/evidence.json"),
    /demo\/evidence\.json.*symbolic link/);
  assert.equal(readFileSync(v, "utf8"), "victim-original\n");
});

test("writeFileNoFollow refuses a symlinked parent dir when asked", () => {
  const d = dir(), real = join(d, "real"), link = join(d, "demo");
  mkdirSync(real); symlinkSync(real, link);
  assert.throws(
    () => writeFileNoFollow(join(link, "evidence.json"), "x\n",
      "demo/evidence.json", { parentMustNotBeSymlink: true }),
    /demo\/evidence\.json.*parent directory is a symbolic link/);
  assert.equal(existsSync(join(real, "evidence.json")), false);
  // Without the parent check (operator-chosen paths like CHECKPOINT_LOG,
  // whose parent may legitimately be /tmp -> private/tmp) it writes.
  writeFileNoFollow(join(link, "evidence.json"), "x\n", "log");
  assert.equal(readFileSync(join(real, "evidence.json"), "utf8"), "x\n");
});

test("writeFileNoFollow honest path: create + truncate byte-identical, URL target", () => {
  const d = dir(), target = join(d, "evidence.json");
  writeFileNoFollow(pathToFileURL(target), '{"a":1}\n', "demo/evidence.json");
  assert.equal(readFileSync(target, "utf8"), '{"a":1}\n');
  writeFileSync(target, "longer previous contents here\n");
  writeFileNoFollow(target, "short\n", "demo/evidence.json");
  assert.equal(readFileSync(target, "utf8"), "short\n");
  assert.equal(lstatSync(target).isSymbolicLink(), false);
});

test("appendFileNoFollow refuses symlinked CHECKPOINT_LOG, appends honestly", () => {
  const d = dir(), v = victim(d), target = join(d, "checkpoint.log");
  symlinkSync(v, target);
  assert.throws(() => appendFileNoFollow(target, "- line\n", "CHECKPOINT_LOG"),
    /CHECKPOINT_LOG.*symbolic link/);
  assert.equal(readFileSync(v, "utf8"), "victim-original\n");
  const honest = join(d, "honest.log");
  appendFileNoFollow(honest, "- one\n", "CHECKPOINT_LOG");
  appendFileNoFollow(honest, "- two\n", "CHECKPOINT_LOG");
  assert.equal(readFileSync(honest, "utf8"), "- one\n- two\n");
});

test("assertWriteTargetNoFollow preflights without writing or echoing the path", () => {
  const d = dir(), v = victim(d), target = join(d, "vaults.json");
  symlinkSync(v, target);
  assert.throws(() => assertWriteTargetNoFollow(target, "demo/vaults.json",
    { parentMustNotBeSymlink: true }),
    (e) => /demo\/vaults\.json.*symbolic link/.test(e.message)
      && !e.message.includes(d));
  assertWriteTargetNoFollow(join(d, "fresh.json"), "demo/fresh.json",
    { parentMustNotBeSymlink: true }); // absent target is fine
  assert.equal(existsSync(join(d, "fresh.json")), false);
});

test("writeNewFileNoFollow never writes through a pre-planted tmp symlink", () => {
  const d = dir(), v = victim(d), tmp = join(d, "state.json.tmp-123");
  symlinkSync(v, tmp);
  writeNewFileNoFollow(tmp, '{"version":1}\n', "notify state tmp");
  assert.equal(readFileSync(v, "utf8"), "victim-original\n");
  assert.equal(readFileSync(tmp, "utf8"), '{"version":1}\n');
  assert.equal(lstatSync(tmp).isSymbolicLink(), false);
  // Stale regular tmp from a crashed run (pid reuse) is replaced, not fatal.
  writeNewFileNoFollow(tmp, '{"version":1,"again":true}\n', "notify state tmp");
  assert.equal(readFileSync(tmp, "utf8"), '{"version":1,"again":true}\n');
});

test("notify saveState: pre-planted tmp symlink cannot overwrite its target", () => {
  const d = dir(), v = victim(d), statePath = join(d, "state.json");
  symlinkSync(v, `${statePath}.tmp-${process.pid}`);
  saveState(statePath, { version: 1, vaults: {} });
  assert.equal(readFileSync(v, "utf8"), "victim-original\n");
  assert.equal(lstatSync(statePath).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")),
    { version: 1, vaults: {} });
});

// Classification pin: every raw write site in demo/ + src/ is accounted
// for. demo evidence/registry/checkpoint and notify tmp go through
// safe-write; the sole remaining raw writeFileSync is report.js --out,
// an explicit one-shot operator-chosen destination (shell `>` caliber:
// --out /dev/stdout must keep working), documented at the call site.
// A new raw write site fails here until it is classified.
test("raw write sites in demo/ and src/ are exactly the classified set", () => {
  const hits = [];
  for (const sub of ["demo", "src"])
    for (const f of readdirSync(sub).filter((f) => f.endsWith(".js"))) {
      const text = readFileSync(join(sub, f), "utf8");
      if (/\b(writeFileSync|appendFileSync|createWriteStream)\s*\(/.test(text))
        hits.push(`${sub}/${f}`);
    }
  assert.deepEqual(hits.sort(), ["src/report.js", "src/safe-write.js"]);
  for (const f of ["approval-demo.js", "native-x402-demo.js",
                   "fleet-native-demo.js", "facilitator-demo.js"])
    assert.match(readFileSync(join("demo", f), "utf8"),
      /from "\.\.\/src\/safe-write\.js"/, f);
});
