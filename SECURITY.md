# Security model & reporting

Tollgate is **testnet-only and unaudited**. Do not fund a vault with
mainnet value you cannot afford to lose; small caps are the intended
starting point.

## Trust model

- **Owner key** is the root of trust: it sets policy, approves large
  spends, pauses, rotates the agent key, revokes (one-way) and
  withdraws. Compromise of the owner key is total.
- **Agent key** can only call `spend` / `request_spend` on its vault.
  Worst case against a buggy or compromised agent is bounded by the
  policy itself: per-tx cap, weighted rolling-window budget,
  per-merchant sub-budgets, merchant allowlist (default-deny),
  velocity limit, expiry, and a human approval queue above the
  owner's threshold. The compromised-agent scenario is replayed in
  `examples/scenarios.js` (`npm run scenarios`): 24 units of attack
  traffic spends the 5-unit window budget, not the balance (any trailing window-length span releases under 2x the limit).
- **No backend executor**: there is no off-chain verdict in the
  payment path. The Soroban contract checks every spend on-chain in a
  fixed order and returns a typed error code (1–18) on denial.
- Self-dealing is denied on-chain (#13): the agent cannot pay itself,
  the owner, the vault, or the token contract, and none of them can
  be allowlisted.
- Deployment requires the owner's auth (`__constructor` calls
  `owner.require_auth()`), so nobody can deploy a look-alike vault
  naming a victim as owner and an attacker as agent.

## Known limits

- Testnet only; the USDC demo uses a test issuer (Circle USDC on
  mainnet is a token-address config change, not a code change).
- No external audit, no external users yet — the live fleet,
  scenarios and on-chain denial transactions in the README are the
  evidence, not traction claims.
- Policy changes are owner-only and take effect immediately; a cap
  set or lowered mid-window counts what was already spent.
- Storage TTL: instance and per-merchant entries are extended ~30
  days on writes. A vault (or one merchant bucket) idle longer than
  that archives **fail-closed** — the host errors instead of silently
  dropping a cap — and anyone can restore the entry, but clients do
  not yet automate restore, so it surfaces as unavailability, not a
  typed denial.

## Reporting

Open a GitHub issue on this repository for anything that is not
sensitive. For a vulnerability that could drain a vault, please
describe the check-order step it bypasses (error codes 1–18 in the
README's Architecture section) so it can be reproduced against the
contract tests in `contracts/policy-vault/src/test.rs`.
