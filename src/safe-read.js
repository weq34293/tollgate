// Bounded, symlink-aware reads for JSON evidence/registry/state/
// policy files (2026-12-27 probes, the read half of safe-write.js):
// readFileSync follows symlinks, so a malicious checkout shipping
// demo/vaults.json (or demo/ itself) as a symlink made dashboard /
// ttl-keeper / notify / demos silently adopt an external file as the
// fleet registry or deployment evidence; a FIFO planted at a read
// path hung the process forever on open, /dev/zero behind a symlink
// likewise, and a 200 MB file was loaded whole (251 MB RSS) before
// any shape check ran.
//
// Classification, mirroring safe-write:
//  - Fixed in-repo paths (demo/*.json, the default registry):
//    parentMustNotBeSymlink — symlinked file AND parent refuse
//    named, the parent directory is fd-anchored on Linux so a
//    concurrent parent swap cannot redirect the open, and the
//    opened inode must still be the non-symlink file at the path.
//  - Operator-named paths (--registry, policy file arguments):
//    followSymlink — the operator named that file, same as `cat`,
//    and a synced/dotfiles symlink is honest usage. The regular-
//    file and size bounds still apply: naming a path is not consent
//    to hang on a FIFO/device or to load an unbounded file.
//  - Notify state: file symlink refused (its save replaces the
//    link, so following it on load would silently diverge), parent
//    symlink allowed (identity-pinned by notify itself).
// Refusals name the label only, never the path or file content;
// honest bytes are returned unchanged. ENOENT keeps its code so
// absent-means-default callers keep their exact behavior, and a
// directory keeps the honest EISDIR wording callers already wrap.
import { basename, dirname } from "node:path";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync,
  readSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

// Every JSON this reads is small by construction (demo evidence
// <8 KB, registry/policy bounded by contract caps, notify state by
// its seen-key caps); 16 MiB is orders of headroom, not a tight fit.
export const MAX_JSON_READ_BYTES = 16 * 1024 * 1024;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

const refuse = (label, what) => new Error(
  `refusing to read ${label}: ${what} is a symbolic link (symlink; ` +
  `a malicious checkout could substitute an external file); ` +
  `replace it with a regular file and re-run (nothing was read)`);

const isSymlink = (path) => {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
};

function readFdBounded(fd, label, maxBytes) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes)
      throw new Error(
        `refusing to read ${label}: file is too large ` +
        `(exceeds ${maxBytes} bytes); nothing was read`);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function readTextFileBounded(target, label, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_JSON_READ_BYTES;
  // String() coercion for non-string targets preserves whatever
  // their toString throws, exactly as readFileSync's path
  // conversion did (lstatSync alone would type-refuse instead).
  const path = target instanceof URL ? fileURLToPath(target)
    : typeof target === "string" ? target : String(target);
  // lstat first: preserves ENOENT/ENOTDIR codes; the syscall word
  // in Node's message is normalized lstat -> open so wrapped
  // honest-path errors stay byte-identical to the readFileSync era.
  let atPath;
  try { atPath = lstatSync(path); } catch (e) {
    if (e && typeof e.message === "string")
      e.message = e.message.replace(/^([A-Z]+: [^,]+, )lstat( )/, "$1open$2");
    throw e;
  }
  if (!opts.followSymlink && atPath.isSymbolicLink())
    throw refuse(label, "it");
  let dirFd = null;
  let openPath = path;
  try {
    if (opts.parentMustNotBeSymlink) {
      const parent = dirname(path);
      if (isSymlink(parent)) throw refuse(label, "its parent directory");
      // Anchor the parent like safe-write: on Linux open the child
      // relative to the anchored directory fd, so a parent swapped
      // after the check cannot redirect the read into another dir.
      try {
        dirFd = openSync(parent, constants.O_RDONLY);
        if (isSymlink(parent)) throw refuse(label, "its parent directory");
        const proc = `/proc/self/fd/${dirFd}`;
        if (existsSync(proc)) openPath = `${proc}/${basename(path)}`;
      } catch (e) {
        if (e.message?.startsWith("refusing to read")) throw e;
        // Directory-fd open refused (Windows): identity checks below
        // still run before any byte is returned.
        if (!["EPERM", "EACCES", "EISDIR"].includes(e.code)) throw e;
        dirFd = null;
      }
    }
    let fd;
    try {
      // O_NONBLOCK so a FIFO cannot hang the open; regular files
      // ignore it. O_NOFOLLOW (where it exists) seals the swap race
      // for non-follow reads; identity verification covers the rest.
      fd = openSync(openPath, constants.O_RDONLY | NONBLOCK |
        (opts.followSymlink ? 0 : NOFOLLOW));
    } catch (e) {
      if (e.code === "ELOOP") throw refuse(label, "it");
      throw e;
    }
    try {
      const st = fstatSync(fd);
      if (st.isDirectory())
        throw Object.assign(
          new Error("EISDIR: illegal operation on a directory, read"),
          { code: "EISDIR" });
      if (!st.isFile())
        throw new Error(
          `refusing to read ${label}: it is not a regular file ` +
          `(FIFO/device/socket reads can hang or stream unbounded); ` +
          `pass a regular JSON file (nothing was read)`);
      if (!opts.followSymlink) {
        const now = lstatSync(path);
        if (now.isSymbolicLink()) throw refuse(label, "it");
        if (now.dev !== st.dev || now.ino !== st.ino)
          throw new Error(
            `refusing to read ${label}: it changed identity while ` +
            `the read was being opened (a concurrent swap could ` +
            `substitute an external file); re-run (nothing was read)`);
        if (opts.parentMustNotBeSymlink &&
            isSymlink(dirname(path)))
          throw refuse(label, "its parent directory");
      }
      if (st.size > maxBytes)
        throw new Error(
          `refusing to read ${label}: file is too large ` +
          `(${st.size} bytes, exceeds ${maxBytes}); nothing was read`);
      return readFdBounded(fd, label, maxBytes);
    } finally { closeSync(fd); }
  } finally { if (dirFd !== null) closeSync(dirFd); }
}

// Operator stdin (lint `-`): a pipe by definition, so no regular-
// file check, but the same size bound — an unbounded stdin stream
// must not OOM the linter before the policy shape check.
export function readStdinBounded(label = "stdin", opts = {}) {
  return readFdBounded(0, label, opts.maxBytes ?? MAX_JSON_READ_BYTES);
}
