// invoke() retry classification (2026-12-27 probe, fake CLI offline):
// fleet/native invoke() retried a failed stellar CLI call whenever
// stderr matched 'preflight queue|429|too many requests|rate.?limit|
// connection refused'. Only the preflight queue is provably
// pre-submission (simulation phase, before signing). 429 / rate
// limit / connection refused are phase-ambiguous: they also occur
// while submitting or polling a transaction that already landed,
// and bare '429' / 'rate.?limit' substring-match amounts, endpoint
// URL echoes and unrelated text ("separate limit"). The probe
// re-executed a landed spend 6 times in each of those shapes.
// Retry now requires the preflight-queue phrase AND no
// submission-stage marker (signing/submitting/explorer link/tx
// hash) anywhere in stderr; everything else fails fast with the
// CLI error surfaced. Wording changes degrade to fail-fast (safe).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HASH = "a".repeat(64);
const CASES = [
  // [name, stderr, retryable]
  ["honest preflight queue", "error: preflight queue full; retry later", true],
  ["preflight queue, case/extra lines",
    "Simulating transaction...\nerror: Preflight Queue full", true],
  ["landed, 429 while polling",
    "Submitting transaction...\nerror: HTTP status client error (429 Too Many Requests) while polling", false],
  ["bare 429, no stage marker (indistinguishable from polling)",
    "error: 429 Too Many Requests", false],
  ["429 substring in amount", "error: transaction failed on-chain, amount=429000000 stroops", false],
  ["429 substring in endpoint echo",
    "error: request to https://rpc.example.com/key429x failed: tx status unknown", false],
  ["preflight warning mixed with submitted tx",
    `warning: preflight queue was busy\nSigning transaction: ${HASH}\nerror: timed out waiting for confirmation`, false],
  ["preflight phrase with explorer link",
    "preflight queue full\nhttps://stellar.expert/explorer/testnet/tx/" + HASH, false],
  ["separate limit substring", "error: simulation failed: separate limit exceeded for window", false],
  ["rate limit at simulate (phase-ambiguous, fail fast)",
    "error: rate limit exceeded (simulateTransaction)", false],
  ["connection refused while polling",
    "Submitting transaction...\nerror: connection refused while fetching transaction status", false],
  ["connection refused, no marker", "error: RPC connection refused", false],
  ["contract denial", "error: transaction simulation failed: HostError: Error(Contract, #5)", false],
  ["wording change degrades safe", "error: simulation queue is full, try again later", false],
  ["localized wording degrades safe", "错误：预检队列已满，请稍后重试", false],
  ["empty stderr", "", false],
  ["truncated stderr", "error: preflight que", false],
];

test("invoke retry classifier: only provably pre-submission preflight queue retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "tollgate-retry-"));
  for (const [name, stderr, retryable] of CASES) {
    const f = join(dir, "err");
    writeFileSync(f, stderr + "\n");
    const r = spawnSync("bash", ["-c",
      'source scripts/lib-endpoints.sh && _tollgate_invoke_retryable "$1"',
      "bash", f], { encoding: "utf8", env: { ...process.env } });
    assert.equal(r.status === 0, retryable,
      `${name}: expected retryable=${retryable}, got status=${r.status} ${r.stderr}`);
  }
});

test("fleet/native invoke share the classifier, old substring pattern gone", () => {
  for (const f of ["deploy-fleet.sh", "deploy-native-x402.sh"]) {
    const s = readFileSync(join("scripts", f), "utf8");
    assert.match(s, /_tollgate_invoke_retryable "\$err"/, f);
    assert.ok(!s.includes("rate.?limit"), `${f}: old phase-ambiguous pattern must be gone`);
    assert.ok(!/grep -qiE 'preflight queue\|429/.test(s), f);
  }
});
