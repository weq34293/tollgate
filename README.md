# Tollgate — policy-bound wallets for AI agents on Stellar


AI agents can pay now (x402, MPP) — but owners have no brakes. Tollgate is
the brake: the owner funds an on-chain **policy vault**, and the agent can
only spend inside the policy — per-transaction cap, human-in-the-loop
approval for large spends (small spends automatic, large ones queue for
the owner's on-chain approval), weighted rolling-window budget,
per-merchant sub-budgets (no single merchant can eat the whole window),
merchant allowlist (default-deny), velocity limit, expiry, one-way revoke,
and agent key rotation.
The agent never holds a key that can move the money on its own; the
Soroban contract checks every spend before any token moves, and every
denial is a typed, machine-readable error code so the agent can
self-correct instead of guessing.

**Live fleet console:** https://weq34293.github.io/tollgate/ (5 vaults, live stats, evidence links)

Built for **Stellar Hacks: Full Orbit** (agent payments × smart-account
policy — the two gaps the official Ideas page names: agent wallets with
real limits, and an agent payments dashboard).

## Verify it in ~1 minute (no keys, no Rust)

Requires **Node ≥ 22.12** (the Stellar SDK's floor; `node --version`):

```bash
npm install            # ~3 s
npm run verify-live    # ~10 s: dry-runs spends against the live testnet
                       # fleet — compliant spend passes, over-cap (#5),
                       # stranger (#6), self-dealing (#13) and
                       # over-approval-threshold (#15) are denied by the
                       # deployed contracts themselves. Ends with
                       # "All live checks passed". The merchant
                       # sub-budget check (#14) is capability-gated and
                       # SKIPs once the capped vault's window has rolled
                       # (its cap equals its per-tx cap, so #14 can only
                       # be isolated after an in-window spend) — the
                       # on-chain #14 denial tx is in "Live on Stellar
                       # testnet" below.
npm test               # 69 JS tests, ~4 s, offline
npm run scenarios      # three owner scenarios replayed offline, <1 s
```

On-chain evidence (contract IDs, explorer links, denial/approval tx
hashes): [Live on Stellar testnet](#live-on-stellar-testnet) below.
Full command list: [How to run](#how-to-run).

## Who it's for — three owners, replayed

`npm run scenarios` replays each owner's traffic (including the attack
traffic) through the policy simulator, which mirrors the contract's
check order exactly. No keys, no network — this is the backtest an
owner runs before funding a vault (`examples/scenarios.js`, asserted
in `test/scenarios.test.js`):

1. **Research agent buying API credits (x402).** 5 units/day, per-tx
   cap 0.5, one data API sub-capped at 2, approval above 0.25. Of 18
   calls: 11 land, 5 deny #14 MERCHANT_CAP_EXCEEDED (that API cannot
   eat the day while global budget remains), 1 big call denies #15
   APPROVAL_REQUIRED and queues for the owner, 1 unapproved API
   denies #6. Small calls never wait for a human.
2. **Shopping agent with a human sign-off tier.** Routine 8-unit order
   lands alone; a 25-unit order denies #15 and executes only after
   the owner's on-chain `approve_spend`; a prompt-injected merchant
   denies #6; a 35-unit order denies #5 — approval can never
   override the hard cap.
3. **Compromised / runaway agent.** 24 units of attack traffic (pay
   itself/owner/vault, pay the attacker, 20 drain attempts through
   the one allowlisted merchant): self-dealing denies #13, attacker
   #6, and only 5 land — **worst-case loss is the 5-unit window
   budget, not the vault balance**. A bare agent key loses everything
   it controls to the same traffic; an agent-side JS guard loses
   everything the moment the agent (or its key) stops cooperating.

## Integrate in an agent (10 lines)

```js
import { VaultClient } from "./src/vault.js";
import * as StellarSdk from "@stellar/stellar-sdk";

const vault = new VaultClient({
  contractId: "CBSPPWJ44S7B5TRQYWGY56G2ASN7AVVZGIW3C227SYYM6HZK2QZIHDF7",
  agentKeypair: StellarSdk.Keypair.fromSecret(process.env.AGENT_SECRET),
});
const r = await vault.spend({ to: merchant, amountXlm: "0.2" });
if (!r.ok && r.denied.code === "APPROVAL_REQUIRED")
  await vault.requestSpend({ to: merchant, amountXlm: "0.2" }); // owner decides
else if (!r.ok) console.log(r.denied); // {errorCode, code, message, fix} — self-correct
```

Denials never throw: every refusal is a typed `{code, message, fix}`
the agent can act on (split the payment, pick another merchant, queue
for approval, stop). Owners watch the fleet in the dashboard and get
approval requests pushed to Slack/Discord (`npm run notify`).

### Or as MCP tools (agent-native)

`npm run mcp` serves Tollgate over the MCP stdio transport
(zero-dependency JSON-RPC, `src/mcp.js`) for Claude Code / Cursor / any
MCP client: `tollgate_simulate` (offline policy backtest, no keys),
`tollgate_check_spend` (dry-run against the live contract),
`tollgate_spend`, `tollgate_request_spend` (queue for owner approval),
`tollgate_pending`. Config is two env vars — `TOLLGATE_VAULT` +
`TOLLGATE_AGENT_SECRET`, or `TOLLGATE_AGENT_PUBLIC` for read-only
check/pending against the live vault with no secret anywhere:

```json
{ "mcpServers": { "tollgate": {
  "command": "node", "args": ["src/mcp.js"],
  "env": { "TOLLGATE_VAULT": "CBSPPWJ44S7B5TRQYWGY56G2ASN7AVVZGIW3C227SYYM6HZK2QZIHDF7",
           "TOLLGATE_AGENT_PUBLIC": "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK" } } } }
```

Live-smoked against the approval-agent vault in read-only mode: a
2 XLM `tollgate_check_spend` returns the contract's typed
`#15 APPROVAL_REQUIRED` denial with its `fix`, and
`tollgate_pending` reads the on-chain queue — no secret involved.

## How it differs (honest comparison, checked 2026-12-17)

Full capability table vs OpenZeppelin, Stellar Policy Pay, Leash
Orbit, AgentVault and Bridle — including where Tollgate is behind
(no native x402 `__check_auth` payer yet, no semantic review, no
external users): [docs/COMPARISON.md](docs/COMPARISON.md).

Spending limits alone are not new, and Tollgate does not claim they
are. Stellar's own x402 guide states the gap plainly: *"There is no
policy layer for x402 on Stellar today. The actual bound on an x402
agent's spending is the balance of the account it pays from, or an
allowance you granted"* ([Stellar docs, updated
2026-10-29](https://developers.stellar.org/docs/tools/cli/agent-cli/guides/pay-for-apis-x402)).
Tollgate is that missing buyer-side policy layer, as a finished
combination rather than a single cap:

| Alternative | What it enforces | What Tollgate adds |
|---|---|---|
| Bare agent key / x402 facilitator | Settlement only; bound = account balance | Every limit below, checked by the vault before tokens move |
| `stellar token approve` allowance | Total amount + expiry, on-chain | Per-tx cap, rolling window, allowlist + per-merchant sub-budgets, velocity, approval queue, typed denials, dashboard |
| OpenZeppelin smart-account `spending_limit` policy ([docs](https://docs.openzeppelin.com/stellar-contracts/accounts/policies)) | Rolling-window amount cap per token, signer revoke/expiry | Merchant allowlist + sub-budgets, tx-count velocity (an amount cap alone allows 1,000 tiny payments), human approval queue above a threshold, agent-facing `{code,message,fix}` denials, fleet dashboard + notifier |
| Seller-side tools (TollPay, Cards402 — prior Stellar Hacks winners) | How a service charges / how an agent gets a card | The buyer-side brake: what this agent may pay, to whom, how fast, and when a human must sign off |
| Off-chain policy wrappers | Advisory checks in agent-side code | Enforcement the agent cannot bypass by skipping the wrapper; parallel spends cannot race a stale counter |

Trust model, stated plainly: the agent key can only call `spend` /
`request_spend` on its vault — worst case is the window budget
(scenario 3 above), and the owner can pause, rotate the agent key,
or revoke one-way and withdraw. The owner key is the root of trust
(it sets policy and approves large spends); there is no backend
executor and no off-chain verdict in the payment path — the contract
decides, on-chain, in a fixed check order. The contract is
unaudited and testnet-only today; small caps are the intended
starting point, not a mainnet treasury (full model in
[SECURITY.md](SECURITY.md)). (Not affiliated with the
same-named x402 facilitator proposal in SCF; this Tollgate is the
policy vault.)

## Live on Stellar testnet

- Latest hardened policy vault: `CBSPPWJ44S7B5TRQYWGY56G2ASN7AVVZGIW3C227SYYM6HZK2QZIHDF7`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CBSPPWJ44S7B5TRQYWGY56G2ASN7AVVZGIW3C227SYYM6HZK2QZIHDF7))
  — the approval-agent of the 5-agent fleet below, deployed by
  `bash scripts/deploy-fleet.sh` on the current contract code:
  human-in-the-loop approval queue (#15: threshold 1 XLM, per-tx cap
  2.5 XLM, window 5 XLM; small spends automatic, large spends need the
  owner's on-chain approval). Live proof: 0.5 XLM auto-spend tx
  `6ce1a7ac449900482b1be83e89756d62ebabb6d4b19d7ca7c63aa59d2d09bb47`,
  the agent's direct 2 XLM spend rejected on-chain with #15
  APPROVAL_REQUIRED (failed tx
  `e57fcc50ef564688cee8033341dfa67204da79ebbdc98f4b4a6e16bc62503d18`),
  queued via `request_spend` (tx
  `fbdfb9639f83fea2f4fa5f7a3a3c757124b7f50d06949589d4abc9e892553fc0`),
  executed by owner `approve_spend` (tx
  `806b3efe188bc726cc3c07120e1c9ff28d33531ae4ed8d295db371579e02a8bb`),
  and a second 2 XLM request owner-rejected (tx
  `cb5e92b6585460b4abf3dc0de8e7d212c5e2a181aee796c890ff74415f46023d`).
  Evidence in `demo/approval-deployment.json`; a standalone approval
  vault can also be deployed with `bash scripts/deploy-approval.sh`.
  Fleet capped-agent: `CDJZHIIKZKAZCEV5SR3LPYDX74DBY3CNVFZMHV7WPELSAS5GWQX5BHJK`
  — per-merchant sub-budget live in the fleet (#14: merchant cap
  2 XLM inside a 5 XLM global window; compliant 1.5 XLM spend tx
  `2a28c840c3cc9d8cc949386644d967513351d5c382efa122ece8295891aa32f2`,
  then the agent's next 1 XLM to the same merchant — global window
  only 2.5 of 5 XLM — rejected on-chain with #14, failed tx
  `98aadaf0542330a4de27e2a012d6f668d1b655e312f32708a912419dcd97819b`).
  Previous hardened vault: `CAAZAUZRS42KPUHXAULEIPKTSAIIGE2ISZRVKJVEKND5VWL2QQAZ6DO3`
  — per-merchant sub-budgets (#14: the owner caps what one merchant may
  take per rolling window inside the global budget; spends already made
  count against a cap set/lowered mid-window, and removing/re-adding a
  merchant clears its cap but not its spent bucket, so the sub-budget
  cannot be laundered). Live proof: compliant 1.5 XLM spend tx
  `b7d5bbca6ab6b63e924f59b5084ec3bc65a73568013caf451bf4f8150014e051`,
  owner set that merchant's cap to 2 XLM (tx
  `dad9f9cdceeff941bcaedd32bc5650f36fccd0704b47544aad08653634de84bf`),
  and the agent's next 1 XLM to the same merchant — inside the global
  window (2.5 of 5 XLM) — was rejected on-chain with #14 (failed tx
  `8e3379cb7b497ba25927f8731d34553681f441e156594172381188bcf3b1766c`).
  Previous hardened vault: `CAWQCYEOL7LVHCS4BPOQ2RMUAGNLFZEWO3IYGOMTOG6M5L7BQPOGDBZS`
  — self-dealing guard (#13: the agent can never pay itself, the owner,
  the vault, or the token contract, and none of them can be allowlisted;
  owner == agent is rejected at construction), allowlist capped at 64
  merchants, past-expiry policies rejected at construction/update, every
  owner action emits an audit event. The owner can rotate a compromised
  agent key without redeploying or resetting the budget: rotation tx
  `29aeb09dce37a97713b142adb3e623150153adad0dedaaf5ba66670ee8902db0`,
  the old agent's next spend failed on-chain (auth, tx
  `ac8c095866d58dbdfd581a05f64c829cb402603a55ceb7b0e394a8781f56d332`),
  and the new agent's spend landed with the window total inherited
  (1 + 1 = 2 XLM, tx
  `36c74bffe32c2420fc50f21f50029171e463d9412783bef97e656c25c2496bde`).
  First vault: `CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL`
