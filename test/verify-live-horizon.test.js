// verify-live Horizon evidence discipline: the three Horizon tx
// checks (native x402 steps, facilitator settles, fleet settle)
// share one SKIP/FAIL semantics. Unreachable / HTTP 5xx SKIPs —
// cannot check now. But an endpoint that answers 200 with a body
// that is not a tx record for THIS hash FAILs: the evidence does
// not match, and skipping it printed all-PASS with the settle tx
// never verified. Probe (stub Horizon/RPC, real verify-live):
// 200 text/html and 200 null both SKIPped as "Horizon unreachable"
// at all three sites, exit 0; a 200 record for a different hash
// PASSed all three; facilitator 404 SKIPped while the other two
// sites FAILed it. The bogus-signer probe's bare
// rpc.getLatestLedger() crashed with a stack trace (exit 1, fleet
// section never ran) instead of a named FAIL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../demo/verify-live.js", import.meta.url), "utf8");

test("verify-live: one Horizon record helper, used by all three tx checks", () => {
  assert.match(src, /async function horizonTxRecord\(txHash, label\)/);
  const calls = src.match(/horizonTxRecord\(/g) ?? [];
  assert.ok(calls.length >= 4, `helper defined + 3 call sites, got ${calls.length}`);
  // The bare parse lived in each caller's try, so a SyntaxError was
  // caught as "unreachable". Exactly one res.json() may remain:
  // inside the helper, parse-guarded separately from the fetch.
  assert.equal((src.match(/await res\.json\(\)/g) ?? []).length, 1);
  assert.equal((src.match(/Horizon unreachable/g) ?? []).length, 1);
});

test("verify-live: 200-but-bad Horizon body FAILs, unreachable SKIPs, 404 FAILs", () => {
  const helper = src.slice(src.indexOf("async function horizonTxRecord"));
  const body = helper.slice(0, helper.indexOf("\n}\n"));
  // Fetch failure is the only SKIP-by-unreachable path.
  assert.match(body, /catch \(e\) \{[^}]*SKIP {2}Horizon unreachable/s);
  // 404 is evidence missing, not a skip (facilitator site used to
  // SKIP it while the other two FAILed).
  assert.match(body, /res\.status === 404\) \{\s*expect\([^)]*false/s);
  // Non-JSON 200: named FAIL, never the unreachable SKIP.
  assert.match(body, /rec = await res\.json\(\);\s*\} catch \{ expect\([^)]*false[^)]*not JSON/s);
  // Record must be bound to the evidence hash and carry a boolean
  // successful; a record for another tx is not this evidence.
  assert.match(body, /typeof rec\.successful !== "boolean"/);
  assert.match(body, /rec\.hash !== txHash/);
  assert.match(body, /expect\([^)]*false/s);
});

test("verify-live: bogus-signer probe failure is a named FAIL, fleet section still runs", () => {
  assert.match(src, /try \{\s*\n\s*const latest = await rpc\.getLatestLedger\(\);/);
  const namedAt = src.indexOf("bogus-signer native x402 probe runnable");
  const fleetAt = src.indexOf("Fleet native x402 evidence");
  assert.ok(namedAt !== -1 && fleetAt !== -1 && namedAt < fleetAt,
    "probe FAIL naming must precede the fleet section");
  assert.match(src.slice(namedAt - 500, namedAt + 200),
    /catch \(e\) \{[^}]*expect\("bogus-signer native x402 probe runnable", false/s);
});
