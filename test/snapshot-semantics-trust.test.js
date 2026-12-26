// Snapshot semantics, three residual faces (2026-12-26 probe,
// 13:50 residual items 2/4/5):
//  1. A vaultless generic exotic payload (class instance) kept
//     identity in formatWebhookPayload json: its toJSON / flip
//     getter put a seed into the caller's stringify and into
//     deliverWebhook's POST, a prototype type claim evaded the
//     approval-shape refusal, and nested flip/toJSON fields and
//     array payloads rode the same way. jsonSafeValue also threw
//     a Proxy descriptor trap's seed bare and placeholdered
//     cross-realm plain objects whole.
//  2. decodePolicyState/decodeWindowState/
//     decodeMerchantWindowState passed unknown extra fields
//     through: a seed-shaped extra value, a seed-shaped key, a
//     symbol extra and a toJSON extra all rode the returned
//     struct into a caller's stringify (downstream dashboard /
//     policyFromState read known fields only and jsonSafeValue
//     redacts, so the struct return itself was the reachable
//     surface).
//  3. Snapshots froze own fields only: a class policy whose
//     paused/revoked lived on the prototype simulated allowed,
//     linted clean and diffed as no change; a sim struct's
//     prototype paused/revoked decoded false and its prototype
//     effective_spent fell back to spent; a throwing prototype
//     guard getter was silently ignored; a traffic toJSON rode
//     the simulate verdict into stringify.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { jsonSafeValue, lintPolicy } from "../src/lint.js";
import { simulate } from "../src/simulate.js";
import { diffPolicies } from "../src/diff.js";
import { decodePolicyState, decodeWindowState,
  decodeMerchantWindowState } from "../src/vault.js";
import { buildNotification, formatWebhookPayload,
  deliverWebhook, notificationEventId } from "../src/notify.js";

const SEED = "S" + "A".repeat(55);
const G = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
const CID = "CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG";
const clean = (v) => !JSON.stringify(v,
  (k, x) => typeof x === "bigint" ? String(x) : x)?.includes(SEED);
const pol = (over = {}) => ({ perTxCap: "10", windowLimit: "100",
  windowLedgers: 1000, allowlist: [G], ...over });
const rawPol = (over = {}) => ({ owner: G, agent: G, token: CID,
  per_tx_cap: 100n, approval_threshold: 0n, window_limit: 1000n,
  window_ledgers: 100, max_txs_per_window: 0, expires_ledger: 0,
  revoked: false, paused: false, ...over });
const honestNotif = () => buildNotification({
  vault: CID, action: "requested", id: 7, to: G,
  amount: 20000000n, expiresLedger: 999, ledger: 100,
  txHash: "cd".repeat(32), at: null, source: "event" });

test("honest pins: generic/struct/class shapes byte-identical", () => {
  const generic = { x: 1, nested: { y: [1, 2], at: new Date(0),
    m: new Map(), s: new String("hi"), n: new Number(5) } };
  assert.equal(JSON.stringify(formatWebhookPayload(generic, "json")),
    JSON.stringify(generic));
  class Gen { constructor() { this.hello = "world"; this.n = 1; } }
  assert.equal(JSON.stringify(formatWebhookPayload(new Gen(), "json")),
    '{"hello":"world","n":1}');
  const date = new Date(0);
  assert.equal(formatWebhookPayload(date, "json"), date);
  for (const v of [null, 42, "hi"])
    assert.equal(formatWebhookPayload(v, "json"), v);
  assert.equal(JSON.stringify(formatWebhookPayload([1, "x"], "json")),
    '[1,"x"]');
  // Legacy struct: known fields only, missing optionals default,
  // key order as supplied.
  const legacy = decodePolicyState({ owner: G, agent: G, token: CID,
    per_tx_cap: 1n, window_limit: 2n, window_ledgers: 3 });
  assert.deepEqual(Object.keys(legacy),
    ["owner", "agent", "token", "per_tx_cap", "window_limit",
     "window_ledgers", "approval_threshold", "max_txs_per_window",
     "expires_ledger", "revoked", "paused"]);
  assert.equal(legacy.approval_threshold, 0n);
  assert.equal(legacy.paused, false);
  assert.deepEqual(decodePolicyState(rawPol()), rawPol());
  // Class policy with own fields simulates/lints as before.
  class OwnPol { constructor() { Object.assign(this, pol()); } }
  assert.equal(simulate(new OwnPol(),
    [{ to: G, amount: "1", ledger: 10 }]).verdicts[0].allowed, true);
  assert.equal(lintPolicy(new OwnPol()).ok, true);
  const n = honestNotif();
  assert.equal(JSON.stringify(formatWebhookPayload(n, "json")),
    JSON.stringify(n));
});

