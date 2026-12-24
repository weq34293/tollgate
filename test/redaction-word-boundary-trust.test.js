// Redaction word-boundary trust: the notify transport sanitizer was
// hardened last round (no \b around the StrKey shape), but the same
// recipe elsewhere still anchored on word boundaries. Proven
// consequences (2026-12-24 probe, real fetchDenials /
// formatWebhookPayload / buildNotification / deliverWebhook): an
// ANSI-prefixed or word-char-embedded S… seed rode verbatim into
// coverage.error (indexer sanitize \b[SC]…\b, controls stripped
// last) and into a hand-built notification's webhook payload
// (message check \bS…\b — "x<seed>" / "<seed>x" accepted), an
// uppercase-scheme or schemeless credentialed URL leaked its
// password through both sanitizers (https?:// was case-sensitive),
// throwing null read as the literal error "null", a null-prototype
// throw crashed fetchDenials unnamed instead of incomplete
// coverage, and a throwing message getter rejected with the seed
// itself. The amount negative old caliber also still stood: a
// hand-built -5 stroops / -0.0000005 XLM pair and a negative
// buildNotification amount posted "wants -5 XLM" verbatim — chain
// amounts are never negative. Redaction now strips controls first
// and matches StrKey/credentialed-URL shapes without word
// boundaries, non-Error throws name "unknown error", message seed
// shape refuses embedded too, amounts refuse negative named, and
// honest errors/notifications stay byte-identical.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchDenials } from "../src/indexer.js";
import {
  formatWebhookPayload, buildNotification, deliverWebhook,
} from "../src/notify.js";

const VAULT = "CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const AGENT = StellarSdk.Keypair.random().publicKey();
const SECRET = StellarSdk.Keypair.random().secret(); // throwaway
const clean = (s, label) => {
  assert.ok(!String(s).includes(SECRET), `${label}: seed echoed`);
  assert.ok(!String(s).includes("pass"), `${label}: credential echoed`);
  assert.ok(!/[\x1b\u202e]/.test(String(s)), `${label}: ANSI/bidi echoed`);
};
const denialsError = async (thrown) => {
  const { coverage } = await fetchDenials(
    { agent: AGENT, owner: null, contractId: VAULT }, null,
    { fetchImpl: async () => { throw thrown; } });
  assert.equal(coverage.complete, false);
  return coverage.error;
};

test("indexer sanitize: ANSI/word-embedded seed redacted, honest byte-identical", async () => {
  for (const text of [
    `\x1b[31m${SECRET}\x1b[0m`, `x${SECRET}`, `${SECRET}x`,
    `boom ${SECRET} end`, `\u202e${SECRET}`,
  ]) {
    const err = await denialsError(new Error(text));
    clean(err, "indexer");
    assert.ok(err.includes("[strkey]"), err);
  }
  assert.equal(await denialsError(new Error("socket hang up")),
    "Horizon fetch failed on page 1: socket hang up");
  assert.equal(
    await denialsError(new Error(`boom ${SECRET} end`)),
    "Horizon fetch failed on page 1: boom [strkey] end");
});

test("indexer sanitize: credentialed URL any scheme case, non-Error named", async () => {
  for (const text of [
    `HTTPS://user:pass@h.example/${SECRET}`,
    `Http://user:pass@h.example/x`,
    `see //user:pass@h.example/x`,
    `https://user:pass@h.example/x`,
  ]) {
    const err = await denialsError(new Error(text));
    clean(err, "indexer url");
    assert.ok(err.includes("[url]"), err);
  }
  for (const thrown of [null, undefined, Object.create(null),
    { get message() { throw new Error(SECRET); } }]) {
    const err = await denialsError(thrown);
    clean(err, "indexer non-error");
    assert.equal(err,
      "Horizon fetch failed on page 1: unknown error");
  }
});

const base = {
  vault: VAULT, type: "tollgate.approval", event: "approved",
  requestId: 1, merchant: MERCHANT, amountStroops: "5",
  amountXlm: "0.0000005", message: "Approval approved: ok",
};

test("hand-built message: word-embedded seed refused, honest identical", () => {
  for (const message of [`hi ${SECRET} bye`, `hi x${SECRET} bye`,
    `hi ${SECRET}x bye`, `key=x${SECRET}`]) {
    assert.throws(() => formatWebhookPayload({ ...base, message }),
      /notification message must be plain text/, message.slice(0, 12));
  }
  assert.deepEqual(formatWebhookPayload({ ...base }), { ...base });
});

test("hand-built amounts: negative refused named, zero/positive identical", () => {
  for (const over of [
    { amountStroops: "-5", amountXlm: "-0.0000005" },
    { amountStroops: undefined, amountXlm: "-1.5" },
    { amountStroops: "-5", amountXlm: undefined },
  ]) {
    assert.throws(() => formatWebhookPayload({ ...base, ...over }),
      /notification amount(Stroops|Xlm) must be/);
  }
  const zero = { ...base, amountStroops: "0", amountXlm: "0" };
  assert.deepEqual(formatWebhookPayload({ ...zero }), zero);
  assert.deepEqual(formatWebhookPayload({ ...base }), { ...base });
});

test("buildNotification: negative amount refused named, honest identical", () => {
  const feed = {
    vault: VAULT, action: "requested", id: 1, to: MERCHANT,
    expiresLedger: 100, ledger: 90, txHash: null, at: null,
    source: "pending",
  };
  for (const amount of ["-50000000", -5n, -5]) {
    assert.throws(() => buildNotification({ ...feed, amount }),
      (e) => /amount must be a non-negative/.test(e.message)
        && !e.message.includes("-50000000"));
  }
  const n = buildNotification({ ...feed, amount: "50000000" });
  assert.equal(n.amountStroops, "50000000");
  assert.equal(n.amountXlm, "5");
  assert.equal(n.message,
    `Approval needed: request #1 wants 5 XLM to ${MERCHANT} `
    + `from vault ${VAULT} (expires at ledger 100). `
    + "Approve or reject it before it expires.");
});

test("notify sanitize: credentialed URL any scheme case, honest identical", async () => {
  const deliver = (thrown) => deliverWebhook(
    "https://example.test/hook", { x: 1 },
    { retries: 1, delayMs: 1, sleepFn: async () => {},
      fetchFn: async () => { throw thrown; } });
  for (const text of [
    `HTTPS://user:pass@h.example/${SECRET}`,
    `see //user:pass@h.example/x`,
  ]) {
    await assert.rejects(deliver(new Error(text)), (e) => {
      clean(e.message, "notify url");
      return e.message.includes("[url]");
    });
  }
  await assert.rejects(deliver(new Error("socket hang up")), (e) =>
    e.message === "webhook delivery failed after 1 attempts: socket hang up");
});
