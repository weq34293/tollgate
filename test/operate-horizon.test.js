// Denial history (dashboard/report via the indexer) honors
// TOLLGATE_HORIZON_URL. Before this, the Horizon base was a
// hardcoded public constant: an operator who set their own
// Horizon provider (the Soroban RPC twin, TOLLGATE_RPC_URL, was
// already honored) kept scanning denial history through the
// rate-limited public endpoint they thought they had replaced
// (probe: junk plaintext env, fetchDenials still fetched
// horizon-testnet.stellar.org, report walked past the env to the
// registry check, dashboard bound and indexed). Same
// silently-ignored-config failure as a silently ignored guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  horizonFromEnv, horizonUrlFromEnv, assertHorizonUrl, HORIZON_URL,
} from "../src/vault.js";
import { fetchDenials, indexFleet, HORIZON } from "../src/indexer.js";
import { main as reportMain } from "../src/report.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const MERCHANT_OWNER = "GAIGUKSPSXUXUCLJRAAH5XRVZAPW6VJF5O5JCQFMIIHVYJDQVJT6VARZ";
const JUNK = { TOLLGATE_HORIZON_URL: "http://horizon.example.com/SECRETKEY123" };
const emptyPage = { ok: true, json: async () => ({
  _embedded: { records: [] }, _links: {} }) };

test("denial history honors TOLLGATE_HORIZON_URL: env routed, junk refused named, unset keeps public default", async () => {
  // Unset / empty / whitespace: public default exactly, no own URL.
  assert.equal(HORIZON, HORIZON_URL);
  for (const env of [{}, { TOLLGATE_HORIZON_URL: "" },
                     { TOLLGATE_HORIZON_URL: "  " }]) {
    assert.equal(horizonUrlFromEnv(env), undefined);
    assert.deepEqual(horizonFromEnv(env),
      { horizonUrl: null, horizonBase: HORIZON_URL });
  }
  // Own https provider (trimmed, trailing slash normalized so the
  // /accounts path appends cleanly; provider key in path kept).
  assert.equal(
    horizonUrlFromEnv({ TOLLGATE_HORIZON_URL: " https://horizon.example.com/key/ " }),
    "https://horizon.example.com/key");
  assert.deepEqual(
    horizonFromEnv({ TOLLGATE_HORIZON_URL: "https://horizon.example.com" }),
    { horizonUrl: "https://horizon.example.com",
      horizonBase: "https://horizon.example.com" });
  // Loopback http (local Horizon/mock) is allowed, like RPC.
  assert.equal(
    horizonUrlFromEnv({ TOLLGATE_HORIZON_URL: "http://127.0.0.1:8000/" }),
    "http://127.0.0.1:8000");
  assert.equal(assertHorizonUrl("http://localhost:8000"),
    "http://localhost:8000");
  // Junk refuses named, value (provider key) never echoed. A query
  // string is refused too: the base is path-appended
  // (/accounts/…), so ?key=… would silently break every scan.
  for (const bad of ["http://horizon.example.com/SECRETKEY123", "not a url",
                     "https://user:pass@horizon.example.com/",
                     "https://horizon.example.com/#frag",
                     "https://horizon.example.com/?key=SECRETKEY123",
                     "ftp://horizon.example.com"]) {
    assert.throws(() => horizonFromEnv({ TOLLGATE_HORIZON_URL: bad }), (e) => {
      assert.match(e.message, /TOLLGATE_HORIZON_URL/);
      assert.ok(!e.message.includes("SECRETKEY123"), e.message);
      assert.ok(!e.message.includes("pass"), e.message);
      return true;
    });
  }
  assert.throws(() => assertHorizonUrl("http://horizon.example.com/x"),
    /horizonUrl must be https/);

  // fetchDenials really scans the own endpoint (agent + owner
  // histories), and the public default when no option is passed.
  const urls = [];
  await fetchDenials({ agent: AGENT, owner: MERCHANT_OWNER, contractId: VAULT },
    null, { horizonUrl: "https://horizon.example.com/key/",
      fetchImpl: async (u) => { urls.push(u); return emptyPage; } });
  assert.equal(urls.length, 2);
  assert.ok(urls.every((u) => u.startsWith(
    "https://horizon.example.com/key/accounts/")), urls.join(","));
  urls.length = 0;
  await fetchDenials({ agent: AGENT, contractId: VAULT }, null,
    { fetchImpl: async (u) => { urls.push(u); return emptyPage; } });
  assert.ok(urls[0].startsWith(`${HORIZON_URL}/accounts/`), urls[0]);
  // A junk code-level option refuses before any fetch, named.
  await assert.rejects(
    fetchDenials({ agent: AGENT, contractId: VAULT }, null, {
      horizonUrl: "http://horizon.example.com/SECRETKEY123",
      fetchImpl: async () => { throw new Error("must not fetch"); },
    }),
    (e) => /horizonUrl/.test(e.message)
      && !e.message.includes("SECRETKEY123"));

  // indexFleet threads horizonUrl to the denial scan.
  let seen = null;
  const state = { policy: { window_limit: 100n, revoked: false, token: null },
    window: { spent: 0n, effective_spent: 0n }, balance: 0n,
    allowlist: [], merchantCaps: {}, merchantWindows: {}, pending: [] };
  await indexFleet([{ name: "v", contractId: VAULT, agent: AGENT, asset: "XLM" }], {
    horizonUrl: "https://horizon.example.com",
    fetchState: async () => state,
    fetchEvents: async () => [],
    fetchDenialsImpl: async (_e, _c, o) => {
      seen = o.horizonUrl;
      return { denials: [], coverage: { complete: true, pagesFetched: 1,
        truncated: false, error: null, ownerScanned: true } };
    },
  });
  assert.equal(seen, "https://horizon.example.com");

  // Report refuses junk env named at startup, before the registry
  // read / chain scan, and never echoes the provider key.
  await assert.rejects(reportMain([], JUNK), (e) => {
    assert.match(e.message, /TOLLGATE_HORIZON_URL/);
    assert.ok(!e.message.includes("SECRETKEY123"));
    return true;
  });
  // Dashboard boot: junk env exits 2 named instead of binding and
  // scanning denial history through the public endpoint.
  const dash = spawnSync(process.execPath, ["src/dashboard.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, ...JUNK, PORT: "14022" },
    encoding: "utf8", timeout: 15_000,
  });
  assert.equal(dash.status, 2, dash.stdout + dash.stderr);
  assert.match(dash.stderr, /TOLLGATE_HORIZON_URL/);
  assert.ok(!dash.stderr.includes("SECRETKEY123"));
  assert.ok(!dash.stdout.includes("dashboard on"), dash.stdout);

  // A valid dead-loopback Horizon is really used: report against a
  // one-vault registry labels denial coverage incomplete with a
  // fetch failure instead of succeeding via the public endpoint.
  // (RPC reads may fail too — the assertion is only that the
  // Horizon scan hit the dead own endpoint and said so.)
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/tollgate-horizon-`);
  const registry = `${dir}/vaults.json`;
  writeFileSync(registry, JSON.stringify(
    [{ name: "v", contractId: VAULT, agent: AGENT, asset: "XLM" }]));
  const report = await reportMain(
    ["--registry", registry, "--out", `${dir}/out.json`],
    { TOLLGATE_HORIZON_URL: "http://127.0.0.1:1",
      TOLLGATE_RPC_URL: "http://127.0.0.1:1" });
  const cov = report.vaults[0].denialsCoverage;
  assert.equal(cov.complete, false);
  assert.match(cov.error, /Horizon fetch failed/);
});
