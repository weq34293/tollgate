# Tollgate — policy-bound wallets for AI agents on Stellar

AI agents can pay now (x402, MPP) — but owners have no brakes. Tollgate is
the brake: the owner funds an on-chain **policy vault**, and the agent can
only spend inside the policy — per-transaction cap, weighted rolling-window budget,
merchant allowlist (default-deny), velocity limit, expiry, one-way revoke.
The agent never holds a key that can move the money on its own; the
Soroban contract checks every spend before any token moves, and every
denial is a typed, machine-readable error code so the agent can
self-correct instead of guessing.

Built for **Stellar Hacks: Full Orbit** (agent payments × smart-account
policy — the two gaps the official Ideas page names: agent wallets with
real limits, and an agent payments dashboard).

## Live on Stellar testnet

- Latest hardened policy vault: `CC4K3WFL7HUVNDRPUYM43ABSN2M6QIN6K23AKDV7A6D3SBYK35FYEQKM`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CC4K3WFL7HUVNDRPUYM43ABSN2M6QIN6K23AKDV7A6D3SBYK35FYEQKM))
  — self-dealing guard (#13: the agent can never pay itself, the owner,
  the vault, or the token contract, and none of them can be allowlisted;
  owner == agent is rejected at construction), allowlist capped at 64
  merchants, past-expiry policies rejected at construction/update, every
  owner action emits an audit event.
  First vault: `CB5PB5WTIONHADBJ2FOYEZ3CCEP4ZL7FMLMQF2UTCTYXZLHLYEBL74CL`
- Compliant agent spend: tx `2f733f179bc2ea654bab305e199bbc7b1a29f6f10cc189fdb81df386b28b2323`
- x402 merchant paid through the vault: tx `c2393acc2e6d179dab17d04771013c10855012bee643ebf20c431d20e038cd15`
- Full enforcement run (deploy → fund → spend → over-cap/stranger/window/
  post-revoke denials): `bash scripts/deploy-testnet.sh`, ids in
  `demo/vault-deployment.json`
- 4-agent fleet (research / shopping / api-USDC / first-vault) indexed
  live by the dashboard: 9 spends landed, 4 denials stopped on-chain.
  Registry `demo/vaults.json`, USDC evidence `demo/usdc-demo.json`,
  redeploy with `bash scripts/deploy-fleet.sh`.

![Tollgate fleet dashboard](docs/assets/dashboard-fleet.png)

## How to run

```bash
npm install
npm run verify-live         # 3s, no keys/toolchain: live contracts deny
                            # over-cap + stranger spends, right now
npm test                    # 22 JS tests: policy, stroops, simulator, indexer
bash scripts/setup-toolchain.sh   # official Rust + Stellar CLI (once)
cd contracts/policy-vault && cargo test   # 24 contract tests
cd ../.. && bash scripts/deploy-testnet.sh  # deploy + enforcement demo
TOLLGATE_KEEP_LIVE=1 bash scripts/deploy-testnet.sh
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run vault-demo
TOLLGATE_AGENT_SECRET=$(stellar keys secret tollgate-agent) npm run x402-demo
bash scripts/deploy-fleet.sh  # 3-agent fleet incl. USDC vault + denials
npm run dashboard           # http://localhost:4020 (fleet, live-indexed)
```

## Architecture

- `contracts/policy-vault/` — Soroban contract (Rust, SDK 30). Vault holds
  funds; `spend` checks revoked → paused → expired → amount → per-tx cap →
  self-dealing (#13) → allowlist → window budget → velocity → balance, in that order, and the
  first failure is the returned error code (1–13; #12 = allowlist over
  the 64-merchant cap, duplicates deduped). Owner actions (deposit,
  withdraw, pause/unpause, limit updates, allowlist edits) all emit
  audit events, and an expiry ledger in the past is rejected at
  construction and on update instead of bricking the vault. The window is
  ledger-based (~17,280 ledgers/day) and weighted-rolling: the previous
  window's spend decays linearly across the current one, so spending the
  full limit at a window boundary does not restore a full limit one
  ledger later. Amounts are i128 stroops, state updates before
  transfer, and the chain serializes calls — parallel spends cannot both
  pass against a stale total, and a restart cannot reset the budget.
- `src/vault.js` — JS client. Structured denials `{code, message, fix}`,
  exact stroops conversion (rejects >7 decimals), `checkSpend` dry-run.
- `src/simulate.js` — policy simulator: replay historical/simulated agent
  traffic against a policy before funding it; mirrors contract semantics.
- `src/policy.js` — off-chain policy mirror (default-deny allowlist).
- `demo/x402-merchant.js` — 402 paid API settled through the vault:
  quote → policy-checked on-chain spend → retry with tx proof → resource.
- `src/indexer.js` — event indexer: Soroban spend + owner audit events +
  Horizon failed
  transactions (denials, with typed codes replayed via `check_spend`) +
  live policy/window/balance reads per vault.
- `src/dashboard.js` — zero-dependency fleet dashboard (HTML + /api/fleet).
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
pause, tighten limits, or revoke (one-way) and withdraw at any time.
