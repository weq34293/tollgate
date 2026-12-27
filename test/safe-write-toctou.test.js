// Parent-directory symlink TOCTOU + Windows O_NOFOLLOW absence
// (2026-12-27 probe): the lstat pre-check and the open were not atomic
// for the parent directory, so a concurrent process flipping demo/
// between a real dir and a symlink to a victim dir got evidence writes
// landed in the victim dir (proven in /tmp: written through at writer
// iteration 156). deploy-fleet.sh's inline registry write did not even
// check the parent statically, and notify's rename executed in
// whichever directory the parent path resolved to at rename time.
// Fix caliber: anchor the parent directory by fd + dev/ino identity,
// open the target relative to that anchor where the platform allows
// (/proc/self/fd on Linux), defer truncation until the opened fd is
// verified to be the file currently at the path (this is also what
// seals the target-swap race where O_NOFOLLOW does not exist, e.g.
// Windows), refuse named on any identity change. Honest bytes
// unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileNoFollow } from "../src/safe-write.js";
import { saveState } from "../src/notify.js";

// Flip work/demo between a real directory and a symlink to victim/
// from a child process, the proven probe shape. Returns stop().
function flipper(work, victim) {
  const script =
    `cd ${JSON.stringify(work)}; while :; do ` +
    `mv demo demo.real 2>/dev/null; ` +
    `ln -s ${JSON.stringify(victim)} demo 2>/dev/null; ` +
    `rm demo 2>/dev/null; mv demo.real demo 2>/dev/null; done`;
  const child = spawn("bash", ["-c", script], { stdio: "ignore" });
  return () => { child.kill("SIGKILL"); };
}

function fixture() {
  const d = mkdtempSync(join(tmpdir(), "tg-toctou-"));
  const work = join(d, "work"), victim = join(d, "victim");
  mkdirSync(join(work, "demo"), { recursive: true });
  mkdirSync(victim);
  return { d, work, victim };
}

test("parent-dir swap race never writes evidence into the victim dir", () => {
  const { work, victim } = fixture();
  writeFileSync(join(victim, "evidence.json"), "victim-original\n");
  writeFileSync(join(work, "demo", "evidence.json"), "honest\n");
  const stop = flipper(work, victim);
  let ok = 0, refused = 0;
  try {
    const deadline = Date.now() + 3000;
    for (let i = 0; Date.now() < deadline && i < 50000; i++) {
      try {
        writeFileNoFollow(join(work, "demo", "evidence.json"), "PAYLOAD\n",
          "demo/evidence.json", { parentMustNotBeSymlink: true });
        ok++;
      } catch (e) {
        // Named refusal, or ENOENT in the instant the flipper has
        // demo/ renamed away — never a silent write elsewhere.
        assert.ok(e.code === "ENOENT" ||
          /symbolic link|changed|refusing/.test(e.message),
          `only named refusals, got: ${e.message}`);
        refused++;
      }
      if (i % 25 === 0)
        assert.equal(readFileSync(join(victim, "evidence.json"), "utf8"),
          "victim-original\n", `victim overwritten at iteration ${i}`);
    }
  } finally { stop(); }
  assert.equal(readFileSync(join(victim, "evidence.json"), "utf8"),
    "victim-original\n");
  assert.ok(ok > 0, "honest writes still land during the flip");
});

test("notify saveState parent-swap race never hijacks the victim state", () => {
  const { work, victim } = fixture();
  writeFileSync(join(victim, "state.json"), "victim-original\n");
  writeFileSync(join(victim, "victim2"), "victim2-original\n");
  symlinkSync(join(victim, "victim2"),
    join(victim, `state.json.tmp-${process.pid}`));
  // Daemon startup: first save pins the honest parent identity; every
  // later save must land in that same directory or refuse named.
  saveState(join(work, "demo", "state.json"), { version: 1, vaults: {} });
  const stop = flipper(work, victim);
  try {
    const deadline = Date.now() + 3000;
    for (let i = 0; Date.now() < deadline && i < 2000; i++) {
      try { saveState(join(work, "demo", "state.json"),
        { version: 1, vaults: {} }); }
      catch { /* named refusal / transient ENOENT under flip is fine */ }
      if (i % 10 === 0) {
        assert.equal(readFileSync(join(victim, "state.json"), "utf8"),
          "victim-original\n", `victim state hijacked at iteration ${i}`);
        assert.equal(readFileSync(join(victim, "victim2"), "utf8"),
          "victim2-original\n");
        assert.equal(lstatSync(join(victim, "state.json"))
          .isSymbolicLink(), false);
      }
    }
  } finally { stop(); }
  assert.equal(readFileSync(join(victim, "state.json"), "utf8"),
    "victim-original\n");
  assert.equal(readFileSync(join(victim, "victim2"), "utf8"),
    "victim2-original\n");
});

