import { test } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { fetchDenials } from "../src/indexer.js";

// Horizon pagination trust: the next-link href rode verbatim into
// fetch (cross-origin / metadata-IP / other-account /
// include_failed=false hrefs were followed, type-confused hrefs
// coerced), junk page envelopes and records read as complete
// coverage ("never denied"), malformed elements crashed unnamed,
// an ANSI status / fetch error echoed raw into coverage.error,
// and maxPages=Infinity with a self-looping next link never
// terminated. The scan must rebuild pagination URLs from a
// validated cursor on its own base, refuse malformed shapes
// named into incomplete coverage (salvaging honest records),
// and keep honest pagination byte-identical.

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const agentKp = StellarSdk.Keypair.random();
const AGENT = agentKp.publicKey();
const mkTx = () => new StellarSdk.TransactionBuilder(
  new StellarSdk.Account(AGENT, "1"),
  { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
).addOperation(new StellarSdk.Contract(VAULT).call(
  "spend", StellarSdk.Address.fromString(MERCHANT).toScVal(),
  StellarSdk.nativeToScVal(10000000n, { type: "i128" }),
)).setTimeout(60).build().toXDR();
const rec = (over = {}) => ({ successful: false, hash: "aa".repeat(32),
  ledger: 10, created_at: "2026-12-17T00:00:00Z",
  envelope_xdr: mkTx(), result_xdr: "Error(Contract, #14)", ...over });
const page = (records, href) => ({ _embedded: { records },
  _links: href === undefined ? {} : { next: { href } } });
const BASE = "https://horizon-testnet.stellar.org";
const firstUrl = `${BASE}/accounts/${AGENT}/transactions`
  + "?include_failed=true&order=desc&limit=200";
const run = (fetchImpl, opts = {}) => fetchDenials(
  { agent: AGENT, owner: AGENT, contractId: VAULT }, async () => null,
  { fetchImpl, getTransaction: async () => ({}), ...opts });
const bodyIs = (b) => async () => ({ ok: true, json: async () => b });

test("malformed Horizon page/record shapes are named incomplete, honest records salvaged", async () => {
  for (const body of [null, "junk", 42, [], {}, { _embedded: null },
    { _embedded: {} }, page("abc"), page({}), page(123),
    { _embedded: { records: [] }, _links: "junk" },
    { _embedded: { records: [] } },
    page(Array.from({ length: 201 }, () => ({ successful: true }))),
    page(Array.from({ length: 200 }, () => ({ successful: true }))),
  ]) {
    const { coverage } = await run(bodyIs(body));
    assert.equal(coverage.complete, false, JSON.stringify(body)?.slice(0, 60));
    assert.match(coverage.error, /malformed Horizon page/);
  }
  // Malformed elements never crash unnamed or vanish silently:
  // the honest denial on the same page is kept, coverage named
  // incomplete with the malformed count.
  for (const bad of [null, "x", 42, [], { successful: "false" },
    rec({ successful: "false", hash: "bb".repeat(32) }),
    rec({ envelope_xdr: 42, hash: "bb".repeat(32) }),
    rec({ envelope_xdr: null, hash: "bb".repeat(32) }),
    rec({ result_xdr: { toString: () => "Error(Contract, #14)" },
      hash: "bb".repeat(32) }),
    { successful: true, hash: "not-a-hash" },
    { successful: true, ledger: "10" },
    { successful: true, paging_token: "1e30" },
    { successful: true, created_at: "yesterday" },
  ]) {
    const { denials, coverage } = await run(bodyIs(page([bad, rec()])));
    assert.equal(denials.length, 1, JSON.stringify(bad)?.slice(0, 60));
    assert.equal(coverage.complete, false);
    assert.equal(coverage.malformedRecords, 1);
    assert.match(coverage.error, /malformed Horizon record/);
    assert.ok(!coverage.error.includes("\x1b"));
  }
});

test("next href is never fetched verbatim: cursor rebuilt on own base", async () => {
  for (const href of [
    "https://evil.example/steal?cursor=42949672960",
    "http://169.254.169.254/latest/meta-data/?cursor=42949672960",
    `${BASE}/accounts/${MERCHANT}/transactions?include_failed=false&order=asc&limit=200&cursor=42949672960`,
    "/accounts/x/transactions?cursor=42949672960",
    "javascript:alert(1)?cursor=42949672960",
  ]) {
    const urls = [];
    let i = 0;
    const { denials, coverage } = await run(async (u) => {
      urls.push(u);
      return { ok: true, json: async () => (++i === 1
        ? page([rec()], href)
        : page([rec({ hash: "bb".repeat(32), ledger: 9 })])) };
    });
    assert.deepEqual(urls, [firstUrl,
      `${firstUrl}&cursor=42949672960`], href);
    assert.equal(denials.length, 2);
    assert.equal(coverage.complete, true);
    assert.equal(coverage.error, null);
  }
});

test("junk href/cursor refuses named incomplete, salvages page, fetches nothing junk", async () => {
  for (const href of [12345, true, "", null,
    { toString: () => "https://evil.example/x?cursor=1" },
    ["https://evil.example/x?cursor=1"],
    "https://horizon.test/\x1b[2Jpwn?cursor=42949672960",
    "https://horizon.test/page2",
    "https://horizon.test/p?cursor=junk",
    "https://horizon.test/p?cursor=-5",
    "https://horizon.test/p?cursor=1e30",
    "https://horizon.test/p?cursor=9999999999999999999",
    "https://horizon.test/p?cursor=42949672960&cursor=42949672960",
    "not a url at all :::",
  ]) {
    const urls = [];
    const { denials, coverage } = await run(async (u) => {
      urls.push(u);
      return { ok: true, json: async () => page([rec()], href) };
    });
    assert.deepEqual(urls, [firstUrl], String(href));
    assert.equal(denials.length, 1, String(href));
    assert.equal(coverage.complete, false, String(href));
    assert.match(coverage.error, /malformed Horizon page/);
    assert.ok(!coverage.error.includes("\x1b"));
    assert.ok(!coverage.error.includes("evil.example"));
  }
  // Cursor must strictly decrease (order=desc): a repeat loops,
  // an increase re-scans newer history — both named incomplete.
  for (const second of ["42949672960", "85899345920"]) {
    let i = 0;
    const { denials, coverage } = await run(async () => ({
      ok: true, json: async () => (++i === 1
        ? page([rec()], `https://horizon.test/p?cursor=42949672960`)
        : page([rec()], `https://horizon.test/p?cursor=${second}`)) }));
    assert.equal(denials.length, 1); // hash dedupe across pages
    assert.equal(coverage.complete, false);
    assert.equal(coverage.pagesFetched, 2);
    assert.match(coverage.error, /malformed Horizon page 2: .*cursor/);
  }
});

test("response/status/fetch-error shapes refuse named, nothing echoed raw", async () => {
  const seedShape = "S" + "A".repeat(55);
  for (const fetchImpl of [
    async () => null,
    async () => ({ ok: "yes", json: async () => page([]) }),
    async () => ({ ok: true }),
    async () => ({ ok: true, json: async () => {
      throw new SyntaxError("Unexpected token <"); } }),
    async () => ({ ok: false, status: `503\x1b[2J ${seedShape}` }),
    async () => ({ ok: false }),
  ]) {
    const { coverage } = await run(fetchImpl);
    assert.equal(coverage.complete, false);
    assert.match(coverage.error, /malformed Horizon response|Horizon page 1/);
    assert.ok(!coverage.error.includes("\x1b"), coverage.error);
    assert.ok(!coverage.error.includes(seedShape), coverage.error);
  }
  // Honest HTTP failure keeps its status; transport errors keep
  // their message but stripped of controls, URLs and seed shapes,
  // and bounded in length.
  const down = await run(async () => ({ ok: false, status: 503 }));
  assert.match(down.coverage.error, /Horizon HTTP 503 on page 1/);
  const boom = await run(async () => {
    throw new Error(`socket hang up \x1b[2J https://horizon.example.com/key/${seedShape} ${"x".repeat(500)}`);
  });
  assert.match(boom.coverage.error, /socket hang up/);
  assert.ok(!boom.coverage.error.includes("\x1b"));
  assert.ok(!boom.coverage.error.includes(seedShape));
  assert.ok(!boom.coverage.error.includes("horizon.example.com"));
  assert.ok(boom.coverage.error.length < 300, boom.coverage.error);
});

test("entry shapes refuse named before any fetch, value never echoed", async () => {
  const seedShape = "S" + "A".repeat(55);
  let fetches = 0;
  const fetchImpl = async () => { fetches++; return bodyIs(page([]))(); };
  const bad = [
    [{ agent: "../../ledgers?order=asc#x", contractId: VAULT }, {}],
    [{ agent: seedShape, contractId: VAULT }, {}],
    [{ agent: AGENT.slice(0, -1) + (AGENT.endsWith("A") ? "B" : "A"),
      contractId: VAULT }, {}],
    [{ agent: AGENT, contractId: MERCHANT }, {}],
    [{ agent: AGENT, contractId: seedShape }, {}],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: Infinity }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: NaN }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: "2" }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: 2.5 }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: 0 }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: -1 }],
    [{ agent: AGENT, contractId: VAULT }, { maxPages: 1001 }],
    [{ agent: AGENT, contractId: VAULT }, { fetchImpl: "fetch" }],
  ];
  for (const [entry, opts] of bad) {
    await assert.rejects(
      fetchDenials(entry, async () => null,
        { fetchImpl, getTransaction: async () => ({}), ...opts }),
      (e) => /fetchDenials|agent|owner|contractId|maxPages|fetchImpl/
        .test(e.message) && !e.message.includes(seedShape)
        && !e.message.includes("ledgers"),
      JSON.stringify(entry));
  }
  assert.equal(fetches, 0);
  // A junk owner never rides into a URL either, but the agent
  // history is still scanned and salvaged: coverage named
  // incomplete, ownerScanned false, value not echoed.
  for (const owner of ["../transactions?include_failed=false#", 42,
    seedShape]) {
    const urls = [];
    const { denials, coverage } = await fetchDenials(
      { agent: AGENT, owner, contractId: VAULT }, async () => null,
      { fetchImpl: async (u) => { urls.push(u);
          return bodyIs(page([rec()]))(); },
        getTransaction: async () => ({}) });
    assert.deepEqual(urls, [firstUrl]);
    assert.equal(denials.length, 1);
    assert.equal(coverage.complete, false);
    assert.equal(coverage.ownerScanned, false);
    assert.match(coverage.error, /owner/);
    assert.ok(!coverage.error.includes(seedShape));
  }
});

