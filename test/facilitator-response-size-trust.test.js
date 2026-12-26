// Facilitator response body size cap (2026-12-26 probe).
//
// facilitatorPost buffered the whole response with res.text(),
// JSON.parsed it and scrub-copied it, with no size bound: an
// 8 MiB padded settle body was produced, retained and read as
// "settled", and a slow-drip body was bounded only by the 120 s
// timeout (memory = bandwidth x time). The facilitator is
// untrusted input; an honest /supported (50 kinds) is ~5 KB and
// verify/settle bodies are a few hundred bytes. Responses are
// now stream-read to a 1 MiB cap and cancelled past it; an
// oversized body returns the not-echoed marker, so verify is
// never accepted and settle reads "unknown" (reconcile, never
// blind-retry) instead of trusting a padded verdict.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  facilitatorPost, facilitatorSettleVerdict,
  facilitatorVerifyAccepted,
} from "../src/facilitator.js";

const CAP = 1_048_576;
const MARKER = "(response body too large; not echoed)";
const padded = (total) => {
  const head = '{"success":true,"transaction":"abc123","pad":"';
  const tail = '"}';
  return head + "x".repeat(total - head.length - tail.length) + tail;
};
const post = (fetchImpl, apiKey) => facilitatorPost({
  facilitatorUrl: "https://facilitator.example",
  route: "/supported",
  apiKey,
  fetchImpl,
});

test("oversized streamed response is cancelled at the cap, verdict unknown",
  async () => {
    let produced = 0;
    const chunk = new TextEncoder().encode("x".repeat(65_536));
    const head = new TextEncoder()
      .encode('{"success":true,"transaction":"abc123","pad":"');
    let stage = 0, sent = 0;
    const stream = new ReadableStream({
      pull(c) {
        if (stage === 0) {
          stage = 1; produced += head.byteLength; c.enqueue(head);
          return;
        }
        if (sent < 8 * 1024 * 1024) {
          sent += chunk.byteLength; produced += chunk.byteLength;
          c.enqueue(chunk);
          return;
        }
        c.enqueue(new TextEncoder().encode('"}'));
        c.close();
      },
    });
    const r = await post(async () =>
      new Response(stream, { status: 200 }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { raw: MARKER });
    // Cancelled, not drained: at most the cap plus the chunk
    // that crossed it (and one queued behind it).
    assert.ok(produced <= CAP + 2 * 65_536,
      `produced ${produced} bytes past the cap`);
    assert.equal(facilitatorVerifyAccepted(r), false);
    assert.deepEqual(facilitatorSettleVerdict(r),
      { outcome: "unknown" });
  });

test("oversized text() response returns the marker, never a verdict",
  async () => {
    const r = await post(async () =>
      ({ status: 200, text: async () => padded(CAP + 1) }));
    assert.deepEqual(r.body, { raw: MARKER });
    assert.deepEqual(facilitatorSettleVerdict(r),
      { outcome: "unknown" });
    // Byte cap, not char cap: multibyte text past 1 MiB of
    // UTF-8 under 1M chars is still oversized.
    const wide = '{"pad":"' + "é".repeat(600_000) + '"}';
    const r2 = await post(async () =>
      ({ status: 200, text: async () => wide }));
    assert.deepEqual(r2.body, { raw: MARKER });
  });

test("response exactly at the cap parses; honest stream is byte-identical",
  async () => {
    const atCap = await post(async () =>
      ({ status: 200, text: async () => padded(CAP) }));
    assert.equal(atCap.body.success, true);
    assert.equal(atCap.body.transaction, "abc123");
    // Chunked stream splitting a multibyte character across
    // chunks decodes exactly (incremental TextDecoder).
    const text = '{"success":true,"transaction":"abc123",'
      + '"note":"café ☕","kinds":[{"scheme":"exact",'
      + '"network":"stellar:testnet"}]}';
    const bytes = new TextEncoder().encode(text);
    const split = bytes.indexOf(0xc3); // first byte of é
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(bytes.slice(0, split + 1));
        c.enqueue(bytes.slice(split + 1));
        c.close();
      },
    });
    const r = await post(async () =>
      new Response(stream, { status: 200 }));
    assert.equal(JSON.stringify(r.body),
      JSON.stringify(JSON.parse(text)));
    assert.deepEqual(facilitatorSettleVerdict(r),
      { outcome: "settled", transaction: "abc123" });
  });

test("streamed body still scrubs the apiKey; oversized marker carries none",
  async () => {
    const key = "long-api-key-123";
    const echo = new Response(
      JSON.stringify({ success: false, echo: key }),
      { status: 200 });
    const r = await post(async () => echo, key);
    assert.equal(r.body.echo, "[redacted]");
    const big = await post(async () =>
      ({ status: 200, text: async () => padded(CAP + 1) }), key);
    assert.deepEqual(big.body, { raw: MARKER });
    assert.ok(!JSON.stringify(big.body).includes(key));
  });
