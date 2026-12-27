import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Judge-facing docs drift silently: every round hand-syncs the JS test
// count across six files, and the landing page (docs/index.html, the
// "live fleet console" linked from the README's first screen) had fallen
// behind the repo — no intent binding, no tollgate-mcp bin, no
// deploy-vault, no facilitator settle evidence, no ADOPTION pointer,
// and a stale ~25 s timing claim. This guard makes partial syncs fail:
// all current-count claims must agree, and the landing page must name
// the current surfaces. The demo video's 288 close frame is historical
// and labelled as such; lines saying so are exempt from the count check.
const DOCS = ["README.md", "docs/submission.md", "docs/COMPARISON.md",
  "docs/ADOPTION.md", "docs/NATIVE-X402.md", "docs/index.html"];
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("judge-facing docs agree on the JS test count; landing page names current surfaces", () => {
  const counts = new Map();
  for (const doc of DOCS) {
    for (const line of read(doc).split("\n")) {
      if (/video|close frame|predates|tools close/i.test(line)) continue;
      for (const m of line.matchAll(/(\d+) JS/g))
        counts.set(m[1], [...(counts.get(m[1]) ?? []), doc]);
      for (const m of line.matchAll(/tests (\d+), pass (\d+)/g)) {
        assert.equal(m[1], m[2], `${doc}: tests/pass counts differ`);
        counts.set(m[1], [...(counts.get(m[1]) ?? []), doc]);
      }
    }
  }
  assert.equal(counts.size, 1,
    `JS test count disagrees across docs: ${JSON.stringify([...counts])}`);

  const landing = read("docs/index.html");
  for (const needle of ["tollgate-mcp", "TOLLGATE_INTENT_POLICY",
    "intent", "deploy-vault", "ADOPTION", "Coinbase", "OpenZeppelin",
    "1-3 min"])
    assert.ok(landing.includes(needle),
      `docs/index.html is missing current surface: ${needle}`);

  // Fresh-clone replay 2026-12-27: npm test took 168 s on a 1.5-CPU
  // shared VM, so the old ~25-60 s / ~1 min verify claims were stale;
  // and COMPARISON.md was re-checked 2026-12-25 (Leash official repo
  // found), so no judge-facing doc may still cite the 2026-12-19
  // re-check or call Leash not re-verified.
  for (const doc of DOCS) {
    const text = read(doc);
    for (const stale of ["25-60", "2026-12-19", "not re-verified",
      "no official repo/site found"])
      assert.ok(!text.includes(stale),
        `${doc} still carries stale claim: ${stale}`);
  }
});
