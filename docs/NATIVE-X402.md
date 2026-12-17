# Native x402 payer (`__check_auth`) — design, evidence, remaining gaps

Status as of 2026-12-18: **implemented, host-tested locally, and
proven live on Stellar testnet** — a dedicated vault on the current
wasm settled a compliant x402 exact payment through `__check_auth`
and denied over-cap (#5) / over-approval-threshold (#15) payments in
the auth layer on-chain (tx hashes under Evidence below). The
5-agent fleet still runs the previous wasm, and third-party
facilitator acceptance is not yet proven. Testnet-only, unaudited —
same as the rest of Tollgate.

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

## Evidence (live on Stellar testnet, 2026-12-18)

Reproduce from scratch: `bash scripts/deploy-native-x402.sh` (always
rebuilds the wasm, deploys a fresh vault, funds + allowlists, runs
`demo/native-x402-demo.js`, writes `demo/native-x402-deployment.json`).
Policy: per-tx cap 2 XLM, approval threshold 1 XLM, window 5 XLM,
10 XLM deposited. The merchant account submits the agent-signed auth
entry directly, playing the facilitator's settlement role — no
third-party facilitator is involved in these txs.

- Vault `CA4PQ2AUFJVCSK4TXCPAVT2YGRPHC667GANOVKRO2P3C4LJNI5QIB6GA`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CA4PQ2AUFJVCSK4TXCPAVT2YGRPHC667GANOVKRO2P3C4LJNI5QIB6GA)),
  wasm sha256 `f9be1c42bba85a857a0996607e55a647c265798559ca9dc01b1f963824ae78d2`.
- Compliant 0.5 XLM exact payment (legacy Address credentials)
  settled through `__check_auth`: tx
  `78acadc397be925b44ab535c573e2d88b37c496edf7b455926b103d2fa54811a`
  (ledger 6304263). Enforce-mode simulation (the facilitator
  `/verify` equivalent) passed first.
- Over-cap 3 XLM denied by the auth layer, #5 PER_TX_CAP_EXCEEDED:
  enforce-simulation denial, then force-submitted failed tx
  `42f91842fb1ccc5862b5d82348e2b2cbe464f811d3f2f41e01241eb4f316cdd6`
  (ledger 6304264; #5 re-decoded from its diagnostic events).
- Over-threshold 1.5 XLM denied by the auth layer, #15
  APPROVAL_REQUIRED: enforce-simulation denial, then force-submitted
  failed tx
  `f1d34943dc02e2bc622e384fd814601ee4587cadadea9fcb10bbed52e495a108`
  (ledger 6304266). Native x402 is the automatic tier only, live.
- Stranger payee 0.1 XLM denied #6 MERCHANT_NOT_ALLOWED in
  enforce-mode simulation (default-deny allowlist, no tx needed).
- Accounting after all of the above: window spent exactly 0.5 XLM /
  tx_count 1, vault balance 9.5 XLM — the denials recorded nothing.
- `npm run verify-live` re-checks this keylessly: evidence txs on
  Horizon (SUCCESS/FAILED), denial codes re-decoded from RPC
  diagnostics while retention lasts, and a bogus-signer auth entry
  in enforce-mode simulation must be rejected inside the deployed
  vault's `__check_auth` (ED25519 verification failure) — a
  pre-`__check_auth` wasm reports a non-existent function instead.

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
   The entry is protocol-shaped, host-verified locally, and now
   settled/denied on testnet with the merchant submitting directly,
   but a facilitator could still reject C-address payers or
   non-standard signature shapes in its own pre-checks. Proving this
   needs either the `@x402/*` client packages (third-party install,
   pending owner approval) or a manual facilitator API call with a
   hand-built payload against the live vault above.
2. **Live fleet runs the previous wasm.** The 5 testnet fleet vaults
   do not have `__check_auth` yet (the evidence vault above is
   standalone); redeploying the fleet on the current wasm is the
   next step after facilitator acceptance.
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
