// Notify deliverWebhook error/shape trust: the notification fields
// and containers were sealed (notify-field/container-shape-trust),
// but the delivery path itself echoed whatever the transport threw
// or returned. Proven consequences (2026-12-24 probe): a fetchFn
// throw carrying a seed/ANSI/bidi/credentialed URL rode verbatim
// into the thrown error (and from there failures[]/errLog), a
// forged "webhook delivery failed (permanent…" message was treated
// as permanent and echoed, throwing null/undefined crashed unnamed
// on e.message, a seed-shaped res.status rode the permanent error
// and the success return, ok:"yes" with status 500 read as
// delivered, retries=1e9 looped starving the event loop while
// retries 0/NaN threw "after NaN attempts: undefined", delayMs
// 1e15/seed slept 1e15/NaN, a seed timeoutMs echoed through
// AbortSignal.timeout's RangeError, a throwing sleepFn/headers.get
// echoed raw, and the error body was read unbounded. Delivery now
// validates its options and the response shape, sanitizes every
// transport error like the clock warning, caps the body read, and
// honest deliveries stay byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverWebhook, runOnce } from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const EVIL = `\x1b[31m${SECRET}\x1b[0m\u202e https://hooks.example.com/services/T/B/secret-token`;
const URL_ = "https://example.test/hook";
const noSleep = async () => {};
const deliver = (over = {}) => deliverWebhook(URL_, { x: 1 },
  { retries: 2, delayMs: 1, sleepFn: noSleep, ...over });
const clean = (msg, label) => {
  assert.ok(!msg.includes(SECRET), `${label}: seed echoed`);
  assert.ok(!msg.includes("secret-token"), `${label}: URL echoed`);
  assert.ok(!/[\x1b\u202e]/.test(msg), `${label}: ANSI/bidi echoed`);
};

test("deliverWebhook: thrown transport text sanitized; forged permanent retried; non-Error named", async () => {
  for (const thrown of [new Error(EVIL), EVIL, { toString: () => SECRET }]) {
    let calls = 0;
    await assert.rejects(
      deliver({ fetchFn: async () => { calls++; throw thrown; } }),
      (e) => { clean(e.message, "throw"); return /after 2 attempts:/.test(e.message); });
    assert.equal(calls, 2);
  }
  // A forged permanent prefix is not our permanent error: retried,
  // and the seed after it never echoes.
  let calls = 0;
  await assert.rejects(
    deliver({ retries: 3, fetchFn: async () => {
      calls++; throw new Error(`webhook delivery failed (permanent ${EVIL}`); } }),
    (e) => { clean(e.message, "forged"); return /after 3 attempts:/.test(e.message); });
  assert.equal(calls, 3, "forged permanent must not fail fast");
  for (const thrown of [null, undefined, 10n, Symbol("x"), Object.create(null)]) {
    await assert.rejects(
      deliver({ retries: 1, fetchFn: async () => { throw thrown; } }),
      (e) => e instanceof Error && !(e instanceof TypeError)
        && /after 1 attempts: \S/.test(e.message),
      `throw ${String(typeof thrown)} must be named, not crash`);
  }
});

test("deliverWebhook: malformed response shape refuses named, never echoes or reads delivered", async () => {
  const bad = [
    null, undefined, SECRET, 42,
    { ok: false, status: EVIL, text: async () => "no" },
    { ok: true, status: SECRET, text: async () => "" },
    { ok: "yes", status: 500, text: async () => "" },
    { ok: true, status: 500, text: async () => "" },
    { ok: false, status: 200, text: async () => "" },
    { ok: false, status: 99999, text: async () => "" },
    { ok: false, status: "503", text: async () => "" },
    { status: 200, text: async () => "" },
  ];
  for (const res of bad) {
    let calls = 0;
    await assert.rejects(
      deliver({ fetchFn: async () => { calls++; return res; } }),
      (e) => { clean(e.message, "response");
        return /malformed webhook response/.test(e.message); },
      `response ${JSON.stringify(res)?.slice(0, 40)}`);
    assert.equal(calls, 2, "malformed response is transient, retried");
  }
});

test("deliverWebhook: retry/delay/timeout/function options bounded before any POST", async () => {
  const badOpts = [
    { retries: 0 }, { retries: -1 }, { retries: NaN }, { retries: 2.5 },
    { retries: "3" }, { retries: 11 }, { retries: Infinity },
    { delayMs: -1 }, { delayMs: NaN }, { delayMs: SECRET },
    { delayMs: 1e15 }, { delayMs: Infinity },
    { timeoutMs: -1 }, { timeoutMs: NaN }, { timeoutMs: SECRET },
    { timeoutMs: Infinity }, { timeoutMs: 1e15 }, { timeoutMs: 1.5 },
    { fetchFn: SECRET }, { sleepFn: SECRET },
  ];
  for (const over of badOpts) {
    let calls = 0;
    await assert.rejects(
      deliver({ fetchFn: async () => { calls++; return { ok: true, status: 200 }; },
        ...over }),
      (e) => { clean(e.message, "options"); return /must be/.test(e.message); },
      `options ${Object.keys(over)}=${String(Object.values(over)[0]).slice(0, 20)}`);
    assert.equal(calls, 0, "refused before any POST");
  }
});