test("honest Horizon pagination is byte-identical", async () => {
  const urls = [];
  let i = 0;
  const { denials, coverage } = await run(async (u) => {
    urls.push(u);
    return { ok: true, json: async () => {
      i++;
      if (i === 1) return page([rec()],
        `${BASE}/accounts/${AGENT}/transactions?cursor=42949672960&limit=200&order=desc&include_failed=true`);
      if (i === 2) return page([rec({ hash: "bb".repeat(32), ledger: 9 })],
        `${BASE}/accounts/${AGENT}/transactions?cursor=38654705664&limit=200&order=desc&include_failed=true`);
      return page([],
        `${BASE}/accounts/${AGENT}/transactions?cursor=38654705664&limit=200&order=desc&include_failed=true`);
    } };
  });
  assert.deepEqual(urls, [firstUrl,
    `${firstUrl}&cursor=42949672960`,
    `${firstUrl}&cursor=38654705664`]);
  assert.deepEqual(denials.map((d) => [d.txHash, d.ledger, d.at,
    d.errorCode, d.via, d.to, d.amount]),
  [["bb".repeat(32), 9, "2026-12-17T00:00:00Z", 14, "spend", MERCHANT,
    10000000n],
   ["aa".repeat(32), 10, "2026-12-17T00:00:00Z", 14, "spend", MERCHANT,
    10000000n]]);
  assert.deepEqual(coverage, { complete: true, pagesFetched: 3,
    truncated: false, error: null, ownerScanned: true });
  // Single page, no next link (existing fixture shape): complete.
  const single = await run(bodyIs(page([rec()])));
  assert.equal(single.coverage.complete, true);
  assert.equal(single.denials.length, 1);
});