- Compliant agent spend: tx `2f733f179bc2ea654bab305e199bbc7b1a29f6f10cc189fdb81df386b28b2323`
- x402 merchant paid through the vault: tx `c2393acc2e6d179dab17d04771013c10855012bee643ebf20c431d20e038cd15`
- Full enforcement run (deploy → fund → spend → over-cap/stranger/window/
  post-revoke denials): `bash scripts/deploy-testnet.sh` (writes ids to
  `demo/vault-deployment.json`)
- 5-agent fleet (research / shopping / api-USDC / capped /
  approval-agent), every vault on the current contract code, indexed
  live by the dashboard: 9 spends landed, 7 denials stopped on-chain
  as failed txs, 1 owner-approved large spend, 0 pending. One script
  redeploys the whole fleet from scratch (always rebuilds the wasm
  first, writes the complete registry — no vault is left behind by a
  redeploy). Registry `demo/vaults.json`, USDC evidence
  `demo/usdc-demo.json`, redeploy with `bash scripts/deploy-fleet.sh`.

![Tollgate fleet dashboard](docs/assets/dashboard-fleet.png)

## How to run

```bash
npm install
npm run verify-live         # no keys/toolchain (Node >= 22.12): live fleet
                            # denies over-cap, stranger, self-dealing (#13,
                            # every XLM vault) + over-threshold (#15);
                            # merchant sub-budget (#14) is capability-gated
                            # and SKIPs after the capped vault's window
                            # rolls (see top of README; #14 denial tx is
                            # in "Live on Stellar testnet"). SKIP, never
                            # fake PASS
npm test                    # 69 JS tests: policy, stroops, simulator, indexer, notifier, scenarios, MCP
npm run scenarios           # three owner scenarios replayed offline (above)
bash scripts/setup-toolchain.sh   # official Rust + Stellar CLI (once)
cd contracts/policy-vault && cargo test   # 46 contract tests
cd ../.. && bash scripts/deploy-approval.sh # approval-queue demo (above)
bash scripts/deploy-testnet.sh  # deploy + enforcement demo
TOLLGATE_KEEP_LIVE=1 bash scripts/deploy-testnet.sh
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run vault-demo
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run x402-demo
bash scripts/deploy-fleet.sh  # 5-agent fleet: XLM + USDC + sub-budget + approval, denials on-chain
npm run dashboard           # http://localhost:4020 (fleet, live-indexed)
npm run mcp                 # MCP stdio server (simulate/check/spend/request/pending)
npm run notify -- --once    # approval notifier: one poll of the live vault
npm run notify -- --once --vault C… --vault C…
                            # watch several vaults in one process
                            # (--vault repeats / comma-separates,
                            #  polled concurrently)
npm run notify -- --once --vault C… --vault C… \
  --webhook C…=https://hooks.slack.com/… \
  --webhook https://example.test/hook
                            # dedicated webhook for one vault,
                            # global fallback for the rest
                            # (TOLLGATE_NOTIFY_WEBHOOKS=C…=<url>,C…=<url>)
TOLLGATE_NOTIFY_WEBHOOK=https://hooks.slack.com/… npm run notify -- --interval 15
                            # resident watcher: JSON-lines + webhook POST
                            # on every requested/approved/rejected event;
                            # Slack/Discord URLs get native payloads
```

