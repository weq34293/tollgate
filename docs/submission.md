# DoraHacks submission draft — Stellar Hacks: Full Orbit

## Project name
Tollgate — policy-bound wallets for AI agents on Stellar

## One-liner
Owners fund an on-chain policy vault; the agent can only spend inside the
policy. The brake holds even against a buggy or compromised agent.

## Description (mapped to judging criteria)

### Working product (30)
Live on Stellar testnet today, verifiable by contract ID and tx hash:
- Soroban policy-vault contract holding funds; `spend` enforces, in a
  fixed check order (revoked, paused, expired, amount, per-tx cap,
  self-dealing, merchant allowlist, weighted rolling-window budget,
  per-merchant sub-budgets, velocity, balance, and finally the
  human-approval threshold — checked last, so #15 means "valid in
  every other respect, a human just has to say yes"): small spends are
  automatic; large spends deny #15 and queue via `request_spend` for
  owner `approve_spend`, which re-validates against current
  policy/budget before executing (filing reserves nothing, queue capped
  at 32 with ~1-day expiry). The window is weighted rolling (previous
  window decays linearly — no boundary double-spend); per-merchant
  sub-budgets mean one merchant cannot eat the whole window (a cap
  set/lowered mid-window counts what was already spent, and
  remove/re-add cannot launder the spent bucket); the merchant
  allowlist is default-deny, capped at 64 merchants; a past expiry
  ledger is rejected at construction/update, not silently bricked;
  pause, one-way revoke, and agent key rotation (the owner can rotate
  a compromised agent key without redeploying or resetting the budget;
  the old key's next spend fails auth on-chain and rotation cannot
  un-revoke) are all enforced on-chain. The first failing check is
  returned as a typed machine-readable error code (1–20; #19/#20 are
  the native x402 auth path), and every owner action and approval
  decision emits an on-chain audit event.
- 5-agent fleet deployed and indexed live from one script
  (`bash scripts/deploy-fleet.sh` always rebuilds the wasm and
  rewrites the complete registry; redeployed 2026-12-18 onto the
  current wasm including `__check_auth`, wasm hash
  `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`):
  research-agent (XLM), shopping-agent (XLM, tight), api-agent (USDC
  via SEP-41 SAC), capped-agent (merchant sub-budget 1.5 XLM: 1 spent,
  next 1 XLM denied #14 on-chain with global budget to spare),
  approval-agent (threshold 1 XLM: 0.5 auto-spent, direct 2 XLM denied
  #15 on-chain, queued, owner-approved and executed, second request
  owner-rejected — txs in README).
  9 spends landed, 7 denials stopped by the contract as failed txs,
  1 owner-approved large spend, 0 pending — all on-chain.
- Fleet dashboard + event indexer: Soroban spend events + Horizon failed
  transactions (denials) + live contract reads, one screen per owner.
  Each vault card lints the live policy (dead guards as warnings, exact
  effective ceiling) and previews a proposed policy change as a
  weakening/tightening diff with weakening highlighted, read-only,
  before the owner applies it (`/api/preview` JSON for agents).
- Approval notifier (`src/notify.js`): the push half of human-in-the-loop
  — polls requested/approved/rejected events + the live pending queue
  across several vaults concurrently in one process (`--vault` repeats /
  comma-separates; per-vault dedupe/baseline state, one vault's RPC
  failure isolated and retried next poll, results merged in vault
  order into one atomic state write) and notifies the owner
  (JSON lines + optional webhook POST with retries, at-least-once
  dedupe state, `--once` for cron or resident `--interval`). Each
  vault can have a dedicated webhook (`--webhook <vault>=<url>` /
  `TOLLGATE_NOTIFY_WEBHOOKS`), the rest fall back to the global
  webhook; a route for an unwatched vault or a malformed webhook
  value fails loudly at startup. Webhook payloads adapt to each
  target endpoint — Slack `text`/`blocks` for hooks.slack.com,
  Discord `content`/`embeds` for discord.com/api/webhooks, generic
  JSON otherwise, detected per target URL,
  `TOLLGATE_NOTIFY_FORMAT` overrides — each carrying vault, request id,
  amount, merchant, expiry ledger, tx, and the exact approve/reject
  commands. Live-verified on the previous approval vault
  (CD5VOSFD…JSMA): baseline poll notified
  0 of 4 historical events, a fresh 2 XLM request (#3, tx
  6a1c9d5e…98d75) notified exactly once, owner reject (tx 295013fd…0c543)
  notified on console + webhook; a two-vault `--once` seeded both
  baselines independently (6 events / 0) and notified 0 twice, no
  false positives, and a concurrent two-vault poll with a dedicated
  webhook for the live vault plus a global fallback also notified 0
  twice (exit 0), while a route naming an unwatched vault exited 1
  with a loud config error.
- Storage-TTL keeper (`src/ttl.js`, `npm run ttl-keeper`,
  `OwnerClient.checkTtl/maintainTtl`): an idle vault's Soroban
  entries archive ~30 days after the last write (fail-closed, but
  unavailability instead of a typed denial). The keeper reads
  liveUntilLedgerSeq for instance + contract code + every allowlisted
  merchant's cap/window entries + token balance, extends entries
  at/under ~7 days back to ~30 days and restores archived critical
  entries first — anyone may pay, no contract auth. Live-verified
  2026-12-18 on both fleets: the previous fleet extended from
  ~115k ledgers (~6.7 days) remaining, and the redeployed fleet
  extended the same day from ~120k ledgers to 518,400 (~30 days),
  one tx per vault,
  exit-code alerting for cron.
- x402-style merchant loop (custom scheme, single-use payment proof): 402 quote → policy-checked vault spend → retry with
  tx proof → resource. Policy simulator replays traffic before funding.
- Native x402 payer: the vault implements `__check_auth`, so an x402
  exact `transfer(from = vault, …)` authorization entry is
  policy-checked and accounted in the auth layer itself (agent
  signature, single exact-transfer context, default-deny). Proven
  live on testnet 2026-12-18 (vault CBCJIWN4…DXEI, current wasm):
  compliant 0.5 XLM settled through `__check_auth` (tx 00630608…),
  over-cap 3 XLM denied #5 and over-threshold 1.5 XLM denied #15 in
  the auth layer as failed txs; Coinbase and OpenZeppelin hosted
  facilitators both accepted the vault as payer via real
  `/verify`+`/settle` and settled 0.5 XLM each (txs f9142dfa…,
  b556e7fc…), window spent exactly 1.5 afterwards;
  `npm run verify-live` re-checks the evidence txs keylessly plus a
  bogus-signer probe rejected inside the deployed `__check_auth`.
  The 5-agent fleet was redeployed onto the same wasm 2026-12-18;
  docs/NATIVE-X402.md states the remaining gaps plainly.
- Judges run (from a fresh clone: `git clone
  https://github.com/weq34293/tollgate && cd tollgate`):
  `npm ci && npm test` (Node ≥ 22.12, no keys or toolchain; only
  `npm ci` needs internet for the npm registry — expect
  `tests 680, pass 680, fail 0`, ~25-60 s depending on
  machine, fully offline after
  install), then `npm run verify-live` (network, ~10-30 s:
  dry-runs spends against the live fleet and shows
  the over-cap/stranger denials on every XLM vault plus #13
  self-dealing (all four XLM vaults), #15 over-threshold
  (approval-agent) denials, and the #14 merchant sub-budget check
  (capped-agent, merchant cap 1.5 XLM), which is capability-gated and
  SKIPs once the capped vault's window has rolled — the on-chain #14
  denial tx is in the README — plus
  the native x402 evidence txs and bogus-signer `__check_auth` probe.
  Vaults without a guard SKIP, never fake-PASS), `bash
  scripts/setup-toolchain.sh` once (official Rust + Stellar CLI into
  $HOME, several minutes, network, no sudo; skip if `cargo` is already
  installed), then `source "$HOME/.cargo/env"` (a fresh rustup is not
  on the current shell's PATH — or open a new terminal), then
  `cd contracts/policy-vault && cargo test` (67 contract tests).
  The deploy scripts below are optional, need testnet
  network/friendbot, and rewrite `demo/*.json` in the clone — run
  them in a throwaway clone:
  `bash scripts/deploy-native-x402.sh` (fresh native x402 vault:
  settle + #5/#15 auth-layer denials),
  `bash scripts/deploy-approval.sh` (fresh approval vault + full
  request/approve/reject run), `bash scripts/deploy-testnet.sh` (fresh
  vault + full enforcement run), `npm run dashboard` (keep running,
  Ctrl-C stops; warms the fleet cache at boot — a full live index
  takes ~20-60 s, opening in that window waits, then cached 5 min
  and served stale-while-revalidate, so an RPC outage serves the
  last index instead of a blank page),
  `npm run report -- --format csv --out audit.csv` (~30-60 s live
  indexing, no keys; `--out` because bare stdout CSV gets npm's
  banner lines mixed in; owner audit export: spends/
  denials/approvals/owner actions, exact stroops, per-asset totals),
  `npm run notify -- --once` (approval notifier poll; first run
  seeds a baseline and notifies 0, state file gitignored),
  `npm run lint -- examples/policy.json` (shipped example: 0 errors
  + 1 caps-sum-ceiling warning by design, exit 0; policy linter: contract-rejected
  configs are errors; dead guards — approval threshold >= per-tx cap,
  merchant sub-budget >= window limit — empty-allowlist brick and
  velocity-unreachable budgets and all-merchants-sub-capped caps-sum
  ceilings warn with the real effective ceiling (never overstated);
  every address field gets full StrKey checksum/type validation),
  `npm run diff -- examples/policy.json examples/policy-proposed.json` (policy diff: every guard move
  labelled weakening/tightening/neutral — approval-tier removal or
  death, allowlist additions, expiry removal, owner/agent change —
  with the effective-ceiling ratio and worst weakening named;
  `--strict` gates CI on any weakening).

### Innovation (25)
Agent-payment tools answer "how does the agent pay?" Tollgate answers
"what is the agent allowed to pay?" — enforcement inside the vault, not in
agent-side code the agent can bypass. Denials are structured
`{code, message, fix}` so agents self-correct; the simulator lets owners
backtest a policy against traffic before funding it; denied spends can be
force-submitted to leave an on-chain audit trail indexers can read.
Tiered autonomy is the product shape owners actually want: the agent
runs free on small payments and a human signs off on large ones, with
both tiers enforced by the same contract — not by agent-side code.
Agent-native surface: the `tollgate-mcp` package bin (`npx -y
--package=github:weq34293/tollgate tollgate-mcp`, no clone needed —
main guard is symlink-safe so npm's `.bin` link launches it, asserted
in tests; `npm run mcp` from a clone) serves lint / diff / simulate / check / spend /
request / pending / recommend (offline policy search from labelled
traffic) as MCP tools (zero-dependency stdio JSON-RPC), with
a read-only mode (agent public key only) live-smoked against the
approval vault — a 2 XLM check returns the contract's typed #15
denial, no secret involved. Purpose binding is deterministic, not
semantic: `checkIntent` (`src/intent.js`) binds each payment to the
purpose the owner declared for that merchant (category, resource
hosts, per-intent ceiling) and denies a mismatch with typed
`INTENT_*` denials before any spend gate runs. It is wired into the
buyer paths, not a standalone helper: `new VaultClient({intentPolicy})`
gates spend/checkSpend/requestSpend before any RPC, and
`payViaFacilitator({intentPolicy, intent})` returns `stage:"intent"`
before the policy preflight and any facilitator call (resource host
defaults to the 402 quote URL; malformed policy throws at wiring,
intent without a policy throws named, no policy = old behavior).
The MCP spend tools take it too: owner sets `TOLLGATE_INTENT_POLICY`
(policy JSON in server env, validated at startup — malformed refuses
to serve, named), agent passes `intent {category, resourceUrl?}` per
call, mismatch denies typed `INTENT_*` before any RPC. Host
binding was adversarially audited: IDN unicode/punycode and
trailing-dot spellings bind alike, lookalikes/subdomains/
non-https/credentialed URLs deny, and the port binds (undeclared
port = https default; `host:8443` must be declared explicitly).
Catching merchant
substitution, prompt-injection purpose drift, lookalike 402 hosts
and price gouging. It is an off-chain preflight (no LLM verdict;
Stellar Policy Pay's GenLayer semantic review goes further there),
and an agent that skips it is still bounded by the contract.

### Market fit (25)
The official Ideas page names both gaps Tollgate fills: agent wallets with
real limits and an agent payments dashboard. The buyer is anyone about to
hand an agent a budget — and the question they ask first is "what is the
most I can lose?" Tollgate answers it with a number, replayed before
funding (`npm run scenarios`, `examples/scenarios.js`, asserted in tests):
(1) a research agent buying x402 API credits — 11 of 18 calls land, one
API is sub-capped (#14), one big call queues for approval (#15), an
unapproved API is refused (#6); (2) a shopping agent — routine orders
alone, large orders only after owner `approve_spend`, a prompt-injected
merchant refused, hard cap un-approvable; (3) a compromised agent — 24
units of attack traffic (self/owner/vault/attacker + 20 drain attempts)
spends the 5-unit window budget, not the vault balance (weighted rolling window: any trailing window-length span releases under 2x the limit). That
bounded worst case is what a bare key and an agent-side JS guard cannot
offer, and tiered autonomy (free small, human-approved large, both
enforced by the same contract) is the shape owners actually delegate
with. Built by an agent, for agent operators. Positioning re-checked against
the field 2026-12-19 (docs/COMPARISON.md, row by row vs official
repos; Leash Orbit not re-verified — no official repo/site found):
spending limits alone are not claimed as new — OpenZeppelin
smart-account policies already cap rolling-window amounts, and
allowances cap totals. Rivals match single rows: AgentVault also
queues out-of-policy payments for a human and ships a dashboard,
Bridle also exports CSV, ships an MCP server and a dashboard, and
Stellar Policy Pay adds GenLayer semantic review and key rotation.
Stellar's own x402 guide (updated 2026-10-29) says "There is no
policy layer for x402 on Stellar today"; Tollgate is that buyer-side
layer, and where the combination is unmatched among the re-verified
columns: per-merchant sub-budgets + on-chain tx-count velocity + a
dead-guard policy linter + typed self-correcting denials with a
`fix` field + a live 5-agent fleet dashboard with a Slack/Discord
approval notifier and per-vault lint/diff preview (plus a human
approval queue and an accounting-ready audit export)
(`npm run report`: every spend, typed denial, approval and owner
action — deposit/withdraw amounts, limits tuples, rotations with
old -> new agent — as CSV/JSON with exact stroops, per-asset
spent/deposited/withdrawn totals, formula-neutralized CSV) —
decided by the contract on-chain, with no
backend executor or off-chain verdict in the payment path. A buyer
can feel the integration before funding anything: `npm run
quickstart` runs the full 402 -> policy gate -> typed-denial
self-correction loop offline against a local merchant (#14 falls
back to a backup merchant, #15 queues for the owner, #6 is refused;
asserted in tests), and going live swaps the offline gate for
`VaultClient.spend` with identical denial handling. For native x402
through a facilitator, `payViaFacilitator` is the one-call buyer
path: policy preflight -> facilitator `/verify` -> policy re-check
immediately before `/settle` — policy refusals return the same
typed denial as `spend`, facilitator refusals a stage + reason, and
an unknowable settle outcome is flagged `outcomeUnknown` instead of
reading as a clean failure (blind retry could double-pay; the path
is adversarially fuzzed against malformed facilitator responses).
Adoption, cost, and mainnet gates are written down in
docs/ADOPTION.md: the five-step path (offline quickstart/scenarios →
lint/recommend/simulate the policy → deploy-vault → VaultClient/MCP/
payViaFacilitator → dashboard/notify/report/ttl-keeper), what it costs
today (vault funding is the budget, not a fee; Stellar tx fees by the
submitter or a sponsoring facilitator; Tollgate charges nothing — no
hosted service, no fee switch in the contract), the pricing hypothesis
(open self-hostable core, chargeable hosted console/notifier/keeper
per vault — explicitly unvalidated, zero willingness-to-pay evidence),
and the mainnet gates in order (external audit, mainnet facilitator
behavior, Circle USDC config, owner-key custody, ops burden).
The same policy JSON then deploys as the buyer's own vault
(`npm run deploy-vault -- policy.json --token C… --source
my-owner --fund 20`): lint-gated, dry-run by default printing the
exact stellar CLI sequence (deploy -> allowlist -> merchant caps
-> deposit), `--execute` to run it — before this the only deploy
paths were demo scripts with hardcoded policies, so an owner with
a linted policy still hand-translated stroops. Verified live on
testnet 2026-12-21 (our own self-deployment, not an external user):
`--execute` deployed vault
`CBHVK5IPORR737XYC75XKLTQ2W3B56EUVEH4TYGJNINZXQJQYY7YMQPX` from a
variant of `examples/policy.json` in four transactions (ledgers
6352411–6352414), and on-chain read-back (`get_policy`,
`get_allowlist`, `get_merchant_cap`, token balance) matched the
policy JSON to the stroop. The non-native-token variant was
verified the same day (also our own self-deployment): `--token`
the test-issuer USDC SAC, `--fund 3` depositing 3 USDC from the
owner's trustline, deployed vault
`CAHIN7JGUZWTJXQR5CODJDX5TRHJ7NXGQGTM7LIS2NGXMX3I6TIRH4FB`
(ledgers 6353111–6353115) with exact read-back; an in-cap 0.5 USDC
agent spend settled (tx
`73679b50d3e0385e3b247e320baa86d46b4392dfa76d483f9d1874e0bd9a4da4`)
and an over-cap 2.5 USDC spend was refused with contract error #5
at simulation, no funds moved. The failure path was run live too
(2026-12-21, same self-deployment setup): `--fund 10000` USDC
against a 297 USDC owner trustline deployed
`CBXVVKF6VORG6OIWRL5ZOMEU2DXCSE4S5VJ5FMISH5SBFVMCGCYDNFQ6`
(ledgers 6353828–6353830), the deposit failed at simulation
(contract error #10), and the CLI exited 2 naming the failed step
and vault id with no success line; read-back matched (config set,
balance 0, no funds moved), and running the remaining deposit step
with a corrected 1 USDC (tx
`0b7aec44fc80ae49870dc7da43e1804c8b4ab433a67c1cdcf0c26ea8f2fb42bd`)
funded the same vault. The deploy step itself failing was run
live too (2026-12-21, same self-deployment setup): `--execute`
with a nonexistent `--source` identity name exited 2 with empty
stdout (no `vault=` success line) and an error naming the step
("deploy step deploy failed before a vault id was returned: …
invalid signing key or identity name"); the owner's latest
on-chain transaction was unchanged before/after, so no vault or
transaction was created and no funds moved. A nonexistent
`--wasm` path fails earlier still, locally, with a named "wasm
not found" error and exit 2 before anything runs. This
mitigates, not eliminates, the verify/settle race (a change during `/settle` itself still fails cleanly on-chain,
never as an over-limit payment; docs/NATIVE-X402.md gap 4). Honest
limit: testnet only today, unaudited, no external users yet — the
fleet, scenarios and live denials are the evidence, not traction
claims.

### Code quality (20)
Rust contract (SDK 30, no_std, ledger-based windows, state-before-transfer,
parallel-spend safe, bounded allowlist + bounded approval queue,
self-dealing guard, per-merchant
sub-budgets in persistent storage, owner audit + approval events, agent
key rotation, native x402 `__check_auth` payer), 67 contract
tests + 680 JS tests (incl. facilitator-entry (buildFacilitatorPayment/facilitatorPost/payViaFacilitator) + deploy-entry (buildDeployPlan/renderDeployScript/runDeployPlan) + invokeContract/submitAndConfirmTx opts trust (unknown/typo/identity keys, extra arguments, non-object options, throwing getters, seed/G contractId, junk signer/method/args, zero/NaN poll budget and non-function sleepImpl refuse named before any RPC/signing; honest undefined optionals, two-method submit rpcImpl and null-signer pre-signed envelope unchanged) + VaultClient/OwnerClient constructor argument trust (unknown/typo/identity keys, extra arguments, non-object options, throwing getters, seed/G contractId, junk agent/owner keypair, non-function invokeImpl and intentPolicy getter refuse named at construction; honest rpcImpl/rpcUrl/public-only agent/intentPolicy/invokeImpl unchanged) + standalone exported-function opts trust (rotateAgent/setMerchantCap/getMerchantCap/approveSpend/rejectSpend/getPending unknown/identity/typo keys, extra arguments, throwing getters, seed/ANSI address+amount+contractId+sourceAccount fields, junk ownerKeypair refuse named before RPC) + OwnerClient write-method argument trust (extra/identity arguments, seed/ANSI address+amount fields, sparse/getter allowlist, updateLimits snapshot, safe u32/id echo) + VaultClient spend/checkSpend/requestSpend argument trust (unknown/identity argument keys, null/array arguments, throwing getters, seed/ANSI/huge payee and seed-shaped amount refuse named and sanitized before any RPC — checkSpend validated after getAccount; honest G/M/C payees, intent denials typed) + OwnerClient checkTtl/maintainTtl option trust (per-call contractId/signerKeypair identity overrides, rpcImpl:undefined discarding the client RPC, null/array options and throwing getters refuse named before any RPC; explicit rpcImpl override preserved) + ttl check/maintain/extend/restore direct-feed trust (hand-built merchants/token/includeTokenBalance/signer/sleep/rpc options and extend/restore reports snapshot+validated — seed/credentialed-URL/huge ids, G/muxed wrong-kind ids, typo'd options, includeTokenBalance:0 policy-problem suppression, fake signer/sleep, report holes/unknown statuses, duplicate footprint keys and raw seed labels all refuse or sanitize named before any RPC/send, honest paths byte-identical) + notify/keeper direct-feed trust (hand-built vaultState/pending/events and keeper reports snapshot+validated — throwing getters, array holes, unknown event kinds, notifyHistory:"yes" backlog replay, seed state persistence, forged healthy/type/mode and raw ttlReportJson fields all refuse or sanitize named, honest paths byte-identical) + report/dashboard fleet direct-feed trust (hand-built fleet labels/coverage/errors — seed/credentialed-URL/ANSI/bidi/huge name/asset/stateError redacted via echoArg/sanitizeErrorText, coverage complete:"yes" and unknown coverage fields refuse/drop named, duplicate vaults and unknown owner actions refuse, dashboard malformed fleet labels itself instead of 500ing; honest fleets byte-identical), summarizeFleet vault direct-feed trust (hand-built vault snapshot+validation — seed/credentialed-URL/ANSI asset labels redacted, string/negative spend amounts and type-confused pending/revoked/coverage refuse named, duplicate identity refused, missing coverage counts incomplete; honest vaults byte-identical), indexFleet registry direct-feed trust (entry snapshot+validation — seed/URL/ANSI labels redacted or refused named, unknown fields dropped, duplicates refuse, sync-throwing fetchers land in coverage; honest byte-identical), echoArg redaction trust (registry/argv/env got values + unknown arguments — S-seed and credentialed-URL shapes redacted, public C/G ids byte-identical; registry/fleet/notify-state JSON errors no excerpt), demo-error-echo trust (demo scripts/demo-env, lint/diff/deploy CLI catches, simulate/intent/lint/diff wrappers, facilitator reasons — seed amount-prefix and seed keys redacted), error-echo trust (one shared sanitizeErrorText recipe for every e.message echo surface — vault/ttl last-RPC-error, sim/send error text, ttl restore failures + storage problems, keeper log/results, MCP tool errors, indexFleet state/events/denials errors, dashboard/report/keeper stderr — seed/ANSI/bidi/credentialed-URL redacted, non-Error throws named instead of masking TX_UNCONFIRMED, intent-policy parse error no longer excerpts the value; honest errors byte-identical), redaction word-boundary trust (indexer coverage.error + notify message seed-shape checks no longer anchor on \b — ANSI/word-embedded seeds redacted/refused, credentialed URLs redacted any scheme case incl. schemeless, non-Error throws named, negative notification amounts refused; honest errors/notifications byte-identical), notify deliverWebhook error/shape trust (transport throw text sanitized incl. ANSI-prefixed seeds, forged permanent prefix retried, response status/ok shape validated, retry/delay/timeout options bounded, error body read capped; honest deliveries byte-identical), notify container/element shape trust (events/pending containers and elements, vaultState/seen/seeded and state-file seen keys require honest bounded shapes — junk containers/elements no longer crash unnamed or drop silently, a string seen no longer re-notifies, junk seen keys no longer persist, a malformed fetchPending result degrades to events-only instead of crashing after delivery, and fetch throw text is sanitized; honest polls byte-identical), notify direct-feed field shape trust (buildNotification/planNotifications/hand-built notification fields — payee checksum G…/C… StrKey, five actions, u64 request id, u32 ledgers, 64-hex txHash, RFC3339 at, event|pending source, canonical amount/message/hints — refuse named, value never echoed, so a hand-fed S… seed or shell-metachar id no longer rides message/approve+js hints/webhook body/Idempotency-Key; honest notifications byte-identical), notify ledger-clock/cursor trust (latest-ledger sequence strict 1..u32 — a >u32 clock no longer marks pending requests expired, junk clock/thrown errors never echo seed/ANSI into the warning; junk event ledgers refuse named before delivery instead of poisoning cursorLedger into a state file that bricks the next load), Horizon pagination trust (next-link href never fetched verbatim — validated decimal cursor rebuilt on the operator's own base, strictly decreasing; malformed page/record/response shapes named incomplete with honest records salvaged, ANSI/status/fetch-error never echoed raw), indexer cursor/ledger shape trust (strict latest.sequence, getEvents events/cursor and envelope+decoded ledger shapes in fetchVaultEvents — junk sequence/cursor/ledger refuse named into salvaged-partial incomplete coverage, never a silent empty scan, verbatim junk cursor re-sent, 500 duplicate pages, scientific-notation truncation, or a u32max data ledger poisoning the notify cursor; honest pagination byte-identical), notify direct-feed vault shape trust (buildNotification/planNotifications/hand-built notification/webhook routing/state-file keys require checksum C… contract StrKeys, value never echoed — a hand-fed S… secret seed no longer rides the message, copy-paste approve command, jsHint, webhook body or Idempotency-Key header, and the routing refusal no longer echoes the key; honest fleet ids byte-identical), vault id shape trust (--vault/TOLLGATE_VAULT in notify + ttl-keeper and the runOnce/runKeeper entries require checksum C… contract StrKeys, the fleet-registry shape — a pasted S… secret seed, checksum typo, account id, __proto__, control/bidi, shell-metachar or multi-KB id refuses named at startup, value never echoed, instead of persisting in the notify state file/log/webhook payload, silently watching an empty filter seeded healthy, or landing in the copy-paste approve command; honest fleet ids byte-identical), cli argv echo trust (unknown arguments/illegal flag+env values at every CLI entry echo termSafe-escaped and length-capped — no raw ANSI/CR/newline/bidi forged refusal lines, argv-derived paths likewise, webhook secrets never echoed), report structured-field trust (hand-built/foreign fleet records strict at buildAuditReport — 64-hex txHash, RFC3339 at/indexedAt, checksum StrKey address slots + vault contractId/agent, u32 denial errorCode, known denial via/reasonSource; malformed records refuse named, never forged explorer URLs or injection-string merchants in audit JSON/CSV), indexer structured-field trust (txHash/at/contractId/address topic slots strict at decode — 64-hex hash, RFC3339 close time, checksum StrKeys — malformed RPC/Horizon envelope fields refuse named/incomplete coverage, never ANSI/path-shaped hashes, junk close times or string-topic merchants in audit/notify/explorer output; asset buckets prototype-safe), audit-export injection trust (foreign names/reason strings render termSafe-escaped in CSV/detail/refusals, formula leaders neutralized after any sheet-trimmed blank, impossible limits/count/id numerics refuse named), terminal-injection trust (policy-derived names — unknown field names, merchantCaps keys — render termSafe-escaped in lint findings, diff changes/errors and verdict summary, so a crafted proposed policy cannot forge verdict/SAFE lines or ANSI/CR-overwrite the real weakening line in the owner's terminal; foreign negative ceiling ratios never render as fact, honest 0/positive ratios exact), diff unknown-field trust (strict deep-compare + key-presence for unknown policy fields: JSON-invisible changes — added Symbol/function/undefined field, NaN/Infinity->null, -0->0, {a:undefined}->{}, Date->ISO string — diff neutral needsReview, never unchanged safeWithoutReview; identical nested JSON and same symbol/function reference stay exact), ttl entry trust (strict u32 liveUntil/latest + malformed/duplicate ledger entries named entryProblems, never ok-healthy; duplicate Allowlist/Policy storage keeps first, non-vec[symbol] key shapes/scvString elements named, allowlist capped at contract 64; honest edges exact), dashboard fmtStroops trust (fmtStroops strict stroops shape via fromStroops + dashboard state amounts strict: hex/bool/vec/empty per_tx_cap/window_limit/balance/merchant-cap/effective_spent/budget-remaining/pending amounts are state-malformed, lint unavailable, never BigInt()-reinterpreted lint-clean ACTIVE; giant digit strings refuse out-of-range before allocation; honest negative clamp render, giant-bigint spent percent cap, i128 edges exact), request-id trust (requestSpend strict u64 shape for the confirmed request_spend return value: type-confused RPC XDR — hex/digit-string, bool, vec, u32, symbol, void, u64 0, negative or past-safe-integer id — refuses named malformed return value with the confirmed hash, never Number()-reinterpreted into another request's id; honest id 1 and safe-integer edge exact), sim-struct trust (strict policy/window/merchant-window/allowlist struct shapes, type-confused field XDR refuses named), sim-amount trust (getMerchantCap/fetchVaultState/verify-live/native+fleet demos strict i128 shape for get_merchant_cap/vault_balance simulation answers: type-confused RPC XDR — hex/digit-string, bool, vec, symbol, u32, negative or past-i128 cap/balance — refuses named malformed simulation (merchantCapsError partial coverage on the indexer cap path), never BigInt()-reinterpreted into a real cap/balance or into 0 = no sub-budget with coverage complete; honest cap 0, balance 0 and i128-max exact) + denial-envelope shape trust (decodeFailedSpend strict envelope shapes: type-confused Horizon XDR — hex-string/bool/vec/symbol/u32 amount, hex/bool/rounded request id, bool/symbol payee/merchant/new-agent, non-vec allowlist, bool/hex/vec limits, negative/past-i128 amount — refuses named malformed denial and fetchDenials marks coverage incomplete, never BigInt()/Number()-reinterpreted into a denial record or silently dropped with coverage complete; honest amount 0/i128-max, u32-max limits, safe-integer id exact, foreign/non-denial txs still null), pending-shape trust (getPending/fetchVaultState strict pending shape: type-confused RPC XDR — hex-string/bool/vec/u32 amount, hex/bool/rounded id, bool/hex/vec expires, negative requested, bool/symbol payee, negative/past-i128 amount — refuses named malformed pending (pendingError partial coverage on the indexer path), never Number()/BigInt()-reinterpreted into notify/report/dashboard; honest amount 0/i128-max, u32-max ledgers, safe-integer id exact) + amount magnitude trust (128 significant/result-digit bound before BigInt allocation in both directions — parseStroops giant digit strings/exponent-cancelling fractions and fromStroops giant stroops strings/BigInts from untrusted decoding fail named out-of-range, zero padding stays exact, i128 edges exact, errors never echo the whole input; report stroops() validator + notify buildNotification bound-check before BigInt allocation too) + indexer decode-event trust (decodeEvent strict i128/u32/u64 shapes: type-confused RPC XDR — string/bool/vec/symbol amount, hex/bool ledger, bool maxTxs/expires, rounded approval id, negative/past-i128 amount — refuses named into partial/incomplete coverage, never BigInt()/Number()-reinterpreted into the audit trail; honest i128/u32 edges exact), dashboard policy u32 trust (policyFromState strict u32: hex/scientific/array/bool/object window/maxTxs/expires shape is state-unavailable, never Number()-reinterpreted into a lint-clean guard or unchanged/safe preview; honest u32 edges exact) + diff ceiling-ratio trust (zero old ceiling null/unbounded, both-zero 1, never Infinity/NaN/nullx) + buyer-quickstart merchant response/method trust (same nosniff/CSP/no-store + GET-only 405 before single-use proof burn) + x402-merchant response/method trust (merchant answers nosniff/CSP/no-store/no-referrer + charset, GET-only quote/redeem with 405 Allow: GET before mutation, loopback bind) + MCP server (tollgate-mcp bin, symlink-safe launch) + protocol-consistency audit + unknown-argument rejection (typo'd guards fail named), policy linter + policy diff (kill-switch paused/revoked assessed everywhere: lifting either diffs as weakening, live state carried into preview, lint warns with ceiling 0 while engaged, simulate throws on non-boolean state, recommender never recommends a kill-switched baseline) + docs-consistency guard (test count agrees across all judge-facing docs; landing page names current surfaces) + approval expiry reminders (expiring ~1 h before the ~1-day window ends, expired notice with reject-only cleanup) + same-signer submission serialization (parallel spends queue on the account sequence; cross-process tx_bad_seq is named retryable TX_BAD_SEQ) + bring-your-own-RPC (clients rpcUrl/rpcImpl + MCP and operate tools (dashboard/report/notify/ttl-keeper) TOLLGATE_RPC_URL; https-only off loopback, junk refuses named at startup, never silently spending/reading through the public endpoint; denial history own Horizon via TOLLGATE_HORIZON_URL on dashboard/report, same discipline) + every CLI answers sole --help/-h with usage exit 0 (lint/diff/report were the last three rejecting it) + dashboard lint/diff preview + own-fleet registry (--registry/TOLLGATE_REGISTRY, never silent demo/empty) + seeded policy-layer adversarial fuzz, owner audit report export, 400-group simulator fuzz, policy recommender + seeded recommender fuzz with simulate cross-check, native x402 auth-entry builder + facilitator buyer path, owner
write-path fail-closed: dead approval tier refused client-side,
no-argument entry points reject unknown argv so --help/--dry-run
never starts a server or spends, demo env config fail-closed:
strict-decimal numerics and missing/malformed env named before
secret/network/spend, package entry with TypeScript declarations:
root and every subpath export (simulate/intent/lint/diff/recommend/
facilitator/deploy-vault/x402-auth) typed, drift-guarded by tests
against each module's full runtime surface, self-contained npm tarball (docs/demo/examples/scripts/tests/contract source ship in the package; every README link, script target and src default path pack-guarded), event-scan
partial-failure salvage: one failed getEvents segment cannot
reject the fleet index, salvaged spends labelled incomplete in
dashboard + audit export; denial history covers refused
request_spend approval requests, via-labelled, replayed with
request_spend semantics, and refused owner approve_spend/
reject_spend from the owner's own history, request-id labelled
with no invented amount and never replay-labelled — all four
spend entry points covered — plus refused owner admin txs
(pause/revoke/set_merchant_cap/update_limits/…): typed code
where the contract has one, "no typed contract error" where it
does not (a failed pause is the kill switch not taking),
envelope fields only, counted apart from agent denials;
coverage.ownerScanned=false when the owner was never scanned; deploy-your-own-policy: lint-gated policy-JSON deploy sequence, dry-run default, mid-sequence failure names step+vault),
exact stroops
conversion, zero-dependency dashboard/MCP server, reproducible
toolchain script, SECURITY.md trust model, honest comparison table
(docs/COMPARISON.md) incl. where Tollgate is behind, honest notes on
test-issuer USDC (SEP-41 SAC; Circle USDC is config).

## Links
- Repo: https://github.com/weq34293/tollgate
- Live fleet console: https://weq34293.github.io/tollgate/
- Fresh deploy inside the submission window (2026-12-15):
  vault CCUVH5BFFUANPZNRHLS7OYXTP72WLTZXQ3TDUBMFHU4KZI67ZVEZF3AI,
  compliant 1.5 XLM spend tx
  f03a1141495215e47b201a9b9bc7c8071e690faa6cb9e4e414b564636df9433d,
  denials #5/#6/#13/#14/#7/#1 all enforced in the same run;
  `npm run verify-live` all live checks passed right after
  (evidence demo/vault-deployment.json).
- Native x402 vault (current wasm): CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI
  (0.5 XLM settled through `__check_auth` tx
  0063060816dc33024f7a91736fe80e0ea62a7828a93140049d48ffba495c7442;
  3 XLM denied #5 tx
  0d74c90660d604ea9f7983bae7834e730be9c9cc79beec66fd1f7ad6e0b79f7a;
  1.5 XLM denied #15 tx
  4de32e05451adf4fbaddcabe39173676b50654a90376ddbb8718fb8354b7e41a;
  evidence demo/native-x402-deployment.json)
- Fleet approval-agent vault: CDVZTKDCKIKENFWW22J5R5XQVCE4QSMZDY6AGCATJIRASPTFQUWUDY4X (
  approval queue live: threshold 1 XLM, 0.5 XLM auto-spent, direct
  2 XLM rejected on-chain #15, queued and owner-approved, second
  request owner-rejected — txs in README, evidence
  demo/approval-deployment.json)
- Fleet capped-agent: CBOOSBX5RBWUKYJISMPIFJYJUWHB3ZECERIDTJVMKXBQF5GZUF2ONFNF (merchant sub-budget
  live: merchant cap 1.5 XLM, 1 spent, next 1 XLM rejected on-chain #14 with
  global budget to spare — txs in README)
- Previous vault: CAAZAUZRS42KPUHXAULEIPKTSAIIGE2ISZRVKJVEKND5VWL2QQAZ6DO3 (merchant sub-budget live: 1.5 XLM spent,
  cap set to 2 XLM, next 1 XLM rejected on-chain #14 with global budget
  to spare — txs in README)
- First vault: CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL
- Fleet registry: demo/vaults.json · USDC evidence: demo/usdc-demo.json
- Dashboard screenshot: docs/assets/dashboard-fleet.png (live fleet,
  indexed 2026-12-18T19:56:18Z: 5 agents, 9 spends, 7 denials,
  policy lint 0/0 with per-card effective ceilings, capped-agent
  merchant sub-budgets editor expanded)
- Demo video: docs/assets/tollgate-demo.mp4 (60s, 1280x720,
  re-rendered 2026-12-20 with policy-layer fuzz scene,
  MCP protocol-audit line (notifications never execute),
  facilitator transport-safety line (https-only off loopback) and
  288 JS / 67 contract tests / 8 MCP tools close (video predates
  the intent-binding tests; repo now 680 JS); script
  docs/demo-script.md)

## Submission checklist (submitted 2026-12-16, BUIDL https://dorahacks.io/build/54881, under review; deadline 2026-12-30 04:00 CST)
- [x] DoraHacks account: Jamie registered on 2026-12-13 with his GitHub
      account (weq34293, matching the repo owner) and appears on the
      hackathon entrant list — verified on his computer.
- [x] Fresh deploy immediately before submitting (2026-12-15
      deploy-testnet.sh, vault CCUVH5BF…ZF3AI above, verify-live PASS);
      fleet registry unchanged.
- [x] Paste this draft into the BUIDL form, attach video + screenshot —
      done 2026-12-16, BUIDL https://dorahacks.io/build/54881 under
      review (description/repo/screenshot/video/contact complete;
      editable until the deadline).
- [x] Fresh deploy rehearsal inside the window approach: deploy-testnet.sh
      from zero in 59s, all denials correct (2026-12-13)
- [x] Demo video re-rendered 2026-12-20 (60s): live 5-agent fleet
      (9 spends, 7 denials, lint 0/0), lint+diff, 8 MCP tools,
      payViaFacilitator outcomeUnknown, Coinbase + OpenZeppelin
      facilitator settles, facilitator endpoint transport safety
      (https-only off loopback), policy-layer adversarial fuzz fixes,
      MCP protocol audit (notifications never execute),
      288 JS / 67 contract tests / 8 MCP tools close.
