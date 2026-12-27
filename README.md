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

Agent-payment tools answer "how does the agent pay?" Tollgate answers
"what is the agent allowed to pay?" — a buyer-side policy layer for x402
on Stellar (Stellar's own x402 guide: ["There is no policy layer for
x402 on Stellar today"](https://developers.stellar.org/docs/tools/cli/agent-cli/guides/pay-for-apis-x402)),
enforced inside the vault contract, not in agent-side code.
Per-merchant sub-budgets + on-chain velocity + dead-guard policy linter
+ typed self-correcting denials + live fleet dashboard with approval
notifier — unmatched as a combination among the rivals re-checked
2026-12-25 ([docs/COMPARISON.md](docs/COMPARISON.md)). Testnet today, unaudited, zero external
users yet; every claim below is runnable or on-chain.

**Live fleet console:** https://weq34293.github.io/tollgate/ (5 vaults, live stats, evidence links)

Built for **Stellar Hacks: Full Orbit** (agent payments × smart-account
policy — the two gaps the official Ideas page names: agent wallets with
real limits, and an agent payments dashboard).

## Verify it in ~2-4 minutes (no keys, no Rust)

**886 JS tests + 67 contract tests + 8 MCP tools**, a 5-vault fleet
live on Stellar testnet, and every claim below checkable from this
repo. Requires **Node ≥ 22.12** (the Stellar SDK's floor;
`node --version`). Only `npm ci` (npm registry) and the optional
step 2 (Stellar testnet RPC/Horizon) need internet; step 1 is fully
offline, so a slow testnet can never block the proof.

**Step 1 — offline proof (~1-3 min after install, by machine):**

```bash
git clone https://github.com/weq34293/tollgate && cd tollgate
npm ci                 # seconds (network: npm registry)
npm test               # expect: tests 886, pass 886, fail 0
                       # (~1-3 min by machine; 168 s measured
                       # 2026-12-27 on a 1.5-CPU shared VM)
npm run scenarios      # three owners replayed; the third scenario's
                       # summary line starts "=> 5 allowed, 19 denied"
                       # and ends "spent 5 of 24 attempted" (~2 s;
                       # an "Expected:" line follows it)
npm run quickstart     # buyer loop vs a local 402 merchant; last line
                       # starts "=> 3 resources bought" and contains
                       # "1 purchase waiting on the owner" (~2 s)
```

**Step 2 — the deployed contracts deny it themselves (network,
~10-30 s):**

```bash
npm run verify-live    # dry-runs spends against the live testnet fleet:
                       # compliant spend passes; over-cap (#5), stranger
                       # (#6), self-dealing (#13) and over-threshold
                       # (#15) are denied by the deployed contracts.
                       # Expect the last line to start:
                       # "All live checks passed:"
```

Two honest caveats in step 2: the merchant sub-budget check (#14)
SKIPs once the capped vault's window has rolled (the on-chain #14
denial tx is in [Live on Stellar testnet](#live-on-stellar-testnet)
below), and the native x402 evidence is verified there too —
settle/denial txs on Horizon plus a bogus-signer entry rejected
inside the deployed vault's `__check_auth`.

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
   #6, and only 5 land — **worst-case loss is bounded by the window
   budget (5 units here; the weighted rolling window means any
   trailing window-length span can release under 2x the limit,
   never the vault balance)**. A bare agent key loses everything
   it controls to the same traffic; an agent-side JS guard loses
   everything the moment the agent (or its key) stops cooperating.

Copyable starting points for owners 1 and 2: `examples/policy-research.json`
and `examples/policy-shopping.json` — example templates derived from the
runnable scenarios above (same caps, sub-budget and approval tiers; not
user data), lint-clean as shipped; copy one and replace the example
merchant/owner/agent addresses and amounts with your own.

Who adopts this, in what order, what it costs today (vault funding is
the budget, not a fee; Tollgate charges nothing — no hosted service, no
fee switch), the unvalidated hosted-console pricing hypothesis, and the
mainnet readiness gates (external audit first): [docs/ADOPTION.md](docs/ADOPTION.md).
Zero external users today; that page says so in its first paragraph.

## Integrate in an agent (10 lines)

Try the buyer loop first with no keys and no chain:
`npm run quickstart` (`examples/buyer-quickstart.js`) runs a local
402 merchant against the policy simulator and shows the agent
self-correcting on typed denials — merchant sub-budget exhausted
(#14) falls back to a backup merchant, an over-threshold purchase
(#15) queues for the owner, an unallowlisted merchant (#6) is
refused outright. The merchant verifies each proof against a
payment ledger (the chain stand-in) bound to the quote's
payTo/amount/asset and single-use — a forged, precomputed or
cross-resource proof is a 402, and a mismatch does not burn the
proof. Going live swaps the offline gate for
`VaultClient.spend` below; the denial handling is identical.
For native x402 through a facilitator, `payViaFacilitator`
(`src/facilitator.js`) is the one-call buyer path: policy preflight →
`/verify` → policy re-check → `/settle`: policy refusals return the
same typed denial as `spend`, facilitator refusals a stage + reason,
and a settle whose outcome cannot be known is flagged
`outcomeUnknown` (reconcile before retrying — a blind retry can
double-pay). The re-check closes most of the verify/settle race
(docs/NATIVE-X402.md gap 4); the path is adversarially tested
against malformed/hostile facilitator responses
(`test/facilitator-pay-adversarial.test.js`).

```js
import { VaultClient } from "./src/vault.js";
// Installed as a package (git dependency / npm), the same surface is
// the package root — `import { VaultClient, simulate, lintPolicy,
// payViaFacilitator } from "tollgate"` — with subpaths
// (tollgate/simulate, /lint, /diff, /recommend, /facilitator,
// /x402-auth, /intent, /deploy-vault), each with its own TypeScript
// declarations (src/*.d.ts, drift-guarded against the runtime surface).
import * as StellarSdk from "@stellar/stellar-sdk";

const vault = new VaultClient({
  contractId: "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X",
  agentKeypair: StellarSdk.Keypair.fromSecret(process.env.AGENT_SECRET),
});
const r = await vault.spend({ to: merchant, amountXlm: "0.2" });
if (!r.ok && r.denied.code === "APPROVAL_REQUIRED")
  await vault.requestSpend({ to: merchant, amountXlm: "0.2" }); // owner decides
else if (!r.ok) console.log(r.denied); // {errorCode, code, message, fix} — self-correct
```

Purpose binding, deterministically: the contract bounds how much
and to whom, but cannot know what a payment is *for*. `checkIntent`
(`src/intent.js`, `tollgate/intent`) lets the owner declare each
allowlisted merchant's purpose — category, optional resource hosts,
optional per-intent ceiling — and denies, with the same typed
`{code, message, fix}` shape, a payment whose declared intent
mismatches (`INTENT_CATEGORY_MISMATCH`, `INTENT_HOST_MISMATCH`,
`INTENT_AMOUNT_ABOVE_DECLARED`, `INTENT_MISSING`,
`INTENT_UNDECLARED_MERCHANT`) before any spend gate runs. It is
wired into the real buyer paths, opt-in: pass `intentPolicy` to
`new VaultClient({intentPolicy})` and every `spend`/`checkSpend`/
`requestSpend({intent})` is bound before any RPC, or to
`payViaFacilitator({intentPolicy, intent})` and a mismatch returns
`stage:"intent"` before the policy preflight and before the
facilitator is contacted (the resource host defaults to the URL in
the 402 quote), or set `TOLLGATE_INTENT_POLICY` (the same policy as
JSON) in the MCP server's env and the three spend tools require
`intent {category, resourceUrl?}` per call, denied typed `INTENT_*`
before any RPC — owner env, never an agent argument, and a malformed
policy refuses server startup named instead of silently running
unguarded. No policy wired = the old behavior exactly;
declaring intent without a policy throws named instead of being
silently ignored, and a malformed policy throws at wiring time.
Host binding is exact after normalization (adversarially audited):
IDN unicode/punycode and trailing-dot spellings of a declared host
bind alike, lookalikes/subdomains/non-https/credentialed URLs deny,
and the port binds too — no port declared means the https default,
so a quote pointing at the declared host on :8443 denies unless the
owner declared `host:8443`.
`withIntentGate` still composes it in front of any custom gate.
Honest scope: this is not semantic/LLM
review and it runs off-chain in the buyer's stack — an agent that
skips the preflight is still bounded by the contract's
allowlist/caps/velocity, it just loses the purpose check. What it
catches: merchant substitution, purpose drift after a prompt
injection, lookalike resource hosts in a 402 quote, and price
gouging above the declared ceiling.

Denials never throw: every refusal is a typed `{code, message, fix}`
the agent can act on (split the payment, pick another merchant, queue
for approval, stop) — including the simulation/execution race where
the tx fails on-chain (decoded from its diagnostic events).
Submission ambiguity is typed too, never a hash-less throw a caller
might retry into a double spend: `TRY_AGAIN_LATER` (RPC never
accepted the tx, `retryable:true`, fail-fast), `DUPLICATE` (polls the
already-submitted tx), a send transport error (confirmation continues
by the locally computed hash), transient polling RPC errors
(tolerated to the deadline), and `TX_UNCONFIRMED` carrying the hash
with a check-before-retrying warning. Owners watch the fleet in the dashboard and get
approval requests pushed to Slack/Discord (`npm run notify`), and
`npm run report -- --format csv --out audit.csv` exports the whole trail — spends
(direct and native x402 labelled), denials with their typed codes (refused `request_spend` approval
requests included and labelled — a denied large-spend request is
never invisible),
approvals, owner actions — as an accounting-ready CSV/JSON audit
report (exact stroops, totals split by asset, never summed across
XLM/USDC; owner deposit/withdraw amounts, limits tuples, allowlist
counts and agent rotations keep their values, CSV cells are
spreadsheet-formula-neutralized).

### Deploy your own vault (your policy, not the demo's)

The offline tooling speaks one policy JSON — `lint` checks it,
`diff` previews changes, `recommend` searches for a good one,
`simulate` backtests it — and `deploy-vault` deploys that same JSON
as your vault. (The `deploy-*.sh` scripts are demos: hardcoded
policies, generated identities, demo spends.) Dry-run is the
default — it lints first, fails closed on any lint error or missing
owner/agent/token/source, and prints the exact stellar CLI sequence
(deploy → `set_allowlist` → `set_merchant_cap` per sub-budget →
optional deposit; caps after allowlist, since an allowlist
replacement clears dropped merchants' caps) without executing
anything:

```bash
npm run deploy-vault -- examples/policy.json \
  --token CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --source my-owner --fund 20
# prints the script; add --execute to run it (needs the stellar CLI
# + built wasm; --source must be the owner's identity — the
# constructor requires owner auth). A mid-sequence failure stops
# and names the step and vault id: a deployed-but-unconfigured
# vault never reads as success.
```

Verified live on testnet (2026-12-21, our own self-deployment, not
an external user): `--execute` deployed
`CBHVK5IPORR737XYC75XKLTQ2W3B56EUVEH4TYGJNINZXQJQYY7YMQPX` from a
variant of `examples/policy.json` (owner/agent set to our testnet
identities, merchant unchanged, native XLM SAC token, `--fund 3`),
four transactions at ledgers 6352411–6352414 (deploy,
`set_allowlist`, `set_merchant_cap`, deposit). Read back on-chain:
`get_policy` returned per-tx cap 20000000, window limit 50000000 /
17280 ledgers, max 20 txs/window, approval threshold 10000000,
expires 0, not paused/revoked; `get_allowlist` and
`get_merchant_cap` (15000000) and the vault token balance
(30000000) matched the policy JSON exactly. Same flow with a
non-native token (2026-12-21, also our own self-deployment):
`--token` set to the test-issuer USDC SAC
(`CAJYLXZ43XGGFDWI2YCGY5RO6ZW6HWLLYPURIJE4FG3PD2T7KYWI435S`),
`--fund 3` deposited 3 USDC from the owner's trustline balance,
deploying `CAHIN7JGUZWTJXQR5CODJDX5TRHJ7NXGQGTM7LIS2NGXMX3I6TIRH4FB`
(ledgers 6353111–6353115); read-back matched the policy JSON
exactly, an in-cap agent spend of 0.5 USDC settled to the merchant
(tx `73679b50d3e0385e3b247e320baa86d46b4392dfa76d483f9d1874e0bd9a4da4`,
vault balance 30000000 → 25000000), and an over-cap 2.5 USDC spend
was refused with contract error #5 (per-tx cap) at simulation, so
no funds moved. The mid-sequence failure path was also run live on
testnet (2026-12-21, same self-deployment setup): `--fund 10000`
USDC against an owner trustline balance of 297 deployed
`CBXVVKF6VORG6OIWRL5ZOMEU2DXCSE4S5VJ5FMISH5SBFVMCGCYDNFQ6`
(deploy/`set_allowlist`/`set_merchant_cap`, ledgers 6353828–6353830),
then the deposit step failed at simulation (contract error #10,
insufficient balance). The CLI exited 2 with no success line and an
error naming the failed step and the vault id ("vault exists but is
NOT fully configured"); on-chain read-back matched that report
exactly (policy/allowlist/cap set, vault balance 0, owner balance
unchanged, no failed deposit transaction). Recovery as the error
message directs — running the remaining deposit step from the
dry-run script with a corrected amount (1 USDC, tx
`0b7aec44fc80ae49870dc7da43e1804c8b4ab433a67c1cdcf0c26ea8f2fb42bd`,
ledger 6353839) — funded the same vault to 10000000 stroops.
The deploy step itself failing was run live too (2026-12-21, same
self-deployment setup): `--execute` with a nonexistent `--source`
identity name exited 2 with empty stdout (no `vault=` success
line) and an error naming the step — "deploy step deploy failed
before a vault id was returned: … invalid signing key or identity
name" — and the owner's latest on-chain transaction was unchanged
before/after, so no vault or transaction was created and no funds
moved. A nonexistent `--wasm` path fails earlier still, locally,
with a named "wasm not found" error and exit 2 before anything
runs.

### Or as MCP tools (agent-native)

`npm run mcp` serves Tollgate over the MCP stdio transport
(zero-dependency JSON-RPC, `src/mcp.js`) for Claude Code / Cursor / any
MCP client: `tollgate_simulate` (offline policy backtest, no keys),
`tollgate_check_spend` (dry-run against the live contract),
`tollgate_spend`, `tollgate_request_spend` (queue for owner approval),
`tollgate_pending`, `tollgate_recommend` (offline: labelled
legit/attack traffic in, grid-searched policy + report out, no keys),
`tollgate_lint` (offline policy validity + dead-guard check) and
`tollgate_diff` (offline weakening/tightening preview of a policy
change) — eight tools in all. Arguments are strict: every input
schema sets `additionalProperties: false` and the server rejects an
unknown field by name with a did-you-mean (`approvalThreshld` →
`approvalThreshold`) instead of silently ignoring it — a typo'd guard
must never answer as if it had applied.
Config is two env vars — `TOLLGATE_VAULT` +
`TOLLGATE_AGENT_SECRET`, or `TOLLGATE_AGENT_PUBLIC` for read-only
check/pending against the live vault with no secret anywhere.
Optional third: `TOLLGATE_INTENT_POLICY` (owner-declared intent
policy as JSON) binds every spend tool's `intent` argument before
any RPC; malformed JSON/policy refuses startup, named. Optional
fourth: `TOLLGATE_RPC_URL` points spend/check/pending at your own
Soroban RPC provider instead of the rate-limited public testnet
endpoint (https; http only loopback; validated eagerly, value
never echoed — provider keys ride in the path/query). The library
clients take the same wiring as `new VaultClient({rpcUrl})` /
`new OwnerClient({rpcUrl})` (or a prebuilt `{rpcImpl}` server);
the operate tools (dashboard/report/notify/ttl-keeper) and every
RPC-touching demo (`demo/*.js`, verify-live included) honor the
same `TOLLGATE_RPC_URL` env for their Soroban RPC reads/writes (junk
refuses startup named, never silently ignored; dashboard/notify
log which endpoint class is in use, never the URL). Denial
history is a separate surface from Soroban RPC (denied txs emit
no events) and takes the twin wiring: `TOLLGATE_HORIZON_URL`
points the dashboard/report denial scan (and verify-live's tx
checks) at your own Horizon provider, same discipline — https,
http only loopback, no userinfo/query/fragment, junk refuses
startup named, value never echoed, unset keeps the public
testnet Horizon exactly:

```json
{ "mcpServers": { "tollgate": {
  "command": "npx", "args": ["-y", "--package=github:weq34293/tollgate", "tollgate-mcp"],
  "env": { "TOLLGATE_VAULT": "CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X",
           "TOLLGATE_AGENT_PUBLIC": "GB5U5BMVE5XHB4MNKROKRQ2Q3L7IMRABEGRMSHHFAYEWMOQKDQGCMEFK" } } } }
```

No clone needed: the package declares a `tollgate-mcp` bin
(`src/mcp.js`, shebanged + executable), and the server's main guard
compares realpaths so npm's `node_modules/.bin` symlink launches it
instead of exiting silently — asserted in
`test/package-entry.test.js` (direct exec, `node <symlink>`, and
exec-of-symlink all answer `initialize`). From a clone,
`"command": "node", "args": ["src/mcp.js"]` (or `npm run mcp`)
serves the identical server.

Live-smoked against the approval-agent vault in read-only mode: a
2 XLM `tollgate_check_spend` returns the contract's typed
`#15 APPROVAL_REQUIRED` denial with its `fix`, and
`tollgate_pending` reads the on-chain queue — no secret involved.
Every tool declares an `outputSchema` + annotations (read-only vs
destructive hints) and returns `structuredContent`; a policy denial
is an `isError` result carrying `{ok:false, denied:{code,message,
fix}}` so the calling agent self-corrects instead of retrying.

## How it differs (honest comparison, re-checked 2026-12-25)

Full capability table vs OpenZeppelin, Stellar Policy Pay, Leash
Orbit (official repo created 2026-12-20, re-checked 2026-12-25:
off-chain policy engine plus a testnet allowance vault that limits
amounts, not recipients), AgentVault and Bridle —
including where Tollgate is behind
(native x402 `__check_auth` payer proven live on testnet — settle +
#5/#15 auth-layer denials on-chain and `/verify`+`/settle` accepted
by both Coinbase and OpenZeppelin hosted facilitators, and the
5-agent fleet redeployed onto that same wasm 2026-12-18; deterministic intent
binding shipped as an off-chain preflight, still no semantic/LLM
review, no external users):
[docs/COMPARISON.md](docs/COMPARISON.md),
[docs/NATIVE-X402.md](docs/NATIVE-X402.md).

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
| OpenZeppelin smart-account `spending_limit` policy ([docs](https://docs.openzeppelin.com/stellar-contracts/accounts/policies)) | Rolling-window amount cap per token, signer revoke/expiry | Merchant allowlist + per-merchant sub-budgets in the same policy (OZ ships a separate `recipient_guard`), tx-count velocity (an amount cap alone allows 1,000 tiny payments), human approval queue above a threshold (OZ has `simple_threshold` multisig), agent-facing `{code,message,fix}` denials, fleet dashboard + notifier |
| Seller-side tools (TollPay, Cards402 — prior Stellar Hacks winners) | How a service charges / how an agent gets a card | The buyer-side brake: what this agent may pay, to whom, how fast, and when a human must sign off |
| Off-chain policy wrappers | Advisory checks in agent-side code | Enforcement the agent cannot bypass by skipping the wrapper; parallel spends cannot race a stale counter |

Trust model, stated plainly: the agent key can only call `spend` /
`request_spend` on its vault — worst case is window-budget scale — under 2x the limit in any trailing window-length span (scenario 3 above), and the owner can pause, rotate the agent key,
or revoke one-way and withdraw. The owner key is the root of trust
(it sets policy and approves large spends); there is no backend
executor and no off-chain verdict that can approve a payment
(intent preflight can only add denials) — the contract
decides, on-chain, in a fixed check order. The contract is
unaudited and testnet-only today; small caps are the intended
starting point, not a mainnet treasury (full model in
[SECURITY.md](SECURITY.md)). (Not affiliated with the
same-named x402 facilitator proposal in SCF; this Tollgate is the
policy vault.)

## Live on Stellar testnet

- Fleet approval-agent vault: `CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X))
  — deployed by `bash scripts/deploy-fleet.sh`, redeployed
  2026-12-18 onto the current wasm including `__check_auth`
  (wasm hash `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`):
  human-in-the-loop approval queue (#15: threshold 1 XLM, per-tx cap
  2.5 XLM, window 5 XLM; small spends automatic, large spends need the
  owner's on-chain approval). Live proof: 0.5 XLM auto-spend tx
  `82f23ab3419ad5a075933e94a6ea62cf09d23b76bd69f7a056110e49d94ce3ed`,
  the agent's direct 2 XLM spend rejected on-chain with #15
  APPROVAL_REQUIRED (failed tx
  `ad07fe59239f1e91b32de83db1baf26d22452dcba8f3b4ee652562691a03d91e`),
  queued via `request_spend` (tx
  `0b0405b96ec3e8290c962209e54b34c285fa1d623e2a01a7b1be0e8395268bd2`),
  executed by owner `approve_spend` (tx
  `3034aa7482b26f91395a0a754c015ec4e5b8d2fd6d8105f125aab634bc437260`),
  and a second 2 XLM request owner-rejected (tx
  `3bdc5a10d324bb0ece6cee6ec4e2a0afd0f82c7122e8322cbfb34c6de11d7e72`).
  Evidence in `demo/approval-deployment.json`; a standalone approval
  vault can also be deployed with `bash scripts/deploy-approval.sh`.
  Fleet capped-agent: `CBOOSBX5RBWUKYJISMPIFJYJUWHB3ZECERIDTJVMKXBQF5GZUF2ONFNF`
  — per-merchant sub-budget live in the fleet (#14: merchant cap
  1.5 XLM inside a 5 XLM global window; compliant 1 XLM spend, then
  the agent's next 1 XLM to the same merchant — global window only
  2 of 5 XLM — rejected on-chain with #14, failed tx
  `830b5364c1b078fd501b25c15cd1af71a91a2efc0ddc3276be62d7099ed330d7`).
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
- x402-style merchant paid through the vault: tx `c2393acc2e6d179dab17d04771013c10855012bee643ebf20c431d20e038cd15`
- Full enforcement run (deploy → fund → spend → over-cap/stranger/window/
  post-revoke denials): `bash scripts/deploy-testnet.sh` (writes ids to
  `demo/vault-deployment.json`)
- 5-agent fleet (research / shopping / api-USDC / capped /
  approval-agent), redeployed 2026-12-18 onto the current wasm
  including `__check_auth` (wasm hash `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`; the standalone
  native x402 vault below runs the same wasm), indexed live by the
  dashboard: 9 spends landed, 7
  denials stopped on-chain as failed txs, 1 owner-approved large
  spend, 0 pending. One script redeploys the whole fleet from
  scratch (always rebuilds the wasm first, writes the complete
  registry — no vault is left behind by a redeploy). Registry
  `demo/vaults.json`, USDC evidence `demo/usdc-demo.json`, redeploy
  with `bash scripts/deploy-fleet.sh`.
- Native x402 payer vault (standalone, same wasm as the fleet):
  `CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI))
  — cap 2 XLM, approval threshold 1 XLM, window 5 XLM. The vault
  itself is the x402 exact payer: a compliant 0.5 XLM payment
  settled through `__check_auth` (tx
  `0063060816dc33024f7a91736fe80e0ea62a7828a93140049d48ffba495c7442`),
  an over-cap 3 XLM payment was denied by the auth layer with #5
  (failed tx
  `0d74c90660d604ea9f7983bae7834e730be9c9cc79beec66fd1f7ad6e0b79f7a`),
  and an over-threshold 1.5 XLM payment denied #15 (failed tx
  `4de32e05451adf4fbaddcabe39173676b50654a90376ddbb8718fb8354b7e41a`).
  Two third-party facilitators then accepted the vault as payer
  through their real endpoints and settled 0.5 XLM each: Coinbase
  `x402.org/facilitator` (tx
  `f9142dfa5849ecb6206ffe542099461a62e6b4bf5a093b39f1146bf1c7b75697`)
  and OpenZeppelin hosted testnet (tx
  `b556e7fcbf36fc9303f508181603cbf0ef4016536b16c66f5913d40cd3e702ff`);
  window spent afterwards exactly 1.5 XLM / tx_count 3 — denials
  recorded nothing. (Their first attempts rejected the vault's
  `spend` event under the exact scheme; the auth path now emits no
  non-transfer event — see docs/NATIVE-X402.md.) Evidence `demo/native-x402-deployment.json`,
  reproduce with `bash scripts/deploy-native-x402.sh`, design +
  gaps in [docs/NATIVE-X402.md](docs/NATIVE-X402.md).

![Tollgate fleet dashboard](docs/assets/dashboard-fleet.png)

(Live fleet dashboard, indexed 2026-12-18T19:56:18Z: 5 agents,
9 spends, 7 denials stopped, policy lint 0 errors / 0 warnings
across the fleet with each card's effective window ceiling; the
capped-agent card's read-only policy-change preview is expanded,
showing the editable merchant sub-budgets field.)

## How to run

```bash
npm ci
npm run verify-live         # no keys/toolchain (Node >= 22.12): live fleet
                            # denies over-cap, stranger, self-dealing (#13,
                            # every XLM vault) + over-threshold (#15);
                            # merchant sub-budget (#14) is capability-gated
                            # and SKIPs after the capped vault's window
                            # rolls (see top of README; #14 denial tx is
                            # in "Live on Stellar testnet"); native x402
                            # evidence txs + bogus-signer __check_auth
                            # probe when the evidence file exists. SKIP,
                            # never fake PASS
npm test                    # 886 JS tests: x402-auth-entry (buildNativeX402AuthEntry opts trust — unknown/typo/identity keys, extra arguments, non-object options, throwing getters, seed/ANSI/URL addresses, junk/fake-sign agentKeypair, non-bigint/over-i64 nonce, seed/empty passphrase, over-u32 expiration and over-i128 amount refuse named before signing, signature verified against the agent key; honest fixed-nonce v1/v2 bytes unchanged) + facilitator-entry (buildFacilitatorPayment/facilitatorPost/payViaFacilitator) + deploy-entry (buildDeployPlan/renderDeployScript/runDeployPlan) + invokeContract/submitAndConfirmTx opts trust (unknown/typo/identity keys, extra arguments, non-object options, throwing getters, seed/G contractId, junk signer/method/args, zero/NaN poll budget and non-function sleepImpl refuse named before any RPC/signing; honest undefined optionals, two-method submit rpcImpl and null-signer pre-signed envelope unchanged) + VaultClient/OwnerClient constructor argument trust (unknown/typo/identity keys, extra arguments, non-object options, throwing getters, seed/G contractId, junk agent/owner keypair, non-function invokeImpl and intentPolicy getter refuse named at construction; honest rpcImpl/rpcUrl/public-only agent/intentPolicy/invokeImpl unchanged) + standalone exported-function opts trust (rotateAgent/setMerchantCap/getMerchantCap/approveSpend/rejectSpend/getPending unknown/identity/typo keys, extra arguments, throwing getters, seed/ANSI address+amount+contractId+sourceAccount fields, junk ownerKeypair refuse named before RPC) + OwnerClient write-method argument trust (extra/identity arguments, seed/ANSI address+amount fields, sparse/getter allowlist, updateLimits snapshot, safe u32/id echo) + VaultClient spend/checkSpend/requestSpend argument trust (unknown/identity argument keys, null/array arguments, throwing getters, seed/ANSI/huge payee and seed-shaped amount refuse named and sanitized before any RPC — checkSpend validated after getAccount; honest G/M/C payees, intent denials typed) + OwnerClient checkTtl/maintainTtl option trust (per-call contractId/signerKeypair identity overrides, rpcImpl:undefined discarding the client RPC, null/array options and throwing getters refuse named before any RPC; explicit rpcImpl override preserved) + ttl check/maintain/extend/restore direct-feed trust (hand-built merchants/token/includeTokenBalance/signer/sleep/rpc options and extend/restore reports snapshot+validated — seed/credentialed-URL/huge ids, G/muxed wrong-kind ids, typo'd options, includeTokenBalance:0 policy-problem suppression, fake signer/sleep, report holes/unknown statuses, duplicate footprint keys and raw seed labels all refuse or sanitize named before any RPC/send, honest paths byte-identical) + notify/keeper direct-feed trust (hand-built vaultState/pending/events and keeper reports snapshot+validated — throwing getters, array holes, unknown event kinds, notifyHistory:"yes" backlog replay, seed state persistence, forged healthy/type/mode and raw ttlReportJson fields all refuse or sanitize named, honest paths byte-identical) + report/dashboard fleet direct-feed trust (hand-built fleet labels/coverage/errors — seed/credentialed-URL/ANSI/bidi/huge name/asset/stateError redacted via echoArg/sanitizeErrorText, coverage complete:"yes" and unknown coverage fields refuse/drop named, duplicate vaults and unknown owner actions refuse, dashboard malformed fleet labels itself instead of 500ing; honest fleets byte-identical), summarizeFleet vault direct-feed trust (hand-built vault snapshot+validation — seed/credentialed-URL/ANSI asset labels redacted, string/negative spend amounts and type-confused pending/revoked/coverage refuse named, duplicate identity refused, missing coverage counts incomplete; honest vaults byte-identical), indexFleet registry direct-feed trust (entry snapshot+validation at the indexer boundary — seed/credentialed-URL/ANSI labels redacted or refused named, unknown fields dropped, duplicate contractId/name refuse instead of double-counting, sync-throwing fetchers land in coverage; honest entries byte-identical), echoArg redaction trust (registry/argv/env got values + unknown arguments — S-seed and credentialed-URL shapes redacted before the cap, public C/G ids and honest values byte-identical; registry/fleet/notify-state JSON parse errors no longer excerpt the file head), demo-error-echo trust (demo scripts/demo-env, lint/diff/deploy CLI catches, simulate/intent/lint/diff wrappers, facilitator reasons — seed amount-prefix and seed keys redacted), error-echo trust (one shared sanitizeErrorText recipe for every e.message echo surface — vault/ttl last-RPC-error, sim/send error text, ttl restore failures + storage problems, keeper log/results, MCP tool errors, indexFleet state/events/denials errors, dashboard/report/keeper stderr — seed/ANSI/bidi/credentialed-URL redacted, non-Error throws named instead of masking TX_UNCONFIRMED, intent-policy parse error no longer excerpts the value; honest errors byte-identical), redaction word-boundary trust (indexer coverage.error + notify message seed-shape checks no longer anchor on \b — ANSI/word-embedded seeds redacted/refused, credentialed URLs redacted any scheme case incl. schemeless, non-Error throws named, negative notification amounts refused; honest errors/notifications byte-identical), notify deliverWebhook error/shape trust (transport throw text sanitized incl. ANSI-prefixed seeds, forged permanent prefix retried, response status/ok shape validated, retry/delay/timeout options bounded, error body read capped; honest deliveries byte-identical), notify container/element shape trust (events/pending containers and elements, vaultState/seen/seeded and state-file seen keys require honest bounded shapes — junk containers/elements no longer crash unnamed or drop silently, a string seen no longer re-notifies, junk seen keys no longer persist, a malformed fetchPending result degrades to events-only instead of crashing after delivery, and fetch throw text is sanitized; honest polls byte-identical), notify direct-feed field shape trust (buildNotification/planNotifications/hand-built notification fields — payee checksum G…/C… StrKey, five actions, u64 request id, u32 ledgers, 64-hex txHash, RFC3339 at, event|pending source, canonical amount/message/hints — refuse named, value never echoed, so a hand-fed S… seed or shell-metachar id no longer rides message/approve+js hints/webhook body/Idempotency-Key; honest notifications byte-identical), notify ledger-clock/cursor trust (latest-ledger sequence strict 1..u32 — a >u32 clock no longer marks pending requests expired, junk clock/thrown errors never echo seed/ANSI into the warning; junk event ledgers refuse named before delivery instead of poisoning cursorLedger into a state file that bricks the next load), Horizon pagination trust (next-link href never fetched verbatim — validated decimal cursor rebuilt on the operator's own base, strictly decreasing; malformed page/record/response shapes named incomplete with honest records salvaged, ANSI/status/fetch-error never echoed raw), indexer cursor/ledger shape trust (strict latest.sequence, getEvents events/cursor and envelope+decoded ledger shapes in fetchVaultEvents — junk sequence/cursor/ledger refuse named into salvaged-partial incomplete coverage, never a silent empty scan, verbatim junk cursor re-sent, 500 duplicate pages, scientific-notation truncation, or a u32max data ledger poisoning the notify cursor; honest pagination byte-identical), notify direct-feed vault shape trust (buildNotification/planNotifications/hand-built notification/webhook routing/state keys require checksum C… contract StrKeys, value never echoed — a hand-fed S… seed no longer rides message/approve+js hints/webhook body/Idempotency-Key, shell metachars never land in the copy-paste approve command; honest fleet ids byte-identical), vault id shape trust (--vault/TOLLGATE_VAULT in notify + ttl-keeper and the runOnce/runKeeper entries require checksum C… contract StrKeys, the fleet-registry shape — a pasted S… secret seed, checksum typo, account id, __proto__, control/bidi, shell-metachar or multi-KB id refuses named at startup, value never echoed, instead of persisting in the notify state file/log/webhook payload, silently watching an empty filter seeded healthy, or landing in the copy-paste approve command; honest fleet ids byte-identical), cli argv echo trust (unknown arguments and illegal flag/env values at every CLI entry — report/notify/ttl-keeper/dashboard/lint/diff/deploy-vault/no-args demos — echo termSafe-escaped and length-capped, never raw ANSI/CR/newline/bidi forging refusal lines or multi-KB values flooding logs; argv-derived registry/state/file paths likewise, webhook secrets still never echoed, honest arguments byte-identical), report structured-field trust (hand-built/foreign fleet records strict at buildAuditReport — 64-hex txHash, RFC3339 at/indexedAt, checksum StrKey address slots + vault contractId/agent, u32 denial errorCode, known denial via/reasonSource — malformed records refuse named, never ANSI/path-shaped hashes rewriting the explorer URL, junk close times or injection-string merchants in the audit JSON/CSV; asset label buckets like summarizeFleet), indexer structured-field trust (txHash/at/contractId/address topic slots strict at decode — 64-hex hash, RFC3339 close time, checksum StrKeys — malformed RPC/Horizon envelope fields refuse named/incomplete coverage, never ANSI/path-shaped hashes, junk close times or string-topic merchants in audit/notify/explorer output; asset buckets prototype-safe), audit-export injection trust (foreign names/reason strings render termSafe-escaped in CSV/detail/refusals, formula leaders neutralized after any sheet-trimmed blank, impossible limits/count/id numerics refuse named), terminal-injection trust (policy-derived names — unknown field names, merchantCaps keys — render termSafe-escaped in lint findings, diff changes/errors and verdict summary, so a crafted proposed policy cannot forge verdict/SAFE lines or ANSI/CR-overwrite the real weakening line in the owner's terminal; foreign negative ceiling ratios never render as fact, honest 0/positive ratios exact), diff unknown-field trust (strict deep-compare + key-presence for unknown policy fields: JSON-invisible changes — added Symbol/function/undefined field, NaN/Infinity->null, -0->0, {a:undefined}->{}, Date->ISO string — diff neutral needsReview, never unchanged safeWithoutReview; identical nested JSON and same symbol/function reference stay exact), ttl entry trust (strict u32 liveUntilLedgerSeq/latestLedger + known kind/status in assessTtl/summarizeTtl; malformed/duplicate ledger entries name entryProblems and assess malformed, never NaN-remaining ok-healthy or a due reading overwritten; duplicate Allowlist/Policy storage items keep the first, non-vec[symbol] DataKey shapes and scvString allowlist elements are named discoveryProblems, discovered allowlist capped at the contract MAX_MERCHANTS 64; honest 0/u32-max/64-merchant edges exact), dashboard fmtStroops trust (fmtStroops strict stroops shape via amount.js fromStroops + dashboard state amounts strict: hex-string/bool/vec/empty/valueOf per_tx_cap/window_limit/balance/merchant-cap/effective_spent/budget-remaining/pending amounts are state-malformed with lint unavailable, never BigInt()-reinterpreted into a lint-clean ACTIVE vault or a fake window percent; 1M-digit amounts refuse named out-of-range before allocation/render; honest 0, negative effective_spent/budget-left clamp render, giant-bigint spent percent cap and i128 edges exact), request-id trust (requestSpend strict u64 shape for the confirmed request_spend return value: type-confused RPC XDR — hex/digit-string, bool, vec, u32, symbol, void, u64 0, negative or past-safe-integer id — refuses named malformed return value with the confirmed hash, never Number()-reinterpreted into another request's id; honest id 1 and safe-integer edge exact), sim-struct trust (strict policy/window/merchant-window/allowlist struct shapes for simulation answers — type-confused field XDR refuses named malformed simulation, legacy defaults exact), sim-amount trust (getMerchantCap/fetchVaultState/verify-live/native+fleet demos strict i128 shape for get_merchant_cap/vault_balance simulation answers: type-confused RPC XDR — hex/digit-string, bool, vec, symbol, u32, negative or past-i128 cap/balance — refuses named malformed simulation (merchantCapsError partial coverage on the indexer cap path), never BigInt()-reinterpreted into a real cap/balance or into 0 = no sub-budget with coverage complete; honest cap 0, balance 0 and i128-max exact), denial-envelope shape trust (decodeFailedSpend strict envelope shapes: type-confused Horizon XDR — hex-string/bool/vec/symbol/u32 amount, hex/bool/rounded request id, bool/symbol payee/merchant/new-agent, non-vec allowlist, bool/hex/vec limits, negative/past-i128 amount — refuses named malformed denial and fetchDenials marks coverage incomplete, never BigInt()/Number()-reinterpreted into a denial record or silently dropped with coverage complete; honest amount 0/i128-max, u32-max limits, safe-integer id exact, foreign/non-denial txs still null), pending-shape trust (getPending/fetchVaultState strict pending shape: type-confused RPC XDR — hex-string/bool/vec/u32 amount, hex/bool/rounded id, bool/hex/vec expires, negative requested, bool/symbol payee, negative/past-i128 amount — refuses named malformed pending (pendingError partial coverage on the indexer path), never Number()/BigInt()-reinterpreted into notify/report/dashboard; honest amount 0/i128-max, u32-max ledgers, safe-integer id exact), amount magnitude trust (128 significant/result-digit bound before BigInt allocation in both directions — parseStroops giant digit strings/exponent-cancelling fractions and fromStroops giant stroops strings/BigInts from untrusted decoding fail named out-of-range, zero padding stays exact, i128 edges exact, errors never echo the whole input; report stroops() validator + notify buildNotification bound-check before BigInt allocation too), indexer decode-event trust (decodeEvent strict i128/u32/u64 shapes: type-confused RPC XDR — string/bool/vec/symbol amount, hex/bool ledger, bool maxTxs/expires, rounded approval id, negative/past-i128 amount — refuses named into partial/incomplete coverage, never BigInt()/Number()-reinterpreted into the audit trail; honest i128/u32 edges exact), dashboard policy u32 trust (policyFromState strict u32: hex/scientific/array/bool/object window/maxTxs/expires shape is state-unavailable, never Number()-reinterpreted into a lint-clean guard or unchanged/safe preview; honest u32 edges exact), stroops, deterministic intent binding (owner-declared category/host/per-intent ceiling, off-chain preflight wired into VaultClient + payViaFacilitator + MCP spend tools via TOLLGATE_INTENT_POLICY env, malformed policy refuses startup), policy linter, policy diff, dashboard lint+diff preview, policy-layer adversarial fuzz, simulator+fuzz+contract-parity, recommender, indexer, notifier, TTL keeper, scenarios, buyer quickstart, MCP, native x402 auth entries + facilitator buyer path, audit report, submission/confirmation hardening, webhook delivery semantics, indexer partial-failure coverage, dashboard loopback bind + own-fleet registry (--registry/TOLLGATE_REGISTRY, StrKey-validated, demo/empty never silent), one shared exact amount parser (representation never changes a verdict), facilitator + webhook transport safety (https-only off loopback; apiKey, signed payload and secret webhook URLs never cleartext), no-argument entry points reject unknown argv (--help never starts a server or spends), every CLI answers sole --help/-h with usage exit 0 before any file/stdin/network work (lint/diff/report included; unknown args carry the usage), demo env config fail-closed (strict-decimal numerics, missing/malformed env named before secret/network/spend), package entry + TypeScript declarations (root and every subpath export typed, drift-guarded against each module's full runtime surface) + tollgate-mcp bin (shebang/exec, symlink-safe main guard so npx launches the MCP server), MCP unknown-argument rejection (typo'd guards fail named with did-you-mean, schema declares every consumed field), event-scan partial-failure salvage (one failed getEvents segment cannot reject the fleet index; salvaged spends labelled incomplete), denial history covers refused request_spend approval requests (via-labelled in dashboard + audit export, default RPC replay replays the same entry point (request_spend itself, never check_spend-mislabelled APPROVAL_REQUIRED)) and refused owner approve_spend/reject_spend (owner history scanned too, coverage.ownerScanned honest when unscanned, request-id labelled, no invented amount; all four spend entry points covered, owner refusals never replay-labelled) and refused owner admin txs (pause/revoke/set_merchant_cap/update_limits/…: typed code where the contract has one, "no typed contract error" where it does not — a failed pause is the kill switch not taking; envelope fields only, fleet header counts them apart from agent denials), fleet spent totalled per asset (XLM and USDC never summed into one number; dashboard header + /api/fleet spentByAsset, unlabeled vaults bucketed unknown), deploy-your-own-policy (policy JSON -> lint-gated stellar CLI sequence, dry-run by default, --execute stops naming step+vault on mid-sequence failure), policy-diff kill-switch assessment (paused/revoked carried from live state into dashboard preview; lifting either diffs as weakening, non-boolean fails closed — never unknown-neutral), kill-switch honesty across lint/simulate/recommender (engaged switch warns with effective ceiling 0 in lint, non-boolean state throws in simulate instead of truthy-coercing, a paused/revoked recommender baseline is named and never recommended), judge-facing docs consistency guard (JS test count must agree across README/submission/COMPARISON/ADOPTION/NATIVE-X402/landing page, and the landing page must name the current surfaces — intent binding, tollgate-mcp bin, deploy-vault, facilitator settles, ADOPTION), approval expiry reminders (pending request re-notifies once ~1 h before its ~1-day window ends, once as expired if it lapses; clock-read failure skips reminders only), same-signer submission serialization (parallel spends from one client queue on the account sequence instead of both building on it and one dying tx_bad_seq; different signers stay parallel, cross-process tx_bad_seq is a named retryable TX_BAD_SEQ), bring-your-own-RPC (VaultClient/OwnerClient rpcUrl/rpcImpl + MCP and operate tools (dashboard/report/notify/ttl-keeper via the indexer) TOLLGATE_RPC_URL route spend/check/pending/owner writes and operate reads to the operator's own https RPC instead of the rate-limited public endpoint; plaintext/junk/ambiguous wiring refuses named at construction/startup, value never echoed; denial history scans your own Horizon via TOLLGATE_HORIZON_URL on dashboard/report, same discipline; deploy scripts pass TOLLGATE_RPC_URL to the stellar CLI as --rpc-url and honor TOLLGATE_FRIENDBOT_URL, junk refuses named before any deploy; every RPC-touching demo honors TOLLGATE_RPC_URL too, junk refused named before any secret/network/spend, explorer links via the shared helpers), self-contained npm tarball (docs/demo/examples/scripts/tests/contract source ship in the package, so README links, `npm run scenarios`/`quickstart`/`verify-live`, the example policies and the operate tools' default fleet registry all resolve from the unpacked package, pack-guarded against missing references and target/node_modules/env leakage), buyer-quickstart proof verification (merchant checks the payment ledger, forged/predictable/cross-resource proofs rejected 402), buyer-quickstart + live-demo quote validation (agent selects a payable tollgate-vault/XLM quote instead of paying accepts[0] blind, live demo additionally bound to network+vault; wrong-asset/unknown-scheme/malformed 402 refuses before the gate/spend), facilitator response verdicts (shared verify/settle discipline: error-status isValid never settles, refusal/unknown never mints explorer evidence in the live demo), demo submission trust (every live demo — native, approval, force-denials, fleet-native — confirms via shared submitAndConfirmTx only SUCCESS/FAILED for the locally computed envelope hash, an RPC-returned foreign/junk hash never mints evidence, TRY_AGAIN_LATER/send-error/unconfirmed throw named with the local hash; fleet facilitator gate uses the shared verify/settle verdicts and an unknown settle outcome blocks the direct-settle fallback instead of double-paying), demo registry/env trust (approval/force-denials/fleet-native validate vaults.json kinds+names and approval env address kinds before secret/RPC/spend; an empty force-denial plan refuses named instead of exiting green; approval registry read before the spends, owner/agent keys must differ), scenarios/quickstart amount trust (attempted/spent summaries in exact stroops via amount.js — junk/negative/sub-stroop attempts that deny #4 add nothing instead of crashing or rounding up; no float stroop conversion left in examples/), operate-tool file trust (report/ttl-keeper/notify/dashboard validate registry/state/deployment files named before indexing/maintaining/polling — empty or malformed registries never export/maintain/watch silently, notify dedupe state shape-checked), deploy-script denial trust (deploy-testnet.sh counts a denial only on the expected contract error code — a spend that succeeds on-chain or an invoke failing for another reason fails the script instead of writing deployment evidence; wasm always rebuilt, TOLLGATE_KEEP_LIVE junk refuses named, friendbot base with query/fragment refuses), buyer-quickstart journal trust (journal/pending entries carry only validated quote fields — merchant extra fields cannot rewrite the audit record; a payment that left the gate is journaled paid-undelivered when delivery then fails or answers non-JSON, and spent counts it), live x402-merchant post-payment trust (a rejected proof, merchant verification failure, non-JSON body or dropped connection after the vault spend is named PAID_UNDELIVERED with the tx hash and a nonzero exit — never exit 0, never a bare crash; the merchant handler answers a structured 510 instead of dying on an RPC/Horizon read), verify-live Horizon evidence trust (all three Horizon tx checks share one SKIP/FAIL semantics — unreachable/5xx SKIPs, but a 200 body that is not a tx record for the evidence hash FAILs named instead of SKIPping as unreachable or PASSing on another tx's record; facilitator 404 FAILs like the other sites; bogus-signer probe RPC failure is a named FAIL and the fleet section still runs), indexer optional-read trust (approval-queue / merchant-cap reads that fail for any reason other than a legacy vault's missing method ride along as named pendingError/merchantCapsError and break fleet coverage completeness — an unreadable queue never reads as empty, unreadable caps never as none, and a failed merchant-window read keeps the cap it already read), verify-live fleet SKIP trust (merchant-cap/approval blocks SKIP as predates only on a missing contract method — RPC faults and malformed retvals FAIL named instead of exiting 0 all-PASS; fleet checkSpend dry-runs are named FAILs, never a bare stack crash leaving later checks unrun), verify-live native getTransaction trust (denial-code re-decode SKIPs only on NOT_FOUND retention expiry — HTTP 500/JSON-RPC error/malformed result/unknown status FAIL named instead of SKIPping to exit-0 all-PASS), TTL discovery trust (a present instance with incomplete allowlist/token/code discovery names discoveryProblems and breaks keeper healthy instead of silently untracking merchant/token/code entries; explicit merchants/token compensate their area), dashboard malformed-state trust (present-but-malformed vault state is labelled state-malformed with lint unavailable in card + fleet totals instead of 500ing the fleet page or totalling as lint-clean 0/0; junk kill-switch values never truthy-coerced), verify-live fleet-native settle trust (only an absent fleet-native evidence file SKIPs — a present file with no bound successful settle FAILs named instead of SKIPping as no-file to exit-0 all-PASS; settle selection binds step kind, tx hash and vault payer, denial-labelled SUCCESS never counts), dashboard history-amount trust (malformed/negative event/denial amounts and non-array history label amount/history malformed instead of 500ing the fleet page or rendering a -5 XLM spend; honest negative budget-left still renders), audit-report input trust (malformed indexer records refuse named instead of exporting false totals — unknown event kinds no longer vanish into a complete-looking zero report, negative/junk/missing amounts and missing ledgers refuse, string events/denials and junk approval actions refuse, __proto__ merchant keys total without crashing; honest cap-0/null-denial-amount/decimal-string amounts stay), verify-live facilitator-evidence settle trust (only an absent facilitator evidence file SKIPs — a present file with no bound successful settle for this vault FAILs named instead of recording no check and exiting 0 all-PASS; selection binds payer/success/64-hex hash/body payer/settle status, junk rows never abort or select), verify-live native steps trust (present native evidence with no bound successful compliant settle — empty/sim-only/denials-only steps — FAILs named instead of recording no check and exiting 0 all-PASS; step selection binds label/64-hex hash/status/errorCode, junk or null steps are unbound named FAILs, never Horizon-bound, silently skipped or an unnamed crash, dashboard route-parameter trust (unknown/typo'd or duplicate /preview + /api/preview query parameters refuse 400 named with did-you-mean instead of silently previewing unchanged/safe-without-review; honest known-parameter previews stay 200), dashboard numeric-parameter trust (u32 preview fields windowLedgers/maxTxsPerWindow/expiresLedger parse strict-decimal like lint --current-ledger/ttl-keeper/notify — hex/binary/octal/exponent/decimal-point forms that Number() reinterpreted as the current value no longer preview unchanged/safe-without-review, they fail closed invalid; honest decimal, guard-clearing and the u32 bound stay), verify-live latest-deployment/fleet-coverage trust (only an absent vault-deployment.json SKIPs; a record naming a fleet member binds to it — non-XLM asset or drifted agent/merchant FAILs named instead of silently skipping the latest deployment; non-XLM fleet entries SKIP visibly by name and a registry with no XLM vault FAILs named instead of exiting 0 all-PASS with zero vaults verified), dashboard response trust (every response nosniff + CSP default-src 'none'/frame-ancestors 'none' + no-store/no-referrer + charset — reflected vault-id/parameter text in 400/404 bodies can never be sniffed as HTML; fleet page escapes registry asset label and indexer tx-hash/count/short strings instead of raw HTML/href interpolation; honest asset/explorer/preview rendering stays), dashboard numeric trust (indexer counts/totals/coverage/tx_count render only as non-negative safe integers — string/object payloads, NaN, negative, fractional or beyond-u32 values label ⚠️/STATE MALFORMED instead of injecting markup or posing as real counts; window percentage is BigInt so huge spent never renders Infinity%, bar clamps 0-100; malformed event ledger cannot throw the sort; honest counts/txs/percentage stay, diff ceiling-ratio trust (zero old ceiling — paused/empty allowlist — yields null/unbounded ratios, both-zero 1, never Infinity/NaN/nullx in CLI, preview page or JSON; preview renders only finite ratios), buyer-quickstart merchant response/method trust (same headers, GET-only 405 before single-use proof burn), x402-merchant response/method trust (demo merchant answers nosniff/CSP/no-store/no-referrer + charset like the dashboard — reflected x-payment-tx/error never sniffed as HTML; only GET quotes/redeems, other methods 405 Allow: GET before any quote-snapshot or single-use burn; loopback bind instead of every interface; honest GET 402->200 stays))
npm run ttl-keeper -- --check   # read-only storage-TTL report for the fleet
                            # (the $(stellar keys secret ...) lines below
                            # need the tollgate-owner/-agent identities the
                            # deploy scripts create; judges can skip them)
TOLLGATE_OWNER_SECRET=$(stellar keys secret tollgate-owner) npm run ttl-keeper
                            # extend due entries (~7d left -> ~30d) and
                            # restore archived ones; weekly cron keeps an
                            # idle vault from archiving (exit 2 = alert)
npm run scenarios           # three owner scenarios replayed offline (above)
npm run quickstart          # buyer loop offline: 402 merchant + typed-denial self-correction (above)
bash scripts/setup-toolchain.sh   # official Rust + Stellar CLI into $HOME
                            # (once, several minutes, network, no sudo;
                            # skip if `cargo` is already installed)
source "$HOME/.cargo/env"   # fresh rustup is not on this shell's PATH yet
                            # (or open a new terminal) — without this the
                            # next line fails with "cargo: command not found"
cd contracts/policy-vault && cargo test   # 67 contract tests
cd ../.. && bash scripts/deploy-approval.sh # approval-queue demo (above)
bash scripts/deploy-native-x402.sh # native x402 vault: settle + #5/#15 auth-layer denials on-chain
bash scripts/deploy-testnet.sh  # deploy + enforcement demo
TOLLGATE_KEEP_LIVE=1 bash scripts/deploy-testnet.sh
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run vault-demo
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run x402-demo
bash scripts/deploy-fleet.sh  # 5-agent fleet: XLM + USDC + sub-budget + approval, denials on-chain
                            # (all deploy-*.sh above: optional, need the
                            # toolchain + testnet network/friendbot, take
                            # minutes, and rewrite demo/*.json evidence in
                            # this clone — run them in a throwaway clone)
npm run dashboard -- --registry my-vaults.json
                            # YOUR fleet: [{name?,contractId,agent,asset?}]
                            # (or TOLLGATE_REGISTRY=my-vaults.json; bare
                            # `npm run dashboard` serves the demo fleet;
                            # malformed/missing registry fails named at
                            # startup, never a silent demo/empty console)
npm run dashboard           # http://127.0.0.1:4020 (loopback only; HOST=0.0.0.0
                            # exposes the unauthenticated console — keep it
                            # running (Ctrl-C
                            # stops it); warms the fleet cache at boot
                            # (full live index ~20-60 s; opening in that
                            # window waits, then cached 5 min and served
                            # stale-while-revalidate — an RPC outage
                            # serves the last index, never a blank page)
                            # (fleet, live-indexed; per-vault
                            # policy lint + read-only diff preview of a proposed
                            # policy change, weakening highlighted; /api/preview JSON;
                            # a partial index — dark vault state, incomplete
                            # denial history, or a failed event scan (salvaged
                            # segments kept) — is banner-labelled and fleet
                            # totals read as lower bounds, never as complete)
npm run report -- --format csv --out audit.csv  # owner audit export (~30-60 s live indexing, no keys; use --out — bare stdout CSV gets npm's banner lines mixed in): spends/denials/approvals/owner actions, exact stroops, per-asset totals, index coverage (partial data never exports as complete)
npm run lint -- examples/policy.json # policy linter: contract-rejected configs (#10/#12/#13)
                            # are errors; dead guards (approval threshold >=
                            # per-tx cap, merchant cap >= window limit),
                            # empty-allowlist brick, velocity-unreachable budgets
                            # and all-merchants-sub-capped caps-sum ceilings
                            # warn with the real effective ceiling
                            # (--strict fails on warnings, --json for CI)
                            # (the shipped example prints 0 errors + 1
                            # caps-sum-ceiling warning by design, exit 0)
npm run diff -- examples/policy.json examples/policy-proposed.json
                            # policy diff: guard moves labelled weakening/
                            # tightening (example verdict: 1 weakening,
                            # perTxCap 2 -> 2.5; --strict gates CI on it)
npm run deploy-vault -- examples/policy.json --token C… --source my-owner --fund 20
                            # deploy YOUR linted policy JSON as a vault:
                            # dry-run by default (prints the exact stellar
                            # CLI script, executes nothing), --execute runs
                            # it; lint errors / missing owner/agent/token/
                            # source / simulate-only fields fail closed
npm run mcp                 # MCP stdio server, 8 tools (lint/diff/simulate/recommend/check/spend/request/pending)
npm run notify -- --once    # approval notifier: one poll of the live vault
                            # (first run seeds a baseline and notifies 0;
                            # state in .tollgate-notify-state.json, gitignored)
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
  and the first failure is the returned error code (1–20; #12 =
  allowlist over the 64-merchant cap, duplicates deduped; #16/#17/#18 =
  pending request not found / expired / queue full; #19/#20 = native
  x402 auth context / agent key, below). The vault is also a native
  x402 payer: it implements `__check_auth`, so an x402 exact payment
  settling as `transfer(from = vault, to = merchant, amount)` runs
  the identical policy + accounting in the authorization layer
  (agent ed25519 signature, exactly one policy-token transfer
  context, default-deny otherwise; above-threshold payments deny
  #15 and queue via `request_spend`). Host-tested locally (legacy +
  AddressV2 credentials) and proven live on testnet (settle + #5/#15
  auth-layer denial txs above, plus Coinbase and OpenZeppelin
  facilitator `/verify`+`/settle` acceptance); the 5-agent fleet was
  redeployed onto this same wasm 2026-12-18 — see
  [docs/NATIVE-X402.md](docs/NATIVE-X402.md). `src/x402-auth.js`
  builds the signed authorization entry. The threshold is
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
  helpers, and `OwnerClient` — every owner method (deposit/withdraw,
  allowlist, limits, pause/revoke, rotation, caps, approve/reject)
  behind one object with the same typed-denial return shape.
  Same-signer submissions serialize in-process, so parallel spends
  from one client queue on the account sequence instead of racing
  it (the chain serializes the budget; the client now serializes
  its own sequence too), and a cross-process sequence race surfaces
  as a named retryable `TX_BAD_SEQ`, never a raw send dump. Plus
  `checkTtl` / `maintainTtl` storage-lifecycle methods. Owner writes
  fail closed client-side: `updateLimits` mirrors the contract's #10
  rules and refuses a dead approval tier (threshold >= perTxCap —
  the contract accepts it silently, but #5 beats #15 so no spend
  would ever queue) instead of putting a guard that cannot fire
  on-chain.
- `src/ttl.js` + `src/ttl-keeper.js` — storage-TTL lifecycle. The
  contract bumps TTLs on writes (~30 days, only once <1 day remains),
  so an idle vault still archives fail-closed. The keeper reads
  `liveUntilLedgerSeq` for the instance, contract code, every
  allowlisted merchant's cap/window persistent entries (allowlist and
  token discovered from instance storage) and the vault's token
  balance; entries at/under ~7 days are extended back to ~30 days
  (`extendFootprintTtl`, read-only footprint, chunked at 40 keys) and
  archived critical entries are restored first (`restoreFootprint`),
  then it re-checks. Anyone may pay the fee — no contract auth, works
  while paused/revoked. `npm run ttl-keeper -- --check` is read-only;
  maintain mode exits 2 when a vault stays due/archived so cron can
  alert. Live-verified 2026-12-18 on both fleets: the previous
  fleet's five vaults extended from ~115k ledgers (~6.7 days)
  remaining, and the redeployed fleet extended the same day from
  ~120k ledgers to 518,400 (~30 days), one tx per vault.
- `src/simulate.js` — policy simulator: replay historical/simulated agent
  traffic against a policy before funding it; mirrors contract semantics
  including per-merchant sub-budgets (`policy.merchantCaps`) and the
  approval threshold (`policy.approvalThreshold`). 400 seeded fuzz groups
  assert its invariants in CI, including the exact trailing-window bound
  (approaches 2x the limit across an epoch boundary, never reaches it).
- `src/recommend.js` — policy recommender: owners should not hand-tune
  caps. Feed it labelled traffic (`kind: "legit" | "attack"`) and it
  grid-searches per-tx cap / window limit / approval threshold /
  per-merchant sub-budgets through the simulator, maximizing legit
  throughput minus attack loss and approval friction, under an optional
  hard `maxAttackLoss` bound. Attack-only merchants never enter the
  allowlist; the report shows the hand-tuned baseline it beat (on the
  API-credits scenario plus drain traffic: 17/17 legit through, 0 attack
  loss, vs baseline 16/17 with 0.2 leaked). Deterministic, offline.
  Deployable, not just high-scoring: the emitted policy never carries a
  dead approval tier (threshold >= perTxCap is emitted as 0/disabled —
  #5 beats #15, so it could never fire), and a caller baseline the
  contract constructor would reject (e.g. windowLimit < perTxCap) is
  reported for comparison but never recommended.
- `src/mcp.js` — MCP stdio server, 8 tools (lint/diff/simulate/recommend/check/spend/request/pending; read-only public-key mode; outputSchema + structuredContent, denials as isError; unknown arguments rejected named, never ignored).
- `demo/x402-merchant.js` — 402 paid API settled through the vault:
  quote → policy-checked on-chain spend → retry with tx proof → resource.
- `src/indexer.js` — event indexer: Soroban spend + owner audit events
  (incl. `m_cap`) + approval trail (`requested`/`approved`/`rejected`)
  + Horizon failed
  transactions (denials paginated; exact typed code decoded from the
  tx diagnostic events, `check_spend` replay only as labelled
  fallback when RPC retention has dropped the tx) +
  live policy/window/balance/merchant-cap/pending-queue reads per
  vault (older vaults read as no sub-budgets / empty queue, never an
  error).
- `src/dashboard.js` — zero-dependency fleet dashboard (HTML + /api/fleet;
  `--registry <file>` / `TOLLGATE_REGISTRY` serves the owner's own
  vaults, bare run serves the demo fleet, malformed/missing registry
  fails named at startup),
  showing each capped merchant's sub-budget used / cap, the approval
  threshold, the live pending queue, and approval outcomes. Each card
  also lints the vault's live policy (errors/warnings + exact effective
  window ceiling, reusing `src/lint.js`) and carries a read-only
  diff-preview form: edit the guard fields, allowlist or merchant
  sub-budgets (`address cap` per line; removing a line previews
  removing that sub-budget), submit, and `src/diff.js` labels every
  move weakening/tightening/neutral with
  weakening highlighted and the ceiling ratio quantified — before the
  owner applies anything on-chain (the dashboard holds no keys;
  `/api/preview` returns the same preview as JSON).
- `src/lint.js` — policy linter (`npm run lint -- examples/policy.json`, MCP
  `tollgate_lint`): the simulator mirrors `validate()` and deliberately
  does not enforce policy validity, so the linter mirrors the
  constructor/setter rules instead — configs the contract would reject
  (#10/#12/#13) are errors before a deploy tx is spent, and guards that
  can never fire (approval threshold >= per-tx cap, so #5 always beats
  #15; merchant sub-budget >= window limit, so #7 always beats #14),
  an empty-allowlist brick, a window budget unreachable under the
  velocity limit, and an all-merchants-sub-capped policy whose caps
  sum below the window ceiling warn with the real effective ceiling
  in exact stroops (the ceiling never overstates what a window can
  release).
  Every address field (owner/agent/vault/token/allowlist/merchant-cap
  keys) gets full StrKey validation — base32 + CRC16 checksum + type
  per field (vault/token must be contracts; a secret seed or a typo'd
  merchant is an error, a muxed M... merchant warns) — implemented in
  pure JS with no dependency, differentially checked against the SDK.
- `src/diff.js` — policy diff (`npm run diff -- examples/policy.json examples/policy-proposed.json`,
  `--strict` exits 1 on any weakening, MCP `tollgate_diff`): before
  applying a policy change, every guard move is labelled weakening /
  tightening / neutral — limits or sub-budgets raised, allowlist
  additions, approval tier raised, removed, or made dead (including
  as a side effect of lowering the per-tx cap across an unchanged
  threshold), expiry extended or removed, owner/agent identity
  change — with the velocity-aware effective window ceiling
  quantified old -> new (ratio + per-ledger rate) and the worst
  weakening named in the verdict. Malformed input fails closed.
- `src/report.js` — owner audit export (`npm run report`): one
  ledger-ordered row per spend (direct vs native x402 labelled),
  denial (typed code; replay-recovered codes stay labelled
  `reasonSource:"replay"`, never presented as on-chain fact),
  approval and owner action, plus per-vault spent-by-merchant /
  denials-by-code summaries and per-asset totals (XLM and USDC are
  never summed), deposited/withdrawn totals included. JSON or
  RFC 4180 CSV (formula-injection-neutralized), exact stroops
  strings — the file an owner hands to accounting.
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
  silently ignored. Webhook URLs must be https (plaintext http only
  to a loopback receiver): the URL itself carries the secret token
  and the payload names vault/merchant/amount, so neither travels
  in cleartext — the same transport rule as the facilitator
  endpoint. The webhook payload adapts to each target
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
  re-notify. The approval window is ~1 day and the requested notice
  fires once, so a still-pending request re-notifies once as
  `expiring` ~1 h (720 ledgers) before expiry with the countdown,
  and once as `expired` if it lapses undecided (approve would deny
  #17, so only the reject cleanup command is offered) — missing the
  first message no longer means the request dies silently. Transient webhook failures (network, 408/429/5xx) retry
  with backoff honoring the server's `Retry-After` (header or Discord
  `retry_after` body, capped at 60 s) under a stable
  `Idempotency-Key: tollgate:<vault>:<event>:<requestId>` so receivers
  can dedupe at-least-once re-sends; permanent 4xx (deleted webhook,
  revoked token, rejected payload) fails fast labelled permanent
  instead of burning every poll's retries on a config error. First run seeds from history silently (already-decided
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
