# Honest comparison (re-checked against official repos/docs 2026-12-25)

Spending limits for agents are a crowded field, including in this
hackathon. This table only claims what Tollgate actually ships and
can prove on-chain today; where others are ahead, it says so.
Every row was re-checked 2026-12-25 against the projects' official
repos/docs (OpenZeppelin policies docs; Stellar-Policy-Pay
frontend/backend/contracts; Anekenonso/AgentVault;
Bridle-Stellar contract/backend/frontend; rizkyrakhman23/leash,
official repo created 2026-12-20). Leash checks payments in an
off-chain policy engine before the x402 client signs, backed by a
testnet allowance vault that, by its own README, limits amounts,
not recipients; approval webhooks are on its roadmap. A "—" means
no evidence found in those official sources on that date, not
proof of absence.

| Capability | Tollgate | OZ `spending_limit` | Stellar Policy Pay | Leash Orbit | AgentVault | Bridle |
|---|---|---|---|---|---|---|
| Rolling-window budget on-chain | ✅ weighted (no boundary double-spend) | ✅ rolling ledger window | daily (UTC-day) + weekly + lifetime caps | rolling caps (off-chain engine) | ✅ rolling 23h | calendar-day cap (resets 00:00 UTC), not rolling |
| Per-tx cap | ✅ | — (window total only) | ✅ per-payment cap | ✅ per-payment cap (off-chain) | ✅ `per_tx_cap` | ✅ per-call maximum |
| Merchant allowlist (default-deny) | ✅ ≤64 | — in `spending_limit` (separate `recipient_guard` policy exists in the library) | ✅ recipient allowlist | host/payee allow/deny lists (off-chain) | ✅ ≤32 | ✅ ≤50, with category per entry |
| Per-merchant sub-budgets | ✅ #14, mid-window caps count spent | — | — | — | — (per-token caps on roadmap) | — (category tags, no per-category cap found) |
| Tx-count velocity | ✅ on-chain | — (`frequency_limit` proposed, not shipped; 815-entry history cap is capacity, not a velocity limit) | backend request rate limits (off-chain) | per-minute rate limit (off-chain) | — | backend rate limits 60/key/min (off-chain); an on-chain minimum interval was marked completed in its Wave issue #102, but is not in the contract README's enforced list as of 2026-12-25 |
| Human approval queue above threshold | ✅ #15, re-validates on approve | — in `spending_limit` (`simple_threshold` multisig in same library) | semantic review (GenLayer), no human queue | approval threshold (off-chain; approval webhooks on roadmap) | ✅ out-of-policy payments queue for human sign-off (MAX_PENDING 25) | — (owner kill switch; no approval queue found) |
| Typed agent-facing denials `{code,message,fix}` | ✅ codes 1–20 | contract error codes only (e.g. `SpendingLimitExceeded`) | partial: `{code,message}` errors, no `fix` | partial: rule-named rejections, no `fix` field found | partial: contract error codes | partial: typed `Rejected(reason)` on-chain + plain-language reasons in dashboard, no `fix` field found |
| Self-dealing guard (agent/owner/vault/token) | ✅ #13 | — | — | — | partial: self-recipient attack in containment test, blocked/queued | — |
| Agent key rotation, budget inherited | ✅ | signer add/remove | ✅ issue/rotate agent key (rotation invalidates old key) + executor rotation; passkey owner | — | — (zero-balance session keys; no rotation found) | add/remove agent addresses (≤10) |
| Fleet dashboard + approval notifier | ✅ 5 live vaults, Slack/Discord approval notifier, per-vault policy lint + weakening-highlighted diff preview (sub-budgets and owner/agent identity editable in preview) | — (library policy; no dashboard) | ✅ hosted workspace (vaults, limits, payment history) + Telegram pairing | Observatory dashboard (Horizon-read; demo data labelled) | ✅ web dashboard (allowance meter, pending human sign-off queue, attack playground) | ✅ owner dashboard (overview/transactions/policy; live demo is sample data; alerts in-page only, no email/push) |
| Owner audit export (CSV/JSON) | ✅ spends/denials/approvals, exact stroops, per-asset totals | — | — (payment history in workspace; no export found) | audit ledger (no export found) | — | ✅ CSV export of filtered transactions (≤5,000 rows, exact amounts) |
| Policy linter (dead-guard detection) | ✅ approval tier / sub-budget that can never fire, velocity-unreachable budget, all-capped caps-sum ceiling, exact effective ceiling | — | — | — | — | — |
| MCP tools for agents | ✅ 8 tools: lint/diff/simulate/check/spend/request/pending/recommend | — | ✅ stdio MCP server | ✅ MCP server | — | ✅ `bridle-mcp` (read-only policy tools; opt-in `pay`/`fetch_paid_url`) |
| Native x402 `__check_auth` payer | ✅ live on testnet (settle + #5/#15 auth-layer denial txs; Coinbase + OpenZeppelin facilitators `/verify`+`/settle` accepted; 5-agent fleet redeployed onto the same wasm 2026-12-18) | smart-account native | ✅ `__check_auth` validates approved x402 transfer | off-chain pre-sign check + testnet allowance vault (limits amounts, not recipients, per README) | HTTP 402 paid API; passkey/`__check_auth` listed on roadmap, not claimed shipped | — (relayer pre-check; x402 facilitator settling on its own bypasses it, per their README) |
| Semantic/intent review | ◐ deterministic intent binding (owner-declared category/host+port/per-intent ceiling, adversarially audited host normalization, typed denials, off-chain preflight in `src/intent.js`, wired opt-in into VaultClient spend paths + payViaFacilitator + MCP spend tools (owner env TOLLGATE_INTENT_POLICY, startup-validated) before any RPC/facilitator call); no semantic/LLM verdict | — | ✅ GenLayer | solvency rule (spend only earnings + small float; off-chain) | — (owner kill-switch/pause; no oracle guard found) | — (owner kill switch; no watchers found) |
| Live product entry | console page + verify-live | docs | hosted + Telegram | Observatory + testnet vault | testnet proof (17 receipts) | testnet-deployed contract + dashboard (demo sample data) |
| Tests | 718 JS + 67 contract | audited library | contract + backend suites (count not stated) | 157 tests (README) | contract + app suites incl. 5,000-op property tests (count not stated) | contract/backend/frontend suites + CI (count not stated) |

Where Tollgate is behind, plainly: its native x402 payer
(`__check_auth`, docs/NATIVE-X402.md) is proven live on testnet
(compliant settle + #5/#15 auth-layer denial txs, and both Coinbase
and OpenZeppelin hosted facilitators accepted and settled a
vault-payer payment, and the 5-agent testnet fleet was redeployed
onto that wasm 2026-12-18); its intent layer is deterministic purpose
binding, not semantic/LLM review, and it has no external users. Rivals match or beat it on several single
rows above — AgentVault also queues out-of-policy payments for a
human, Bridle also exports CSV and ships an MCP server, Stellar
Policy Pay adds GenLayer semantic review and key rotation, and
several ship a dashboard of their own. Where the combination is
unmatched among the re-verified columns above: per-merchant
sub-budgets + on-chain tx-count velocity + a dead-guard policy
linter + typed self-correcting denials with a `fix` field + a live
5-agent fleet dashboard with a Slack/Discord approval notifier and
per-vault lint/diff preview, all decided by the contract on-chain
with no backend executor in the payment path. Stellar's own x402
guide states the gap this fills: *"There is no policy layer for
x402 on Stellar today."*
