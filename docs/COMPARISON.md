# Honest comparison (checked 2026-12-18; dashboard row re-checked
against official repos/docs 2026-12-19)

Spending limits for agents are a crowded field, including in this
hackathon. This table only claims what Tollgate actually ships and
can prove on-chain today; where others are ahead, it says so.
Sources are the projects' public repos/docs at the date above.

| Capability | Tollgate | OZ `spending_limit` | Stellar Policy Pay | Leash Orbit | AgentVault | Bridle |
|---|---|---|---|---|---|---|
| Rolling-window budget on-chain | ✅ weighted (no boundary double-spend) | ✅ | ✅ | channel-based | ✅ | ✅ |
| Per-tx cap | ✅ | — | ✅ | — | ✅ | ✅ |
| Merchant allowlist (default-deny) | ✅ ≤64 | — | ✅ | — | ✅ | ✅ |
| Per-merchant sub-budgets | ✅ #14, mid-window caps count spent | — | — | — | — | — |
| Tx-count velocity | ✅ | — | — | — | — | — |
| Human approval queue above threshold | ✅ #15, re-validates on approve | — | semantic review (GenLayer) | — | — | review threshold |
| Typed agent-facing denials `{code,message,fix}` | ✅ codes 1–20 | — | partial | attacks table | — | — |
| Self-dealing guard (agent/owner/vault/token) | ✅ #13 | — | — | — | — | — |
| Agent key rotation, budget inherited | ✅ | signer revoke | passkey | — | — | — |
| Fleet dashboard + approval notifier | ✅ 5 live vaults, Slack/Discord approval notifier, per-vault policy lint + weakening-highlighted diff preview (sub-budgets and owner/agent identity editable in preview) | — (library policy; no dashboard) | ✅ hosted workspace (vaults, limits, payment history) + Telegram pairing | live landing (not re-verified 2026-12-19) | ✅ web dashboard (allowance meter, pending human sign-off queue, attack playground) | ✅ owner dashboard (overview/transactions/policy; live demo is sample data; alerts in-page only, no email/push) |
| Owner audit export (CSV/JSON) | ✅ spends/denials/approvals, exact stroops, per-asset totals | — | — | — | — | — |
| Policy linter (dead-guard detection) | ✅ approval tier / sub-budget that can never fire, velocity-unreachable budget, all-capped caps-sum ceiling, exact effective ceiling | — | — | — | — | — |
| MCP tools for agents | ✅ 8 tools: lint/diff/simulate/check/spend/request/pending/recommend | — | ✅ | — | — | — |
| Native x402 `__check_auth` payer | ✅ live on testnet (settle + #5/#15 auth-layer denial txs; Coinbase + OpenZeppelin facilitators `/verify`+`/settle` accepted; 5-agent fleet redeployed onto the same wasm 2026-12-18) | smart-account native | ✅ | ✅ channels | ✅ | — |
| Semantic/intent review | ❌ rules only, no off-chain verdict | — | ✅ GenLayer | — | oracle guard | watchers can freeze |
| Live product entry | console page + verify-live | docs | hosted + Telegram | ✅ live app + demo | testnet proof | testnet v2 |
| Tests | 213 JS + 67 contract | audited library | — | 49 + CI | 11 contract | 38 |

Where Tollgate is behind, plainly: its native x402 payer
(`__check_auth`, docs/NATIVE-X402.md) is proven live on testnet
(compliant settle + #5/#15 auth-layer denial txs, and both Coinbase
and OpenZeppelin hosted facilitators accepted and settled a
vault-payer payment, and the 5-agent testnet fleet was redeployed
onto that wasm 2026-12-18); it still has no semantic intent review
and no external users. Where the combination is
unmatched in the field above: per-merchant sub-budgets + tx-count
velocity + a human approval tier + typed self-correcting denials +
a live 5-agent fleet dashboard with a Slack/Discord approval
notifier and per-vault lint/diff preview (several rivals ship a
dashboard of their own, as the table shows), all decided by the
contract on-chain with no backend executor in the payment path.
Stellar's own x402 guide states the gap this fills: *"There is no
policy layer for x402 on Stellar today."*