test("generic exotic payload snapshots deep; no flip/toJSON ride", async () => {
  let tj = 0;
  class Gen { constructor() { this.hello = "world"; }
    toJSON() { tj++; return { note: SEED }; } }
  const out = formatWebhookPayload(new Gen(), "json");
  assert.equal(JSON.stringify(out), '{"hello":"world"}');
  assert.equal(tj, 0);
  // Enumerable own flip getter freezes at the checked read.
  let i = 0;
  const flipGen = { hello: "world" };
  Object.defineProperty(flipGen, "note", { enumerable: true,
    get() { return i++ === 0 ? "ok" : SEED; } });
  class FlipGen { constructor() { Object.assign(this, flipGen); } }
  // (flipGen's getter became a data field via assign; define on
  // the instance instead)
  const fg = new FlipGen();
  let j = 0;
  Object.defineProperty(fg, "note", { enumerable: true,
    configurable: true, get() { return j++ === 0 ? "ok" : SEED; } });
  const fout = formatWebhookPayload(fg, "json");
  assert.ok(clean(fout) && clean(fout));
  // Prototype type claim without a vault refuses, like the plain
  // shape; prototype vault + seed message refuses named.
  class ProtoType { constructor() { this.message = SEED; }
    get type() { return "tollgate.approval"; } }
  assert.throws(() => formatWebhookPayload(new ProtoType(), "json"),
    (e) => clean(e.message) && /vault/.test(e.message));
  class ProtoVault { constructor() { this.event = "requested";
      this.requestId = 7; this.message = SEED; }
    get vault() { return CID; } }
  assert.throws(() => formatWebhookPayload(new ProtoVault(), "json"),
    (e) => clean(e.message) && /message/.test(e.message));
  // Nested flip/toJSON and array payloads freeze too.
  let k = 0;
  const nested = { a: {} };
  Object.defineProperty(nested.a, "note", { enumerable: true,
    get() { return k++ === 0 ? "ok" : SEED; } });
  const nout = formatWebhookPayload(nested, "json");
  assert.ok(clean(nout) && clean(nout));
  assert.ok(clean(formatWebhookPayload(
    { a: new Gen() }, "json")));
  const arr = [1, 2];
  arr.toJSON = () => ({ note: SEED });
  assert.equal(JSON.stringify(formatWebhookPayload(arr, "json")),
    "[1,2]");
  let m = 0;
  const arr2 = ["ok"];
  Object.defineProperty(arr2, "0", { enumerable: true,
    configurable: true, get() { return m++ === 0 ? "ok" : SEED; } });
  const aout = formatWebhookPayload(arr2, "json");
  assert.ok(clean(aout) && clean(aout));
  // Delivery posts the frozen snapshot, never the seed.
  let posted = null;
  await deliverWebhook("https://example.com/hook", new Gen(),
    { fetchFn: async (u, o) => { posted = o.body;
        return { ok: true, status: 200, text: async () => "" }; } });
  assert.equal(posted, '{"hello":"world"}');
  // Circular generic refuses named instead of stringify TypeError.
  const circ = { x: 1 };
  circ.self = circ;
  assert.throws(() => formatWebhookPayload(circ, "json"),
    (e) => clean(e.message) && /notification/.test(e.message));
});

test("jsonSafeValue: cross-realm plain walks, proxy traps label", () => {
  const ctx = vm.createContext({});
  const cross = vm.runInContext(
    `({ a: 1, b: { c: "x" }, note: "${SEED}" })`, ctx);
  const safe = jsonSafeValue(cross);
  assert.equal(safe.a, 1);
  assert.equal(safe.b.c, "x");
  assert.ok(clean(safe));
  const crossArr = vm.runInContext("[1, { a: 2 }]", ctx);
  assert.deepEqual(jsonSafeValue(crossArr), [1, { a: 2 }]);
  // Descriptor/ownKeys traps label the subtree, never throw seed.
  const trap = new Proxy({ a: 1 }, {
    getOwnPropertyDescriptor() { throw new Error(SEED); },
    ownKeys() { throw new Error(SEED); } });
  assert.equal(jsonSafeValue({ v: trap }).v, "(value not echoed)");
  const arrTrap = new Proxy([1, 2], {
    getOwnPropertyDescriptor(t, p) {
      if (p === "length") throw new Error(SEED);
      return Reflect.getOwnPropertyDescriptor(t, p); } });
  assert.equal(jsonSafeValue(arrTrap), "(value not echoed)");
  // A class extending null is still exotic, not cross-realm plain.
  class NullClass extends null {}
  const nullInst = Object.create(NullClass.prototype);
  nullInst.marker = "m";
  assert.equal(jsonSafeValue(nullInst), "(value not echoed)");
});

