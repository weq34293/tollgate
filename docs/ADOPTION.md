# Who adopts Tollgate, how, and what it costs

Honest status first: **zero external users, testnet only, unaudited, no
revenue.** Everything below separates what is proven in this repo (with a
command or on-chain pointer) from what is a hypothesis. Nothing here is a
traction claim.

## The buyer and the trigger moment

The buyer is whoever is about to hand an AI agent a budget and asks "what
is the most I can lose?" Three concrete shapes, each replayed offline by
`npm run scenarios` (`examples/scenarios.js`, asserted in tests):

| Buyer | Trigger | What Tollgate bounds |
|---|---|---|
| Research / data agent operator buying x402 API credits | Agent starts paying per-call APIs unattended | Per-API sub-budget (#14), approval queue for the one big call (#15), unapproved APIs refused (#6) — 11 of 18 scenario calls land, small calls never wait for a human |
| Shopping / procurement agent owner | Routine orders should be autonomous, large ones should not | Small orders land alone; a large order denies #15 and executes only after owner `approve_spend`; the hard per-tx cap (#5) cannot be approved away |
| Anyone running an agent with a funded key | Prompt injection, a buggy loop, or a leaked agent key | 24 units of attack traffic in the compromised-agent scenario spends the 5-unit window budget, not the vault balance; any trailing window-length span releases under 2x the window limit |

Why not the alternatives (full table: [COMPARISON.md](COMPARISON.md),
re-checked 2026-12-19): a bare agent key bounds loss only by the account
balance; the stock x402 buyer-side protection is a client-side JS cap
(`spendControls.maxAmountPerPayment` in Stellar's seller/agent guide) that
a compromised agent simply stops running; a token allowance caps a total
but has no per-merchant sub-budgets, velocity, approval queue, or typed
denials. Tollgate's checks run in the vault contract — including in the
native x402 authorization layer (`__check_auth`,
[NATIVE-X402.md](NATIVE-X402.md)) — so the agent cannot bypass them by
skipping a wrapper, and parallel spends cannot race a stale counter.

## Adoption path (every step runnable from this repo)

1. **Evaluate offline, no keys, no chain.** `npm run quickstart` runs the
   402 → policy gate → typed-denial self-correction loop against a local
   merchant; `npm run scenarios` replays the three buyers above;
   `npm test` runs the 767 JS tests. The npm tarball is self-contained (docs/demo/examples/scripts/tests/contract source included), so the offline proof and operate commands below also run from the unpacked package, not only from a clone. Spend paths can point at your own
   RPC provider (`rpcUrl` on the clients, `TOLLGATE_RPC_URL` for MCP,
   the operate tools dashboard/report/notify/ttl-keeper and every
   RPC-touching demo incl. verify-live, and
   `TOLLGATE_HORIZON_URL` for the dashboard/report denial-history
   scan; https-only off loopback, junk refuses startup named). The
   deploy scripts honor the same env: `TOLLGATE_RPC_URL` is passed to
   the stellar CLI as `--rpc-url` and `TOLLGATE_FRIENDBOT_URL`
   overrides the testnet faucet, junk refusing named before any
   deploy; unset keeps the public testnet defaults
   instead of the rate-limited public endpoints. This is the "feel it before funding
   anything" step.
2. **Design the policy before funding.** One policy JSON flows through
   `npm run lint` (dead guards and contract-rejected configs fail before
   a deploy transaction is spent), `tollgate_recommend` / `src/recommend.js`
   (grid-searches caps from labelled legit/attack traffic), the simulator
   (`src/simulate.js`), and `npm run diff` (previews a later policy change
   as weakening/tightening). The owner sees the worst-case number before
   any money moves. Starting points: `examples/policy-research.json` and
   `examples/policy-shopping.json` — example templates derived from the
   runnable scenarios (`examples/scenarios.js`), not user data; copy one
   and replace the example merchant/owner/agent addresses and amounts
   with your own, then lint before funding.
3. **Deploy your own vault.** `npm run deploy-vault -- policy.json
   --token C… --source my-owner --fund 20` is dry-run by default (prints
   the exact stellar CLI sequence, executes nothing); `--execute` runs it.
   Proven live on testnet 2026-12-21 in four shapes — native XLM, USDC
   (in-cap spend settled, over-cap refused #5), mid-sequence deposit
   failure (exit 2 naming step + vault, recovery funded the same vault),
   and deploy-step failure (no vault, no transaction) — all our own
   self-deployments, not external users; vault IDs and ledgers are in the
   README. Friction, stated plainly: `--execute` needs the stellar CLI
   and a built wasm, and the owner identity must exist locally. There is
   no hosted one-click deploy today.
4. **Integrate the agent.** `VaultClient.spend` (README, ~10 lines) with
   typed `{code, message, fix}` denials the agent self-corrects on; or
   the `tollgate-mcp` package bin (`npx -y
   --package=github:weq34293/tollgate tollgate-mcp`, no clone needed;
   `npm run mcp` from a clone) for the eight MCP tools (lint/diff/simulate/recommend/
   check/spend/request/pending, read-only public-key mode available); or
   `payViaFacilitator` for native x402 through a facilitator (policy
   preflight → `/verify` → re-check → `/settle`, unknowable outcomes
   flagged `outcomeUnknown`, never a clean-looking failure).
5. **Operate.** `npm run dashboard -- --registry my-vaults.json`
   (your fleet console — `[{name?, contractId, agent, asset?}]`, or
   `TOLLGATE_REGISTRY`; bare `npm run dashboard` serves the demo
   fleet, and a malformed/missing registry fails named at startup
   instead of silently showing the demo or an empty console;
   per-vault lint and diff preview), `npm run notify` (approval requests pushed to
   Slack/Discord/generic webhooks), `npm run report -- --format csv
   --out audit.csv` (accounting-ready audit export, exact stroops,
   per-asset totals), `npm run ttl-keeper` (weekly cron so an idle vault
   does not archive). Pause, agent-key rotation, and one-way revoke are
   owner actions enforced on-chain.

## What it costs, and the (unvalidated) pricing hypothesis

Costs that exist today, all on-chain and checkable:

- **The vault funding is the budget, not a fee.** The owner deposits what
  the agent may spend; unspent funds stay withdrawable by the owner.
- **Stellar transaction fees** are paid by whoever submits each
  transaction; on the native x402 path a facilitator may sponsor fees
  (Coinbase and OpenZeppelin hosted facilitators both settled 0.5 XLM
  testnet payments from the vault on 2026-12-18 — txs in the README).
  The facilitator does not custody funds; neither does Tollgate.
- **Tollgate itself charges nothing today.** This repo is the product;
  there is no hosted service, no fee switch in the contract, and no
  revenue. Any number below is a hypothesis, not a price list.

Pricing hypothesis (explicitly unvalidated — zero users means zero
willingness-to-pay evidence): the contract and clients stay open and
self-hostable, because a brake you must trust a vendor to run is a weaker
brake; the chargeable layer would be the operated surface owners do not
want to run themselves — hosted fleet console, approval notifier, TTL
keeper, and audit-export retention — priced per vault per month, with
the free tier being exactly this repo. What would falsify it: owners
self-hosting the console happily (then there is no business, only a
public good), or buyers demanding semantic payment review instead
(Stellar Policy Pay already adds GenLayer review; Tollgate's intent
layer is deterministic purpose binding — category/hosts/ceiling —
not a semantic verdict).

## Mainnet readiness gates (what stands between this and real money)

1. **External audit.** None yet; the contract is unaudited and
   SECURITY.md says do not fund it with mainnet value you cannot lose.
   Small caps are the intended starting point even after an audit.
2. **Mainnet facilitator behavior** for the native x402 payer is
   unproven ([NATIVE-X402.md](NATIVE-X402.md) gap list); testnet
   acceptance by two hosted facilitators is proven, mainnet is not
   claimed.
3. **Circle USDC** on mainnet is a token-address config change (the demo
   uses a test issuer through the SEP-41 SAC), but that exact
   configuration has not been run.
4. **Owner-key custody** is the root of trust (compromise is total);
   production guidance would need multisig/hardware owner setups, which
   are not built or documented here.
5. **Operations burden**: allowlist maintenance as merchants change, TTL
   keeper cron, notifier hosting. The tools exist; nobody external has
   run them for a month and reported the friction.

## Next validation steps (plan, not results)

- Put the offline quickstart + deploy-vault path in front of agent
  operators already paying for x402 APIs and measure where they stop;
  the deploy toolchain step is the predicted drop-off.
- One design partner running a capped testnet vault against real API
  traffic would be worth more than any further scenario we author
  ourselves — the three scenarios above are synthetic and self-graded.
- Only after that: test whether the hosted-console hypothesis has a
  buyer, before building any billing.

## Evidence pointers

| Claim | Pointer |
|---|---|
| Worst case is the window budget, not the balance | `npm run scenarios` (compromised-agent replay); weighted-window bound fuzzed in `npm test` |
| Denials are typed and self-correctable | `npm run quickstart`; error codes 1–20 in README Architecture |
| Native x402 payer accepted by real facilitators | README "Live on Stellar testnet": Coinbase + OpenZeppelin settle txs, 2026-12-18 |
| Deploy-your-own-policy works end to end | README deploy-vault section: four live testnet shapes, 2026-12-21, self-deployments |
| Rivals match single rows, combination unmatched | [COMPARISON.md](COMPARISON.md), re-checked 2026-12-19 (Leash Orbit not re-verified) |
| Zero users / unaudited / testnet-only | SECURITY.md "Known limits"; this page, first paragraph |
