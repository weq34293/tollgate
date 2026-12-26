// Facilitator response depth, with and without an apiKey
// (2026-12-26 probe).
//
// The apiKey scrub rebuilt the parsed body with a depth-100 cap,
// so a deeply nested facilitator response was safe to hand back
// ONLY when a key was configured. Without a key the parsed body
// returned raw: depth 5000 / 100000 parsed fine, the shallow
// verdict fields read fine, but any caller that JSON.stringify'd
// the returned body (logging, evidence, MCP structured content)
// took a bare RangeError from facilitator-controlled input.
// Same response, opposite safety, decided by an unrelated auth
// option. The bounded rebuild now runs on every response; with
// no key it is the identity on honest shallow bodies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { facilitatorPost, facilitatorSettleVerdict }
  from "../src/facilitator.js";

const deepText = (n, extra = "") =>
  '{"success":true,"transaction":"abc123"' + extra + ',"x":'
  + '{"a":'.repeat(n) + "1" + "}".repeat(n) + "}";

const post = (text, apiKey) => facilitatorPost({
  facilitatorUrl: "https://facilitator.example",
  route: "/supported",
  apiKey,
  fetchImpl: async () => ({ status: 200, text: async () => text }),
});

test("deep response without apiKey is depth-capped, verdict intact",
  async () => {
    for (const n of [5000, 100000]) {
      const r = await post(deepText(n));
      assert.equal(r.body.success, true);
      assert.equal(r.body.transaction, "abc123");
      // The poison shape: stringifying what we hand back.
      const s = JSON.stringify(r.body);
      assert.ok(s.includes("(value nested too deep; not echoed)"));
      assert.deepEqual(facilitatorSettleVerdict(r),
        { outcome: "settled", transaction: "abc123" });
    }
  });

test("honest shallow response without apiKey is byte-identical",
  async () => {
    const text = '{"success":true,"transaction":"abc123",'
      + '"kinds":[{"scheme":"exact","network":"stellar:testnet",'
      + '"extra":{"areFeesSponsored":true}}],'
      + '"__proto__":{"polluted":1},"n":-0,"f":1.5e3,'
      + '"s":"caf\\u00e9 \\u2028","arr":[1,null,true,"x"]}';
    const r = await post(text);
    assert.equal(JSON.stringify(r.body),
      JSON.stringify(JSON.parse(text)));
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
  });

test("deep response with apiKey keeps scrub + same depth cap",
  async () => {
    const key = "long-api-key-123";
    const r = await post(deepText(5000, `,"echo":"${key}"`), key);
    assert.equal(r.body.echo, "[redacted]");
    assert.equal(r.body.success, true);
    const s = JSON.stringify(r.body);
    assert.ok(!s.includes(key));
    assert.ok(s.includes("(value nested too deep; not echoed)"));
  });
