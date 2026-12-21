// The published package must be self-contained: everything the
// shipped README/docs reference, every package.json script target,
// and every default path src/ resolves relative to itself must be
// inside the npm tarball, not only in a git clone. Before this,
// "files": ["src"] shipped 32 files: the README's docs/ADOPTION.md,
// docs/COMPARISON.md, docs/NATIVE-X402.md, SECURITY.md and dashboard
// screenshot links were dead in the package, `npm run scenarios` /
// `quickstart` / `verify-live` died MODULE_NOT_FOUND from an
// unpacked tarball, `node src/lint.js examples/policy.json` ENOENT'd,
// and bare dashboard/report/notify/ttl-keeper defaulted to a
// demo/vaults.json that was not shipped. The curated exports/bin
// resolved fine — the breakage was everything around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function tarballFiles() {
  const r = spawnSync("npm", ["pack", "--dry-run", "--json"],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, `npm pack --dry-run failed: ${r.stderr}`);
  const [pack] = JSON.parse(r.stdout);
  return pack;
}

test("npm tarball contains everything the package references", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pack = tarballFiles();
  const shipped = new Set(pack.files.map((f) => f.path));
  const missing = [];
  const need = (p, why) => {
    const rel = normalize(p).replace(/^\.\//, "");
    if (!shipped.has(rel)) missing.push(`${rel} (${why})`);
  };

  // Entry points: main/types/bin and every exports target; the
  // ./src/* wildcard promises every src file, so check them all.
  need(pkg.main, "main");
  need(pkg.types, "types");
  for (const [name, target] of Object.entries(pkg.bin ?? {}))
    need(target, `bin ${name}`);
  for (const [key, entry] of Object.entries(pkg.exports ?? {})) {
    const targets = typeof entry === "string" ? [entry]
      : Object.values(entry);
    for (const t of targets)
      if (!t.includes("*")) need(t, `exports ${key}`);
  }
  for (const f of readdirSync(join(ROOT, "src")))
    need(`src/${f}`, "exports ./src/*");

  // Script targets: `node demo/verify-live.js`, `bash scripts/...`,
  // `node --test test/*.test.js` (glob -> its directory must ship).
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    const m = cmd.match(/(?:node|bash)\s+(?:--test\s+)?(\S+)/);
    if (!m) continue;
    if (m[1].includes("*")) {
      const dir = m[1].split("*")[0].replace(/\/$/, "");
      if (![...shipped].some((p) => p.startsWith(dir + "/")))
        missing.push(`${m[1]} (script ${name})`);
    } else need(m[1], `script ${name}`);
  }

  // Default paths src/ resolves relative to itself (the operate
  // tools' ../demo/vaults.json registry default).
  for (const f of readdirSync(join(ROOT, "src"))) {
    if (!f.endsWith(".js")) continue;
    const text = readFileSync(join(ROOT, "src", f), "utf8");
    for (const m of text.matchAll(/["'`](\.\.\/[^"'`]+)["'`]/g)) {
      if (m[1].includes("${")) {
        // Template default (notify's ../demo/${name}): the static
        // directory prefix must ship.
        const dir = normalize(join("src", m[1].split("${")[0]));
        if (![...shipped].some((p) => p.startsWith(dir)))
          missing.push(`${dir}* (src/${f} default path)`);
      } else need(normalize(join("src", m[1])), `src/${f} default path`);
    }
  }

  // Relative references in the shipped docs: markdown links plus
  // plain repo-path tokens (commands like
  // `node src/lint.js examples/policy.json`, the demo video path).
  // Only paths that exist in the repo are obligations.
  const mdFiles = ["README.md", "SECURITY.md",
    ...readdirSync(join(ROOT, "docs"))
      .filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
  for (const md of mdFiles) {
    const text = readFileSync(join(ROOT, md), "utf8");
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const url = m[1];
      if (/^(https?:|mailto:|#)/.test(url)) continue;
      need(join(dirname(md), url.split("#")[0]), `${md} link`);
    }
    for (const m of text.matchAll(
      /(?<![\w/.-])((?:docs|demo|examples|scripts|contracts|src)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g)) {
      const p = m[1].replace(/\.$/, "");
      if (existsSync(join(ROOT, p))) need(p, `${md} reference`);
    }
  }

  assert.deepEqual([...new Set(missing)].sort(), [],
    "referenced files missing from the npm tarball");

  // Provenance: without a repository field npm cannot link the
  // package back to its source (or rewrite README links).
  assert.match(pkg.repository?.url ?? "",
    /github\.com\/weq34293\/tollgate/,
    "package.json must declare the GitHub repository");

  // Completeness must not become bloat or leakage: build output,
  // dependencies and env files never ship, and the whole tarball
  // stays a sane size (contracts/target alone is gigabytes).
  for (const p of shipped) {
    assert.ok(!p.includes("node_modules/"), `ships deps: ${p}`);
    assert.ok(!/(^|\/)target\//.test(p), `ships build output: ${p}`);
    assert.ok(!/(^|\/)\.env/.test(p), `ships env file: ${p}`);
  }
  assert.ok(pack.unpackedSize < 5 * 1024 * 1024,
    `tarball unpacked ${pack.unpackedSize} bytes, expected < 5 MiB`);
});
