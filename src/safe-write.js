// Symlink-safe writes for fixed evidence/registry paths and the notify
// state tmp file (2026-12-27 probes): writeFileSync/appendFileSync
// follow symlinks, so a malicious checkout shipping
// demo/facilitator-evidence.json (or demo/ itself) as a symlink to
// ~/.bashrc gets that file overwritten with evidence JSON when the
// operator runs the demo, and a pre-planted symlink at notify's
// predictable `<state>.tmp-<pid>` overwrites its target with state
// JSON. The shell deploy scripts refuse the same shape
// (scripts-trust); this is the JS half, same caliber: refuse named, the
// target path is not echoed (label only), honest bytes unchanged.
//
// Layers, after the parent-directory TOCTOU probe (a concurrent
// process flipping demo/ between a real dir and a symlink to a victim
// dir got evidence written into the victim dir despite the lstat
// pre-check — the check and the open were not atomic for the parent):
//  1. lstat pre-check: named refusal, and demos preflight before any
//     secret is read or money moves.
//  2. Parent anchor: the parent directory is opened by fd and its
//     dev/ino identity recorded before and after; on Linux the target
//     is then opened relative to that anchor (/proc/self/fd/<fd>/…),
//     so a parent swapped after the anchor cannot redirect the open —
//     it lands in the directory that was checked, or refuses.
//  3. Deferred truncation + identity verification: the target is
//     opened WITHOUT O_TRUNC, then the opened fd's dev/ino must match
//     the non-symlink file currently at the path (and the parent path
//     must still resolve to the anchored directory) before anything
//     is truncated or written. This is what seals the target-swap
//     race where O_NOFOLLOW does not exist (Windows: the pre-check
//     alone left a swap window — a symlink swapped in after it was
//     followed). Once verified, writes go to the bound fd, so a later
//     swap cannot redirect content; the only residual anywhere is
//     namespace placement (the verified file being renamed away
//     mid-write), never overwriting a different file. On platforms
//     without /proc (macOS/Windows) the open itself is by path, but
//     step 3 still catches a swapped parent/target before any byte
//     or truncation lands; if opening a directory fd is refused
//     (Windows), the parent identity is compared by stat instead.
// parentMustNotBeSymlink is only for fixed in-repo paths:
// operator-chosen paths (CHECKPOINT_LOG, notify state) may
// legitimately sit under a symlinked parent (/tmp -> private/tmp on
// macOS), so only the file itself is checked there — the anchor then
// pins whichever real directory the parent resolved to at check time.
import { basename, dirname } from "node:path";
import {
  closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync,
  openSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

const toPath = (target) =>
  target instanceof URL ? fileURLToPath(target) : target;

const refuse = (label, what) => new Error(
  `refusing to write ${label}: ${what} is a symbolic link (symlink; ` +
  `a malicious checkout could redirect this write outside the repo); ` +
  `replace it with a regular file and re-run (nothing was written)`);

const refuseChanged = (label, what) => new Error(
  `refusing to write ${label}: ${what} changed identity while the ` +
  `write was being opened (a concurrent swap could redirect this ` +
  `write outside the checked directory); re-run (nothing was written)`);

const isSymlink = (path) => {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
};

const sameId = (a, b) => a.dev === b.dev && a.ino === b.ino;

// Preflight only: throws the named refusal, writes nothing. Demos call
// this before reading secrets/spending so a planted symlink fails the
// run up front instead of after the money has moved. Advisory: the
// write itself re-checks and anchors (see header), so a swap between
// preflight and write is still caught at write time.
export function assertWriteTargetNoFollow(target, label, opts = {}) {
  const path = toPath(target);
  if (opts.parentMustNotBeSymlink && isSymlink(dirname(path)))
    throw refuse(label, "its parent directory");
  if (isSymlink(path)) throw refuse(label, "it");
  // Return the parent directory identity so a later write can pin it
  // (opts.expectParentId): for operator-chosen paths whose parent may
  // legitimately be a symlink, a parent swapped between preflight and
  // write is otherwise indistinguishable from the legitimate link.
  try {
    const { dev, ino } = statSync(dirname(path));
    return { dev, ino };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Anchor the parent directory: returns { parent, parentId, via, close }
// where via(name) is the anchored path for a child name, or null when
// the platform gives no fd-relative path (then via falls back to the
// plain path and identity verification carries the guarantee).
function anchorParent(path, label, opts) {
  const parent = dirname(path);
  if (opts.parentMustNotBeSymlink && isSymlink(parent))
    throw refuse(label, "its parent directory");
  // Identity of the directory the parent path resolves to right now
  // (stat follows a legitimate parent symlink). ENOENT here is the
  // same failure the eventual open would report.
  const parentId = statSync(parent);
  if (opts.expectParentId && !sameId(parentId, opts.expectParentId))
    throw refuseChanged(label, "its parent directory");
  let dirFd = null;
  try {
    dirFd = openSync(parent, constants.O_RDONLY);
    if (!sameId(fstatSync(dirFd), parentId)) {
      closeSync(dirFd); dirFd = null;
      throw refuseChanged(label, "its parent directory");
    }
    // A parent swapped for a symlink between the check above and the
    // anchor open is caught here when symlinks are forbidden; when
    // allowed, the anchor pins the resolved directory either way.
    if (opts.parentMustNotBeSymlink && isSymlink(parent)) {
      closeSync(dirFd); dirFd = null;
      throw refuse(label, "its parent directory");
    }
  } catch (e) {
    if (dirFd !== null) { closeSync(dirFd); throw e; }
    if (e.message?.startsWith("refusing to write")) throw e;
    // Opening a directory fd can be refused (Windows). Degrade to
    // stat-identity comparison; the post-open verification below
    // still runs before any truncation or byte is written.
    if (!["EPERM", "EACCES", "EISDIR"].includes(e.code)) throw e;
  }
  const procBase = dirFd !== null && existsSync(`/proc/self/fd/${dirFd}`)
    ? `/proc/self/fd/${dirFd}` : null;
  return {
    parent, parentId,
    via: (name) => procBase !== null && name !== "." && name !== ".."
      ? `${procBase}/${name}` : null,
    close: () => { if (dirFd !== null) closeSync(dirFd); },
  };
}

// After opening the target fd (no truncation yet): the file at the
// path must be that same non-symlink inode, and the parent path must
// still resolve to the anchored directory. Anything else means a
// swap raced the open; refuse before writing a byte.
function verifyOpened(path, label, opts, anchor, fd) {
  if (opts.parentMustNotBeSymlink && isSymlink(anchor.parent))
    throw refuse(label, "its parent directory");
  let parentNow;
  try { parentNow = statSync(anchor.parent); }
  catch { throw refuseChanged(label, "its parent directory"); }
  if (!sameId(parentNow, anchor.parentId))
    throw refuseChanged(label, "its parent directory");
  let atPath;
  try { atPath = lstatSync(path); }
  catch { throw refuseChanged(label, "it"); }
  if (atPath.isSymbolicLink()) throw refuse(label, "it");
  if (!sameId(atPath, fstatSync(fd)))
    throw refuseChanged(label, "it");
}

function openAnchored(target, label, flags, opts) {
  const path = toPath(target);
  if (isSymlink(path)) throw refuse(label, "it");
  const anchor = anchorParent(path, label, opts);
  const trunc = (flags & constants.O_TRUNC) !== 0;
  try {
    let fd;
    try {
      fd = openSync(anchor.via(basename(path)) ?? path,
        (flags & ~constants.O_TRUNC) | NOFOLLOW, 0o666);
    } catch (e) {
      // Swapped for a symlink between pre-check and open.
      if (e.code === "ELOOP") throw refuse(label, "it");
      throw e;
    }
    try {
      verifyOpened(path, label, opts, anchor, fd);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
    // Verified: only now may the previous contents go away.
    if (trunc) ftruncateSync(fd, 0);
    return { fd, anchor };
  } catch (e) {
    anchor.close();
    throw e;
  }
}

function writeAll({ fd, anchor }, data) {
  try { writeFileSync(fd, data); }
  finally { closeSync(fd); anchor.close(); }
}

// writeFileSync equivalent that never follows a symlinked target and
// never lands in a swapped-in parent directory.
export function writeFileNoFollow(target, data, label, opts = {}) {
  writeAll(openAnchored(target, label,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, opts), data);
}

// appendFileSync equivalent, same guarantees.
export function appendFileNoFollow(target, data, label, opts = {}) {
  writeAll(openAnchored(target, label,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, opts), data);
}

// Create-new write for predictable tmp names: O_EXCL fails on any
// existing path, symlink included (even dangling), so a pre-planted
// tmp symlink is never written through. A stale tmp left by a crashed
// run (pid reuse) or the planted link itself is unlinked — unlink
// removes the link, never its target, and goes through the parent
// anchor so it cannot remove a namesake in a swapped-in directory —
// and creation retried once; if something re-plants in between,
// O_EXCL fails again and we refuse named instead of following it.
export function writeNewFileNoFollow(target, data, label, opts = {}) {
  const path = toPath(target);
  const anchor = anchorParent(path, label, opts);
  try {
    for (let attempt = 0; ; attempt++) {
      let fd;
      try {
        fd = openSync(anchor.via(basename(path)) ?? path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
            NOFOLLOW, 0o666);
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        if (attempt >= 1)
          throw new Error(
            `refusing to write ${label}: the tmp path keeps reappearing ` +
            `as an existing file; remove it explicitly and re-run ` +
            `(nothing was written)`);
        unlinkSync(anchor.via(basename(path)) ?? path);
        continue;
      }
      try {
        verifyOpened(path, label, {}, anchor, fd);
      } catch (e) {
        closeSync(fd);
        throw e;
      }
      try { writeFileSync(fd, data); } finally { closeSync(fd); }
      return;
    }
  } finally { anchor.close(); }
}

// Rename within one directory (notify state tmp -> state) anchored
// the same way: both names resolve inside the anchored parent on
// Linux, so a parent swapped after the tmp write cannot make the
// rename execute in (and overwrite a namesake in) another directory.
// Elsewhere the parent identity is verified immediately before the
// rename and the landed identity after it; a swap in the remaining
// instant can at worst move a namesake within the swapped directory,
// which the post-check then refuses named.
export function renameAnchoredSync(from, to, label, opts = {}) {
  const fromPath = toPath(from), toPathStr = toPath(to);
  const anchor = anchorParent(fromPath, label, opts);
  try {
    if (dirname(toPathStr) !== anchor.parent)
      throw new Error(
        `refusing to write ${label}: rename target is not in the ` +
        `same directory (nothing was written)`);
    const tmpId = lstatSync(fromPath);
    if (tmpId.isSymbolicLink()) throw refuse(label, "its tmp file");
    const viaFrom = anchor.via(basename(fromPath));
    const viaTo = anchor.via(basename(toPathStr));
    if (viaFrom === null || viaTo === null) {
      // No fd-relative rename: re-verify the parent still resolves
      // to the anchored directory right before renaming by path.
      let parentNow;
      try { parentNow = statSync(anchor.parent); }
      catch { throw refuseChanged(label, "its parent directory"); }
      if (!sameId(parentNow, anchor.parentId))
        throw refuseChanged(label, "its parent directory");
    }
    renameSync(viaFrom ?? fromPath, viaTo ?? toPathStr);
    const landed = lstatSync(toPathStr);
    if (landed.isSymbolicLink() || !sameId(landed, tmpId))
      throw refuseChanged(label, "it");
  } finally { anchor.close(); }
}
