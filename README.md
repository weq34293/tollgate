# Tollgate — policy-bound wallets for AI agents on Stellar

AI agents can pay now (x402, MPP) — but owners have no brakes. Tollgate is the
spend guard: a human grants an agent a **policy** (daily budget, per-transaction
cap, merchant allowlist, velocity limit, expiry, instant revoke), and every
payment is checked against that policy **before anything is signed**. Allowed
payments settle on Stellar with the policy id in the memo, so every agent spend
is attributable and verifiable on-chain by tx hash.

Built for **Stellar Hacks: Full Orbit** (connects two '26 mixtape tracks:
agent payments × smart-account policy).

## How to run
```bash
npm install
npm test          # policy engine tests (7)
npm run demo      # end-to-end on Stellar testnet: fund, pay, deny x3
npm run dashboard # http://localhost:4020
```
No secrets needed; the demo creates fresh testnet accounts via friendbot.

## What the demo proves (Stellar testnet)
- Agent pays merchant 1.5 XLM within policy → settles, tx hash + ledger printed
- 3 XLM payment → denied (per-tx cap), never signed
- Payment to non-allowlisted merchant → denied
- Second 2 XLM payment → denied (daily budget)
See `demo/demo-result.json` for the recorded run with explorer links.

## Architecture
- `src/policy.js` — pure policy engine (deterministic, fully unit-tested)
- `src/tollgate.js` — the guard: evaluate first, sign only if allowed
- `src/stellar.js` — testnet settlement (classic payment + policy memo)
- `src/dashboard.js` — zero-dependency owner dashboard

## Roadmap (hackathon window)
- Soroban policy-vault contract: enforcement moves on-chain (owner deposits,
  agent key can only spend within policy, owner revokes) — JS guard becomes
  the client, contract is the judge-proof enforcement layer
- x402/MPP merchant integration: agent pays 402 endpoints through Tollgate
- USDC (SEP-41) support, multi-agent policies, spend indexer dashboard
