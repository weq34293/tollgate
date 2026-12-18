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
  fixed order and returns a typed error code (1–20) on denial.
- Self-dealing is denied on-chain (#13): the agent cannot pay itself,
  the owner, the vault, or the token contract, and none of them can
  be allowlisted.
- **Native x402 path** (`__check_auth`, docs/NATIVE-X402.md): the
  vault authorizes exactly one shape — a single `transfer` of the
  policy token out of the vault — after verifying the agent's
  ed25519 signature over the host payload against the agent
  account's master key (plain G agent assumed; contract-account
  agents deny #20) and running the identical policy/accounting as
  `spend`. Everything else denies #19. Above-threshold native
  payments deny #15 and must queue for approval. Proven live on
  testnet (settle + #5/#15 denial txs, and Coinbase + OpenZeppelin
  facilitator `/verify`+`/settle` acceptance, docs/NATIVE-X402.md);
  the 5-agent fleet was redeployed onto this wasm 2026-12-18
  (wasm hash `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`). The auth path emits no
  vault event (facilitators reject non-transfer events under the
  exact scheme); indexers recover native spends from the transfer
  event.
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
  days on writes (only once <1 day remains), so an active vault never
  archives; an idle one still counts down to archival, which is
  **fail-closed** — the host errors instead of silently dropping a
  cap. The owner-side keeper (`src/ttl.js`, `npm run ttl-keeper`,
  `OwnerClient.checkTtl/maintainTtl`) closes the lifecycle: it reads
  `liveUntilLedgerSeq` for the instance, contract code, every
  allowlisted merchant's cap/window entries and the vault's token
  balance, extends entries at/under ~7 days back to ~30 days
  (`extendFootprintTtl`), and restores archived critical entries
  first (`restoreFootprint`); anyone may pay the fee, no contract
  auth is involved, and it works while paused/revoked. Run weekly
  (cron) it keeps an idle vault alive indefinitely — live-verified
  2026-12-18 on both fleets, most recently extending the redeployed
  fleet from ~120k ledgers to 518,400 (~30 days). Remaining limit: a missing merchant entry cannot
  be distinguished from a never-created one via `getLedgerEntries`,
  so the keeper reports it "absent" and never tries to restore it;
  if a merchant bucket itself archived, the vault still restores and
  the bucket surfaces on the next spend's simulation. Restore is
  mock-tested; no live entry has archived yet to restore for real.

## Reporting

Open a GitHub issue on this repository for anything that is not
sensitive. For a vulnerability that could drain a vault, please
describe the check-order step it bypasses (error codes 1–20 in the
README's Architecture section) so it can be reproduced against the
contract tests in `contracts/policy-vault/src/test.rs`.
