// verify-live latest-deployment / fleet-coverage SKIP discipline
// (2026-12-23 probe, scratch copy + dead loopback RPC/Horizon):
// the latest-deployment block only pushed demo/vault-deployment.json
// when its contractId was NOT already a fleet member, and the fleet
// loop silently filtered asset === "XLM". So (1) a registry whose
// entries all carry asset "xlm" (or an empty registry) checked zero
// vaults and exited 0 "All live checks passed"; (2) a latest
// deployment matching a USDC fleet member with drifted agent/merchant
// was neither pushed nor checked nor logged — exit 0, deployment
// drift masked; (3) a present-but-broken deployment file FAILed and
// then also printed the absent-file SKIP. Only a genuinely absent
// file SKIPs; a deployment record that names a fleet member must
// bind to that member (XLM asset, same agent/merchant); non-XLM
// fleet entries SKIP visibly by name; zero XLM vaults is a named
// FAIL, never all-PASS with nothing verified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");

test("verify-live latest deployment: only an absent file SKIPs", () => {
  assert.match(src, /let depPresent = false;/);
  assert.match(src, /catch \(e\) \{[^}]*expect\("latest deployment record usable", false[^}]*depPresent = true;/s);
  assert.match(src, /if \(!depPresent\) \{\s*console\.log\("SKIP {2}no latest deployment record/);
  // The old conflated SKIP (absent OR broken) must be gone.
  assert.doesNotMatch(src, /SKIP {2}no usable latest deployment record/);
});

test("verify-live latest deployment: fleet-member record binds asset/agent/merchant", () => {
  assert.match(src, /const member = fleet\.find\(\(f\) => f\.contractId === dep\.contractId\);/);
  assert.match(src, /member\.asset !== "XLM"/);
  assert.match(src, /member\.agent !== dep\.agent/);
  assert.match(src, /\(member\.merchant \?\? MERCHANT\) !== dep\.merchant/);
  assert.match(src, /expect\("latest deployment record matches fleet registry", false/);
  // A non-member deployment is still pushed and checked as before.
  assert.match(src, /fleet\.push\(\{ name: "latest-deployment"/);
});

test("verify-live fleet coverage: non-XLM SKIPs named, zero XLM FAILs", () => {
  assert.match(src, /const xlmFleet = fleet\.filter\(\(f\) => f\.asset === "XLM"\);/);
  assert.match(src, /SKIP {2}\$\{v\.name\} asset/);
  assert.match(src, /if \(!xlmFleet\.length\)\s*expect\("fleet has an XLM vault to verify", false/s);
  assert.match(src, /for \(const v of xlmFleet\) \{/);
});
