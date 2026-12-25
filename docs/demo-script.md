# Demo video script (60s, re-rendered 2026-12-26)

Render: `python3 scripts/make-demo-video.py` -> docs/assets/tollgate-demo.mp4
(1280x720, 60s). All numbers are verifiable in README.md; no users/revenue claimed.

1. **0:00 Title** (5s) — "Tollgate: policy-bound wallets for AI agents on
   Stellar. Agents can pay now. Owners have no brakes. Tollgate is the brake."
2. **0:05 Problem** (6s) — "A JS guard is a gentleman's agreement: the agent
   holds the key, parallel payments race the budget, a restart zeroes counters."
3. **0:11 Vault** (7s) — "The owner funds a Soroban policy vault. The agent can
   only call spend: per-tx cap, window budget, allowlist, merchant sub-budget,
   human approval queue, self-dealing block, key rotation, one-way revoke —
   checked by the contract before any token moves."
4. **0:18 Live fleet** (9s) — real testnet txs: capped-agent #14 merchant-cap
   denial, approval-agent #15 -> queue -> owner approve -> second request
   owner-rejected. Typed denial codes agents can act on.
5. **0:27 Dashboard** (7s) — 5 agents live, 9 spends, 7 denials, policy lint
   0 errors / 0 warnings with each card's effective window ceiling.
6. **0:34 Lint + diff + MCP** (7s) — lint catches dead guards and
   contract-rejected configs with the exact effective ceiling; diff labels
   every guard move weakening/tightening with the ceiling ratio; 8 MCP tools
   (lint/diff/simulate/recommend/check/spend/request/pending);
   protocol-consistency audit: notifications never execute.
7. **0:41 Native x402** (8s) — payViaFacilitator: policy preflight -> /verify
   -> policy re-check -> /settle in one call; an unknown settle outcome is
   flagged outcomeUnknown (reconcile before retrying — no blind double-pay).
   Coinbase and OpenZeppelin facilitators each settled 0.5 XLM through the vault.
   Facilitator endpoint URLs are https-only off loopback (http loopback
   stays legal for a local mock), so the apiKey and signed payment
   payload never travel in cleartext.
8. **0:49 Policy-layer fuzz** (6s) — seeded adversarial fuzz vs a
   no-weaker oracle found an approval-tier death mislabelled as
   tightening, an empty allowlist reporting a nonzero ceiling, and
   merchant caps past i128 max slipping through; all fixed, fail-closed
   on malformed values, regression tests lock the invariants in.
9. **0:55 Close** (5s) — "Give your agent a budget, not your keys.
   720 JS tests, 67 contract tests, 8 MCP tools."