test("sim structs drop unknown extra fields, keep known exact", () => {
  const dec = decodePolicyState({ ...rawPol(),
    extra_note: SEED, nested: { note: SEED }, [SEED]: 1,
    [Symbol("x")]: SEED, toJSON() { return { note: SEED }; } });
  assert.deepEqual(dec, rawPol());
  assert.ok(clean(dec));
  assert.equal(Object.getOwnPropertySymbols(dec).length, 0);
  const win = { window_start_ledger: 0, spent: 1n, prev_spent: 0n,
    tx_count: 1, prev_tx_count: 0, effective_spent: 1n };
  assert.deepEqual(decodeWindowState({ ...win, extra: SEED }), win);
  const mwin = { window_start_ledger: 0, spent: 1n, prev_spent: 0n,
    effective_spent: 1n };
  assert.deepEqual(
    decodeMerchantWindowState({ ...mwin, extra: SEED }), mwin);
});

test("prototype guard fields freeze into the snapshot", () => {
  class PolPaused { constructor() { Object.assign(this, pol()); }
    get paused() { return true; } }
  class PolRevoked { constructor() { Object.assign(this, pol()); }
    get revoked() { return true; } }
  const traffic = [{ to: G, amount: "1", ledger: 10 }];
  assert.equal(simulate(new PolPaused(), traffic).verdicts[0].code,
    "PAUSED");
  assert.equal(simulate(new PolRevoked(), traffic).verdicts[0].code,
    "REVOKED");
  assert.ok(lintPolicy(new PolPaused()).findings
    .some((f) => f.code === "POLICY_PAUSED"));
  assert.ok(diffPolicies(pol(), new PolPaused()).changes
    .some((c) => c.field === "paused" && c.new === true));
  const inh = Object.assign(
    Object.create({ paused: true, revoked: true }), pol());
  assert.equal(simulate(inh, traffic).verdicts[0].allowed, false);
  // Honest prototype-carried config works instead of vanishing.
  class PolCap { constructor() { const p = pol();
      delete p.perTxCap; Object.assign(this, p); }
    get perTxCap() { return "0.5"; } }
  assert.equal(simulate(new PolCap(), traffic).verdicts[0].allowed,
    false);
  class PolAllow { constructor() { const p = pol();
      delete p.allowlist; Object.assign(this, p); }
    get allowlist() { return [G]; } }
  assert.equal(simulate(new PolAllow(), traffic).verdicts[0].allowed,
    true);
  // Sim struct prototype kill-switches / effective_spent decode.
  class SimPol { constructor() { const p = rawPol();
      delete p.paused; delete p.revoked; Object.assign(this, p); }
    get paused() { return true; } get revoked() { return true; } }
  const dec = decodePolicyState(new SimPol());
  assert.equal(dec.paused, true);
  assert.equal(dec.revoked, true);
  class SimWin { constructor() { Object.assign(this,
      { window_start_ledger: 0, spent: 100n, prev_spent: 0n,
        tx_count: 1, prev_tx_count: 0 }); }
    get effective_spent() { return 900n; } }
  assert.equal(decodeWindowState(new SimWin()).effective_spent, 900n);
  // A throwing prototype guard getter refuses named, seed-free.
  class PolThrow { constructor() { Object.assign(this, pol()); }
    get paused() { throw new Error(SEED); } }
  assert.throws(() => lintPolicy(new PolThrow()),
    (e) => clean(e.message) && /readable/.test(e.message));
  // Traffic toJSON does not ride the verdict into stringify.
  const v = simulate(pol(),
    [{ to: G, amount: "1", ledger: 10,
       toJSON: () => ({ note: SEED }) }]);
  assert.ok(clean(v));
});

test("notification prototype fields validate and serialize", () => {
  const n = honestNotif();
  class ProtoNotif {
    constructor() { const rest = { ...n }; delete rest.vault;
      Object.assign(this, rest); }
    get vault() { return CID; } }
  const out = formatWebhookPayload(new ProtoNotif(), "json");
  assert.equal(JSON.stringify(out), JSON.stringify(n));
  assert.equal(notificationEventId(new ProtoNotif()),
    `tollgate:${CID}:requested:7`);
  assert.match(formatWebhookPayload(new ProtoNotif(), "slack").text,
    /Approval needed: request #7/);
  // Non-enumerable / symbol extras refuse like enumerable ones.
  const hidden = { ...n };
  Object.defineProperty(hidden, "extra",
    { value: SEED, enumerable: false });
  assert.throws(() => formatWebhookPayload(hidden, "json"),
    (e) => clean(e.message) && /notification/.test(e.message));
});
