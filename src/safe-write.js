// Symlink-safe writes for fixed evidence/registry paths and the notify
// state tmp file (2026-12-27 probe): writeFileSync/appendFileSync follow
// symlinks, so a malicious checkout shipping demo/facilitator-evidence.json
// (or demo/ itself) as a symlink to ~/.bashrc gets that file overwritten
// with evidence JSON when the operator runs the demo, and a pre-planted
// symlink at notify's predictable `<state>.tmp-<pid>` overwrites its
// target with state JSON. The shell deploy scripts refuse the same shape
// (scripts-trust); this is the JS half, same caliber: refuse named, the
// target path is not echoed (label only), honest bytes unchanged.
//
// Two layers: an lstat pre-check gives the named refusal (and lets demos
// preflight before any secret is read or money moves), and O_NOFOLLOW on
// the open makes the target-file check atomic — a symlink swapped in
// after the pre-check fails ELOOP instead of being followed. The parent
// directory check has no atomic equivalent here, so a parent swapped
// mid-run remains a residual (same as the shell scripts). Where
// O_NOFOLLOW does not exist (Windows) the pre-check still applies and
// the swap race is the residual. parentMustNotBeSymlink is only for
// fixed in-repo paths: operator-chosen paths (CHECKPOINT_LOG, notify
// state) may legitimately sit under a symlinked parent (/tmp ->
// private/tmp on macOS), so only the file itself is checked there.
import {
  closeSync, constants, lstatSync, openSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const toPath = (target) =>
  target instanceof URL ? fileURLToPath(target) : target;

const refuse = (label, what) => new Error(
  `refusing to write ${label}: ${what} is a symbolic link ` +
  `(a malicious checkout could redirect this write outside the repo); ` +
  `replace it with a regular file and re-run (nothing was written)`);

const isSymlink = (path) => {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
};

// Preflight only: throws the named refusal, writes nothing. Demos call
// this before reading secrets/spending so a planted symlink fails the
// run up front instead of after the money has moved.
export function assertWriteTargetNoFollow(target, label, opts = {}) {
  const path = toPath(target);
  if (opts.parentMustNotBeSymlink && isSymlink(dirname(path)))
    throw refuse(label, "its parent directory");
  if (isSymlink(path)) throw refuse(label, "it");
}

function openNoFollow(target, label, flags, opts) {
  assertWriteTargetNoFollow(target, label, opts);
  try {
    return openSync(toPath(target), flags | NOFOLLOW, 0o666);
  } catch (e) {
    // Swapped for a symlink between pre-check and open.
    if (e.code === "ELOOP") throw refuse(label, "it");
    throw e;
  }
}

function writeAll(fd, data) {
  try { writeFileSync(fd, data); } finally { closeSync(fd); }
}

// writeFileSync equivalent that never follows a symlinked target.
export function writeFileNoFollow(target, data, label, opts = {}) {
  writeAll(openNoFollow(target, label,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, opts), data);
}

// appendFileSync equivalent that never follows a symlinked target.
export function appendFileNoFollow(target, data, label, opts = {}) {
  writeAll(openNoFollow(target, label,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, opts), data);
}

// Create-new write for predictable tmp names: O_EXCL fails on any
// existing path, symlink included (even dangling), so a pre-planted
// tmp symlink is never written through. A stale tmp left by a crashed
// run (pid reuse) or the planted link itself is unlinked — unlink
// removes the link, never its target — and creation retried once; if
// something re-plants in between, O_EXCL fails again and we refuse
// named instead of following it.
export function writeNewFileNoFollow(target, data, label) {
  const path = toPath(target);
  for (let attempt = 0; ; attempt++) {
    try {
      writeAll(openSync(path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        0o666), data);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (attempt >= 1)
        throw new Error(
          `refusing to write ${label}: the tmp path keeps reappearing ` +
          `as an existing file; remove it explicitly and re-run ` +
          `(nothing was written)`);
      unlinkSync(path);
    }
  }
}