## Architecture

- `contracts/policy-vault/` — Soroban contract (Rust, SDK 30). Vault holds
  funds; `spend` checks revoked → paused → expired → amount → per-tx cap →
  self-dealing (#13) → allowlist → window budget → merchant sub-budget
  (#14) → velocity → balance → approval threshold (#15), in that order,
  and the first failure is the returned error code (1–18; #12 =
  allowlist over the 64-merchant cap, duplicates deduped; #16/#17/#18 =
  pending request not found / expired / queue full). The threshold is
  checked last so #15 means "valid in every other respect, a human
  just has to say yes": the agent then calls `request_spend`, which
  re-runs every other check before queueing (max 32 pending, ~1 day
  expiry, monotonic ids, reserves no budget), and owner `approve_spend`
  re-validates against current policy/budget before executing with
  exactly the same accounting as an automatic spend. Threshold 0
  disables approvals (legacy behavior). Per-merchant buckets live in
  persistent storage with their own TTL bumps and decay with the same
  weighted two-bucket rule as the global window. Owner actions (deposit,
  withdraw, pause/unpause, limit updates, allowlist edits, merchant
  cap sets) all emit
  audit events (incl. `agent_rot` on agent key rotation — window spent
  and paused state carry over, a revoked vault cannot be resurrected by
  rotating, and the new agent is auto-removed from the allowlist), and
  an expiry ledger in the past is rejected at
  construction and on update instead of bricking the vault. The window is
  ledger-based (~17,280 ledgers/day) and weighted-rolling: the previous
  window's spend decays linearly across the current one, so spending the
  full limit at a window boundary does not restore a full limit one
  ledger later. Amounts are i128 stroops, state updates before
  transfer, and the chain serializes calls — parallel spends cannot both
  pass against a stale total, and a restart cannot reset the budget.
- `src/vault.js` — JS client. Structured denials `{code, message, fix}`
  (#15's fix routes the agent to `requestSpend`), exact stroops
  conversion (rejects >7 decimals), `checkSpend` dry-run,
  `requestSpend` / `approveSpend` / `rejectSpend` / `getPending`
  approval helpers, `setMerchantCap` / `getMerchantCap` sub-budget
  helpers.
- `src/simulate.js` — policy simulator: replay historical/simulated agent
  traffic against a policy before funding it; mirrors contract semantics
  including per-merchant sub-budgets (`policy.merchantCaps`) and the
  approval threshold (`policy.approvalThreshold`).
- `src/policy.js` — off-chain policy mirror (default-deny allowlist).
- `demo/x402-merchant.js` — 402 paid API settled through the vault:
  quote → policy-checked on-chain spend → retry with tx proof → resource.
- `src/indexer.js` — event indexer: Soroban spend + owner audit events
  (incl. `m_cap`) + approval trail (`requested`/`approved`/`rejected`)
  + Horizon failed
  transactions (denials, with typed codes replayed via `check_spend`) +
  live policy/window/balance/merchant-cap/pending-queue reads per
  vault (older vaults read as no sub-budgets / empty queue, never an
  error).
- `src/dashboard.js` — zero-dependency fleet dashboard (HTML + /api/fleet),
  showing each capped merchant's sub-budget used / cap, the approval
  threshold, the live pending queue, and approval outcomes.
- `src/notify.js` — approval notifier, the push half of human-in-the-loop:
  an approval queue only helps if the owner learns a large spend is
  waiting, so this watcher polls the vaults' requested/approved/rejected
  events plus each live pending queue and notifies the owner — structured
  JSON lines on stdout always, plus an optional webhook POST with
  retries. One process watches several vaults (`--vault` repeats and
  comma-separates, `TOLLGATE_VAULT` lists them comma-separated) and
  polls them concurrently (`Promise.allSettled`), each against its
  own dedupe/baseline state; one vault's RPC failure is reported,
  left unseeded for the next poll, and never blocks or delays the
  others, and per-vault results merge in vault-list order into one
  atomic state write. Each vault can have a dedicated webhook
  (`--webhook <vault>=<url>`, repeatable, or
  `TOLLGATE_NOTIFY_WEBHOOKS=<vault>=<url>,<vault>=<url>`); vaults
  without one fall back to the global webhook (`--webhook <url>` /
  `TOLLGATE_NOTIFY_WEBHOOK`, the original single-webhook form). A
  dedicated route naming a vault that is not being watched, or any
  malformed webhook value, fails loudly at startup instead of being
  silently ignored. The webhook payload adapts to each target
  endpoint: `hooks.slack.com` gets Slack `text`/`blocks`,
  `discord.com/api/webhooks` gets Discord `content`/`embeds`, anything
  else the generic notification JSON — detected per target URL, so a
  Slack vault and a Discord vault coexist — and
  `TOLLGATE_NOTIFY_FORMAT=slack|discord|json` overrides detection for
  every target —
  every format carries vault, request id, amount, merchant, expiry
  ledger, tx, and the exact `approve_spend` / `reject_spend` commands.
  Delivery is at-least-once: an event is marked seen in the dedupe state
  file (`~/.tollgate/notify-state.json`, `--state` to move it) only after
  delivery succeeds, so a webhook outage retries next poll instead of
  dropping the one notification that matters, and restarts never
  re-notify. First run seeds from history silently (already-decided
  requests are not news) except requests still pending; `--once` polls
  once for cron, `--interval <sec>` runs resident. Live
  proof on the previous approval vault
  `CD5VOSFDIK3XHGXSNHV2N2KIYYREXSEWPJOSYAVYSFWHXQHVPZSVJSMA`:
  baseline `--once` read its 4 historical
  approval events and notified 0; a fresh 2 XLM `request_spend`
  (request #3, tx
  `6a1c9d5e5e55151d05210be0c355d28ba11104ab0ad6252264ed07ed39e98d75`)
  triggered exactly one notification (re-run: 0, deduped), and the
  owner's reject (tx
  `295013fd054ee2ab52bb532263b83577905cdbdf317e6939b86ee5e27440c543`)
  notified on console and webhook, queue back to empty. Multi-vault
  live proof: one `--once` over that vault plus the previous hardened
  sub-budget vault seeded both baselines independently (6 approval events / 0),
  notified 0, and a comma-separated re-run also notified 0 — the older
  vault's unreadable pending queue (pre-approval contract) warned
  without affecting the other vault. Per-vault routing live proof:
  the same two vaults polled concurrently with a dedicated webhook
  for the approval vault plus a global fallback (both pointed at a local
  fake server) seeded both baselines, notified 0 twice, exit 0, and
  a dedicated route naming an unwatched vault exited 1 with a loud
  config error.
- `demo/force-denials.js` — force-submit denied spends so enforcement
  leaves an on-chain audit trail (normal clients simulate and never send).
- USDC runs through the SEP-41 Stellar Asset Contract; the demo uses a
  test issuer so judges can reproduce it with one script — Circle USDC on
  mainnet is a token-address config change, not a code change.

## Why on-chain enforcement

A JS guard is a gentleman's agreement: the agent holds the key and can
bypass the check, parallel payments race the budget, and a restart zeroes
the counters. Tollgate moves enforcement into the vault contract — the
brake holds even against a buggy or compromised agent. The owner can
pause, tighten limits, cap a single merchant's sub-budget, require
human approval above a threshold, rotate a
compromised agent key, or revoke
(one-way) and withdraw at any time.