test("saveState replaces a symlinked state path itself, victim intact", () => {
  const d = mkdtempSync(join(tmpdir(), "tg-toctou-"));
  const victim = join(d, "victim"), statePath = join(d, "state.json");
  writeFileSync(victim, "victim-original\n");
  symlinkSync(victim, statePath);
  saveState(statePath, { version: 1, vaults: {} });
  assert.equal(readFileSync(victim, "utf8"), "victim-original\n");
  assert.equal(lstatSync(statePath).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")),
    { version: 1, vaults: {} });
});

test("anchored write: honest errors preserved (missing parent, dir target)", () => {
  const d = mkdtempSync(join(tmpdir(), "tg-toctou-"));
  assert.throws(
    () => writeFileNoFollow(join(d, "nope", "evidence.json"), "x\n",
      "demo/evidence.json", { parentMustNotBeSymlink: true }),
    (e) => e.code === "ENOENT");
  assert.throws(
    () => writeFileNoFollow(d, "x\n", "demo/evidence.json"),
    (e) => ["EISDIR", "ELOOP", "EPERM"].includes(e.code));
  // Operator path under a legitimately symlinked parent still writes
  // through to the real directory (no parentMustNotBeSymlink).
  const real = join(d, "real"), link = join(d, "link");
  mkdirSync(real); symlinkSync(real, link);
  writeFileNoFollow(join(link, "log.txt"), "x\n", "log");
  assert.equal(readFileSync(join(real, "log.txt"), "utf8"), "x\n");
  assert.equal(existsSync(join(real, "log.txt")), true);
});

// Classification pin, script half: the two shell evidence/registry
// writes go through src/safe-write.js (anchored), not a bare
// writeFileSync after a file-only lstat (fleet: parent demo/ symlink
// wrote the registry outside the repo, proven) or a shell `cat >`
// after a non-atomic [ -L ] check (deploy-testnet).
test("deploy scripts write evidence/registry through safe-write only", () => {
  const fleet = readFileSync("scripts/deploy-fleet.sh", "utf8");
  assert.match(fleet, /from "\.\/src\/safe-write\.js"/);
  assert.match(fleet, /writeFileNoFollow\("demo\/vaults\.json"/);
  assert.match(fleet, /writeFileNoFollow\("demo\/usdc-demo\.json"/);
  assert.ok(!/\bwriteFileSync\s*\(/.test(fleet),
    "fleet must not bare-writeFileSync the registry");
  const testnet = readFileSync("scripts/deploy-testnet.sh", "utf8");
  assert.match(testnet, /src\/safe-write\.js/);
  assert.ok(!/cat > demo\//.test(testnet),
    "deploy-testnet must not shell-redirect evidence");
  // Anchored-rename wiring: notify must not bare-rename the state tmp.
  const notify = readFileSync("src/notify.js", "utf8");
  assert.ok(!/\brenameSync\s*\(/.test(notify),
    "notify state rename must go through the anchored helper");
});

test("notify pinned parent: permanent parent swap refuses named", () => {
  const { work, victim } = fixture();
  writeFileSync(join(victim, "state.json"), "victim-original\n");
  const statePath = join(work, "demo", "state.json");
  saveState(statePath, { version: 1, vaults: {} }); // pins honest parent
  renameSync(join(work, "demo"), join(work, "demo.real"));
  symlinkSync(victim, join(work, "demo"));
  assert.throws(() => saveState(statePath, { version: 1, vaults: {} }),
    /parent directory changed identity/);
  assert.equal(readFileSync(join(victim, "state.json"), "utf8"),
    "victim-original\n");
});
