// Operate tools (dashboard/report/notify/ttl-keeper + the indexer
// under them) honor TOLLGATE_RPC_URL like MCP does. Before this,
// the env var was silently ignored by every operate entry point:
// an operator who set their own provider for the cron keeper /
// notifier / audit export kept reading through the rate-limited
// public endpoint they thought they had replaced (probe: junk
// plaintext URL, ttl-keeper and notify still read the live chain
// via the public RPC, dashboard bound and indexed, report never
// even took env). Same silently-ignored-config failure as a
// silently ignored guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rpcFromEnv, rpc as publicRpc } from "../src/vault.js";
import { fetchVaultEvents, fetchVaultState, indexFleet } from "../src/indexer.js";
import { main as ttlMain, runKeeper } from "../src/ttl-keeper.js";
import { main as notifyMain } from "../src/notify.js";
import { main as reportMain } from "../src/report.js";

const VAULT = "CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL";
const AGENT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const JUNK = { TOLLGATE_RPC_URL: "http://rpc.example.com/SECRETKEY123" };

test("operate tools honor TOLLGATE_RPC_URL: env routed, junk refused named, unset keeps public default", async () => {
  // Unset / empty / whitespace: public default exactly, no own URL.
  for (const env of [{}, { TOLLGATE_RPC_URL: "" }, { TOLLGATE_RPC_URL: "  " }]) {
    const r = rpcFromEnv(env);
    assert.equal(r.rpcImpl, publicRpc);
    assert.equal(r.rpcUrl, null);
  }
  // Own https provider (trimmed): a distinct server for that URL.
  const own = rpcFromEnv({ TOLLGATE_RPC_URL: " https://rpc.example.com/key " });
  assert.notEqual(own.rpcImpl, publicRpc);
  assert.equal(own.rpcUrl, "https://rpc.example.com/key");
  // Loopback http (local node/mock) is allowed, like the clients.
  assert.equal(
    rpcFromEnv({ TOLLGATE_RPC_URL: "http://127.0.0.1:8000" }).rpcUrl,
    "http://127.0.0.1:8000");
  // Junk refuses named, value (provider key) never echoed.
  for (const bad of ["http://rpc.example.com/SECRETKEY123", "not a url",
                     "https://user:pass@rpc.example.com/", "ftp://rpc.example.com"]) {
    assert.throws(() => rpcFromEnv({ TOLLGATE_RPC_URL: bad }), (e) => {
      assert.match(e.message, /TOLLGATE_RPC_URL/);
      assert.ok(!e.message.includes("SECRETKEY123"), e.message);
      assert.ok(!e.message.includes("pass"), e.message);
      return true;
    });
  }

  // Indexer reads route through a supplied rpcImpl, not the module
  // public server: event scan and state reads both hit the fake.
  const calls = [];
  const fake = {
    getLatestLedger: async () => { calls.push("latest"); return { sequence: 1000 }; },
    getEvents: async () => { calls.push("events"); return { events: [], cursor: null }; },
    getAccount: async () => { calls.push("account"); throw new Error("own-rpc-marker"); },
  };
  const events = await fetchVaultEvents([VAULT], { rpcImpl: fake, lookbackLedgers: 10 });
  assert.deepEqual(events, []);
  await assert.rejects(fetchVaultState({ contractId: VAULT, agent: AGENT, rpcImpl: fake }),
    /own-rpc-marker/);
  assert.ok(calls.includes("latest") && calls.includes("events")
    && calls.includes("account"), calls.join(","));

  // indexFleet threads rpcImpl to every fetcher (state/events/denials).
  const seen = [];
  const state = { policy: { window_limit: 100n, revoked: false, token: null },
    window: { spent: 0n, effective_spent: 0n }, balance: 0n,
    allowlist: [], merchantCaps: {}, merchantWindows: {}, pending: [] };
  await indexFleet([{ name: "v", contractId: VAULT, agent: AGENT, asset: "XLM" }], {
    rpcImpl: fake,
    fetchState: async (e) => { seen.push(e.rpcImpl); return state; },
    fetchEvents: async (_ids, o) => { seen.push(o.rpcImpl); return []; },
    fetchDenialsImpl: async (_e, _c, o) => {
      seen.push(o.rpcImpl);
      return { denials: [], coverage: { complete: true, pagesFetched: 1,
        truncated: false, error: null, ownerScanned: true } };
    },
  });
  assert.deepEqual(seen, [fake, fake, fake]);

  // ttl-keeper passes rpcImpl into check/maintain impls.
  let keeperRpc = null;
  await runKeeper({ vaults: [VAULT], check: true, rpcImpl: fake,
    checkImpl: async (o) => { keeperRpc = o.rpcImpl;
      return { summary: { healthy: true } }; },
    log: () => {} });
  assert.equal(keeperRpc, fake);

  // Every operate CLI refuses junk env named at startup, before any
  // chain read, and never echoes the provider key.
  for (const [name, run] of [
    ["ttl-keeper", () => ttlMain(["--check", "--vault", VAULT], JUNK)],
    ["notify", () => notifyMain(["--once", "--vault", VAULT], JUNK)],
    ["report", () => reportMain([], JUNK)],
  ]) {
    await assert.rejects(run, (e) => {
      assert.match(e.message, /TOLLGATE_RPC_URL/, name);
      assert.ok(!e.message.includes("SECRETKEY123"), name);
      return true;
    }, name);
  }
  // Dashboard boot: junk env exits 2 named instead of binding and
  // indexing through the public endpoint.
  const dash = spawnSync(process.execPath, ["src/dashboard.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, ...JUNK, PORT: "14021" },
    encoding: "utf8", timeout: 15_000,
  });
  assert.equal(dash.status, 2, dash.stdout + dash.stderr);
  assert.match(dash.stderr, /TOLLGATE_RPC_URL/);
  assert.ok(!dash.stderr.includes("SECRETKEY123"));
  assert.ok(!dash.stdout.includes("dashboard on"), dash.stdout);

  // A valid loopback endpoint is really used: ttl-keeper --check
  // against a dead loopback port fails per-vault (connection
  // refused) instead of succeeding via the public endpoint.
  const lines = [];
  const origLog = console.log;
  console.log = (l) => lines.push(String(l));
  try {
    const code = await ttlMain(["--check", "--vault", VAULT],
      { TOLLGATE_RPC_URL: "http://127.0.0.1:1" });
    assert.equal(code, 2);
  } finally { console.log = origLog; }
  assert.match(lines.join("\n"), /tollgate\.ttl\.error/);
  assert.ok(!lines.join("\n").includes("latestLedger"),
    "must not have read the public endpoint: " + lines.join("\n"));
});