test("deliverWebhook: throwing sleepFn sanitized; throwing headers.get falls back clean", async () => {
  await assert.rejects(
    deliver({ fetchFn: async () => ({ ok: false, status: 503, text: async () => "x" }),
      sleepFn: async () => { throw new Error(EVIL); } }),
    (e) => { clean(e.message, "sleep"); return /webhook delivery failed/.test(e.message); });
  // headers.get throwing must not leak or kill the retry: the
  // Discord body retry_after still applies, then delivery succeeds.
  const sleeps = [];
  let calls = 0;
  const r = await deliver({
    fetchFn: async () => (++calls === 1
      ? { ok: false, status: 429,
          headers: { get: () => { throw new Error(EVIL); } },
          text: async () => JSON.stringify({ retry_after: 1.5 }) }
      : { ok: true, status: 204, text: async () => "" }),
    sleepFn: async (ms) => sleeps.push(ms),
  });
  assert.equal(r.attempts, 2);
  assert.deepEqual(sleeps, [1500]);
});

test("deliverWebhook: error body read bounded (stream capped+cancelled, text sliced, junk ignored)", async () => {
  // Streaming body: retry_after sits in the first chunk; the rest
  // is an unbounded tail that must be cancelled, not buffered.
  let cancelled = false, reads = 0;
  const chunks = [new TextEncoder().encode(
      '{"retry_after":2}' + " ".repeat(9000)),
    ...Array.from({ length: 1000 }, () => new Uint8Array(65536).fill(120))];
  const sleeps = [];
  let calls = 0;
  const r = await deliver({
    fetchFn: async () => (++calls === 1
      ? { ok: false, status: 429, headers: { get: () => null },
          body: { getReader: () => ({
            read: async () => reads < chunks.length
              ? { done: false, value: chunks[reads++] }
              : { done: true },
            cancel: async () => { cancelled = true; },
          }) },
          text: async () => { throw new Error("text must not be used"); } }
      : { ok: true, status: 200, text: async () => "" }),
    sleepFn: async (ms) => sleeps.push(ms),
  });
  assert.equal(r.attempts, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.ok(cancelled, "oversized body stream cancelled");
  assert.ok(reads < 10, `body read bounded, got ${reads} chunks`);
  // Non-string / throwing text() is ignored, status still reported.
  for (const text of [async () => ({ retry_after: SECRET }),
                      async () => 10n,
                      async () => { throw new Error(EVIL); }]) {
    await assert.rejects(
      deliver({ retries: 1,
        fetchFn: async () => ({ ok: false, status: 503, text }) }),
      (e) => { clean(e.message, "body");
        return e.message === "webhook delivery failed after 1 attempts: webhook responded HTTP 503"; });
  }
});

test("deliverWebhook/runOnce: honest path byte-identical; failure echo sanitized end to end", async () => {
  assert.deepEqual(
    await deliver({ retries: 3,
      fetchFn: async () => ({ ok: true, status: 204, text: async () => "" }) }),
    { attempts: 1, status: 204, format: "json", eventId: null });
  await assert.rejects(
    deliver({ fetchFn: async () => { throw new Error("ECONNREFUSED"); } }),
    (e) => e.message === "webhook delivery failed after 2 attempts: ECONNREFUSED");
  let calls = 0;
  await assert.rejects(
    deliver({ retries: 3, fetchFn: async () => {
      calls++; return { ok: false, status: 404, text: async () => "nope" }; } }),
    (e) => e.message === "webhook delivery failed (permanent HTTP 404, not retried — "
      + "fix the webhook URL, token, or payload)");
  assert.equal(calls, 1);
  // runOnce: a seed-throwing webhook lands sanitized in
  // failureDetails and the error log; the event stays unseen.
  const path = join(mkdtempSync(join(tmpdir(), "tollgate-deliver-")), "state.json");
  writeFileSync(path, JSON.stringify({ version: 1, vaults: { [VAULT]: { seen: [], seeded: true } } }));
  const errs = [];
  const r = await runOnce({
    vault: VAULT, statePath: path, webhookUrl: URL_, webhookDelayMs: 1,
    fetchEvents: async () => [{
      kind: "approval", action: "requested", contractId: VAULT, to: MERCHANT,
      id: 7, amount: 20000000n, expiresLedger: 17380, ledger: 100,
      txHash: "ab".repeat(32), at: "2026-12-14T00:00:00Z" }],
    fetchFn: async () => { throw new Error(EVIL); },
    log: () => {}, errLog: (l) => errs.push(l),
  });
  assert.equal(r.notified, 0);
  assert.equal(r.failures, 1);
  clean(JSON.stringify(r.failureDetails) + errs.join(), "runOnce");
  assert.match(r.failureDetails[0].error, /after 3 attempts:/);
});
