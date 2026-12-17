# Native x402 payer (`__check_auth`) — design, evidence, remaining gaps

Status as of 2026-12-18: **implemented and host-tested locally; not
deployed to the live testnet fleet, and facilitator acceptance is not
yet proven.** Testnet-only, unaudited — same as the rest of Tollgate.

## Why

x402 exact on Stellar is not a pre-signed transaction: the buyer signs
a Soroban authorization entry for exactly one SEP-41
`transfer(from = buyer, to = payTo, amount)`, and a facilitator
verifies/settles it. Stock buyer-side protection is a client-side JS
cap (`spendControls.maxAmountPerPayment`) that the agent itself can
edit away. Tollgate's vault previously sat beside that flow (custom
`spend()` entry + an x402-style merchant loop). Now the vault can be
the payer address itself, so the policy is enforced inside the
authorization the facilitator settles — there is no transfer out of
the vault that skips the policy, and no backend executor is added.

## How it works

`PolicyVault` implements `CustomAccountInterface`
(`contracts/policy-vault/src/lib.rs`):

- `Signature = BytesN<64>`: the agent's raw ed25519 signature over the
  host-computed signature payload, verified against the agent
  account's master key (extracted via the SDK's `hazmat-address`
  feature). This assumes the agent is a plain G account whose master
  key is its signer — true for Tollgate-generated agent keys. A
  contract-account agent denies `#20 UNSUPPORTED_AGENT_KEY` and keeps
  using `spend()`. A bad signature panics in `ed25519_verify`, the
  standard custom-account auth failure.
- Contexts are default-deny: exactly one context, a `transfer` on the
  policy token with `from = vault`. Anything else — other assets,
  `approve` allowances, batched/multiple contexts, contract creation
  — denies `#19 UNSUPPORTED_AUTH_CONTEXT`. The length check runs
  first, so no extra context can slip past unexamined.
- Policy validation is the identical `validate()` used by `spend()`
  (revoked → paused → expired → amount → per-tx cap → self-dealing →
  allowlist → window → merchant sub-budget → velocity → approval
  threshold), with one exception: the balance check is skipped
  because the token contract is already on the call stack during
  auth and Soroban forbids contract re-entry. It is also unnecessary:
  the token's own transfer enforces the balance atomically and rolls
  the auth-path recording back if it cannot pay. The native path
  therefore never returns `#9`; `check_spend` still does.
- Accounting happens in `__check_auth` (window, merchant bucket,
  velocity, `spend` event), before the token moves. Facilitator
  `/verify` simulation discards the recording; settlement executes it
  for real. Any later failure in the transaction rolls the recording
  back with everything else. Replay protection is the host's auth
  nonce + signature expiration ledger (the x402
  `maxTimeoutSeconds` window).
- Approval tier: a native payment above the owner's threshold denies
  `#15 APPROVAL_REQUIRED`. An auth entry cannot wait for a human, so
  large payments queue via `request_spend` / `approve_spend` instead.
  Native x402 is the automatic tier only.
- `spend()` / `withdraw()` are unaffected: they move tokens from
  inside the vault, so the token's `require_auth(vault)` is satisfied
  by invoker auth and never reaches `__check_auth` — no double
  accounting, no agent signature demanded. This is regression-tested
  under real (non-mocked) authorization.

JS: `src/x402-auth.js` `buildNativeX402AuthEntry()` constructs the
signed entry (legacy `Address` credentials — what stock x402 clients
produce today — or `AddressV2`, whose payload also binds the payer
address; the vault accepts both because the host computes the
payload). Denials #19/#20 are in `DENY_REASONS` with agent-facing
fixes. The policy simulator needs no change: it mirrors `validate()`,
which both paths share.

## Evidence (local, reproducible)

- `cargo test` in `contracts/policy-vault`: 66 tests, including 11
  new ones — direct `__check_auth` invocation (valid recording,
  typed policy denials, every non-exact context shape, bad signature,
  cumulative window budget across auth-only payments, approval
  threshold, paused/revoked, contract-account agent #20) and
  end-to-end through the host with real signed authorization entries
  (legacy + V2 credentials settle and record exactly once; over-cap
  transfer denied by host auth; `spend`/`withdraw` do not
  double-count).
- `npm test`: 109 JS tests, including 5 for the entry builder
  (exact-transfer shape, vault-as-payer credentials, signature
  verifies against an independently recomputed payload hash for both
  credential versions, payee/amount tampering invalidates it).

## Not yet proven / remaining work

1. **Facilitator acceptance.** No live `/verify` + `/settle` against
   a facilitator (Built on Stellar / Coinbase) with a
   contract-account payer and a `BytesN<64>` signature has been run.
   The entry is protocol-shaped and host-verified locally, but a
   facilitator could still reject C-address payers or non-standard
   signature shapes in its own pre-checks. Proving this needs a
   testnet deployment of the new wasm plus either the `@x402/*`
   client packages (third-party install, pending owner approval) or
   a manual facilitator API call with a hand-built payload.
2. **Live fleet runs the previous wasm.** The 5 testnet vaults do not
   have `__check_auth` yet; redeploying the fleet (and re-running
   verify-live + a native settle/deny pair on-chain) is the next
   step after facilitator acceptance.
3. **Stock client signer compatibility.** Whether
   `@x402/stellar`'s signer interface can produce a custom-account
   signature (vs. assuming a G payer) is unverified; today the agent
   builds the entry with `src/x402-auth.js` and hands it to the
   merchant/facilitator.
4. **Verify/settle race.** Between facilitator `/verify` simulation
   and settlement, policy or budget can change; settlement then
   fails on-chain. Merchants should use the upfront payment flow (or
   accept that risk) — this is inherent to authorization-entry
   payments, and the failure is a clean denial, never an over-limit
   payment.
5. **Master-key assumption.** If the agent account's master key is
   ever rotated away from being its signer (multisig reconfiguration),
   native payments deny at signature verification while `spend()`
   keeps working; rotate the vault's agent to a plain G account to
   restore the native path.
