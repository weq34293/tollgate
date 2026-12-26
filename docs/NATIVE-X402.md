# Native x402 payer (`__check_auth`) — design, evidence, remaining gaps

Status as of 2026-12-18: **implemented, host-tested locally, and
proven live on Stellar testnet** — a dedicated vault on the current
wasm settled a compliant x402 exact payment through `__check_auth`
and denied over-cap (#5) / over-approval-threshold (#15) payments in
the auth layer on-chain (tx hashes under Evidence below). Two
third-party facilitators — Coinbase (`x402.org/facilitator`) and
OpenZeppelin hosted testnet — have since accepted the vault as
payer through their real `/verify` + `/settle` endpoints and settled
0.5 XLM each on-chain. The 5-agent fleet was redeployed onto the
same wasm 2026-12-18 (wasm hash `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`),
and a fleet vault (research-agent) has since settled a native x402
payment through the Coinbase facilitator (Evidence below).
Testnet-only, unaudited —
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
  velocity), before the token moves. The auth path deliberately
  emits **no** vault `spend` event: the exact scheme allows only
  the token's `transfer` event in the simulation, and both hosted
  facilitators reject any other contract event with
  `invalid_exact_stellar_payload_event_not_transfer` (measured
  2026-12-18, see Evidence). Direct `spend()`/`approve_spend()`
  keep the richer event; the indexer recovers native-x402 spends
  from the SEP-41 transfer event itself. Facilitator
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
entry directly for the denial evidence; the facilitator settles
below went through the facilitators' own endpoints.

- Vault `CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI`
  ([explorer](https://stellar.expert/explorer/testnet/contract/CBCJIWN4D5XHNVUPC6T225SS5DOF5SC2ZHVGIJYCDIWAOOOVBL7NDXEI)),
  wasm sha256 `8b3e6aaaf6c83d23fbde71efa328b8f1f9f6479fc7bc7c16aeb1e627d5c22a91`.
- Compliant 0.5 XLM exact payment (legacy Address credentials)
  settled through `__check_auth`: tx
  `0063060816dc33024f7a91736fe80e0ea62a7828a93140049d48ffba495c7442`
  (ledger 6307294). Enforce-mode simulation passed first.
- **Third-party facilitator acceptance (2026-12-18):** hand-built
  exact payloads (`src/facilitator.js`, no `@x402/*` packages) for
  0.5 XLM, payer = this vault, were POSTed to both public
  facilitators. Coinbase `https://x402.org/facilitator`:
  `/verify` → `{"isValid":true}`, `/settle` → success, tx
  `f9142dfa5849ecb6206ffe542099461a62e6b4bf5a093b39f1146bf1c7b75697`.
  OpenZeppelin hosted testnet
  `https://channels.openzeppelin.com/x402/testnet`: `/verify` →
  `{"isValid":true}`, `/settle` → success, tx
  `b556e7fcbf36fc9303f508181603cbf0ef4016536b16c66f5913d40cd3e702ff`.
  Raw responses are appended in `demo/facilitator-evidence.json`.
  The first attempts against the previous vault were rejected by
  both with `invalid_exact_stellar_payload_event_not_transfer`
  because `__check_auth` emitted a vault `spend` event; suppressing
  that event on the auth path (regression-tested) is what made
  acceptance pass — a real interoperability constraint, found by
  measuring, not assumed.
- Over-cap 3 XLM denied by the auth layer, #5 PER_TX_CAP_EXCEEDED:
  enforce-simulation denial, then force-submitted failed tx
  `0d74c90660d604ea9f7983bae7834e730be9c9cc79beec66fd1f7ad6e0b79f7a`
  (ledger 6307295; #5 re-decoded from its diagnostic events).
- Over-threshold 1.5 XLM denied by the auth layer, #15
  APPROVAL_REQUIRED: enforce-simulation denial, then force-submitted
  failed tx
  `4de32e05451adf4fbaddcabe39173676b50654a90376ddbb8718fb8354b7e41a`
  (ledger 6307296). Native x402 is the automatic tier only, live.
- Stranger payee 0.1 XLM denied #6 MERCHANT_NOT_ALLOWED in
  enforce-mode simulation (default-deny allowlist, no tx needed).
- Accounting after all of the above: window spent exactly 1.5 XLM /
  tx_count 3 (direct settle + two facilitator settles), vault
  balance 8.5 XLM — the denials recorded nothing.
- **Fleet vault native payment (2026-12-18):** research-agent fleet
  vault `CBTTPAA2YTTNAULWWTENO6PYN32SWSPZNIYSX7VNL5CXWXVXJLZKHOPG`
  (per-tx cap 2 XLM, no approval threshold, window 5 XLM with 1.5 XLM
  already spent, balance 18.5 XLM, merchant
  `GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B`
  allowlisted) settled 0.5 XLM as payer through the Coinbase
  facilitator's real `/verify` (`{"isValid":true}`) + `/settle`
  (success), tx
  `1421399fb18f4b84390e35d64f89aa78e0676eae174a09766212529c189318dd`
  (ledger 6308537). Before paying, an over-cap 3 XLM payment was
  denied #5 PER_TX_CAP_EXCEEDED and a stranger payee 0.1 XLM denied
  #6 MERCHANT_NOT_ALLOWED, both in enforce-mode simulation against
  the fleet vault's `__check_auth`. Afterwards window spent was
  exactly 2 XLM / tx_count 2 and balance 18 XLM. Reproduce with
  `demo/fleet-native-demo.js`; raw evidence in
  `demo/fleet-native-evidence.json`, re-checked keylessly by
  `npm run verify-live` (Horizon SUCCESS + payer still in the fleet
  registry).
- `npm run verify-live` re-checks this keylessly: evidence txs on
  Horizon (SUCCESS/FAILED), denial codes re-decoded from RPC
  diagnostics while retention lasts, and a bogus-signer auth entry
  in enforce-mode simulation must be rejected inside the deployed
  vault's `__check_auth` (ED25519 verification failure) — a
  pre-`__check_auth` wasm reports a non-existent function instead.

## Evidence (local, reproducible)

- `cargo test` in `contracts/policy-vault`: 67 tests, including 12
  new ones — direct `__check_auth` invocation (valid recording,
  typed policy denials, every non-exact context shape, bad signature,
  cumulative window budget across auth-only payments, approval
  threshold, paused/revoked, contract-account agent #20) and
  end-to-end through the host with real signed authorization entries
  (legacy + V2 credentials settle and record exactly once; over-cap
  transfer denied by host auth; `spend`/`withdraw` do not
  double-count).
- `npm test`: 791 JS tests, including 6 for facilitator-entry opts trust (unknown/typo/identity keys incl. api_key/chek, seed-shaped apiKey/resource/URL, junk timeout/fetch/payload refuse named before signing, policy check or network; payment snapshot binds check to the signed amount) and 6 for deploy-entry opts trust (unknown/typo/identity keys incl. policy allowList, seed-shaped network/wasm, junk plan/runner refuse named before any command runs) and 7 for invokeContract/submitAndConfirmTx opts trust (unknown/typo keys, junk signer/method/args, zero/NaN poll budget, non-function sleepImpl and seed-string tx hash refuse named before any RPC/signing), 7 for VaultClient/OwnerClient constructor argument trust (unknown/typo/identity keys, extra arguments, seed/G contractId, junk keypair/invokeImpl refuse named at construction), 6 for Horizon pagination trust (next-link href never fetched verbatim — validated decimal cursor rebuilt on the operator's own base, strictly decreasing; malformed page/record/response shapes named incomplete with honest records salvaged, ANSI/status/fetch-error never echoed raw), 6 for indexer cursor/ledger shape trust (strict latest.sequence, getEvents events/cursor and envelope+decoded ledger shapes in fetchVaultEvents — junk sequence/cursor/ledger refuse named into salvaged-partial incomplete coverage, never a silent empty scan, verbatim junk cursor re-sent, 500 duplicate pages, scientific-notation truncation, or a u32max data ledger poisoning the notify cursor; honest pagination byte-identical), notify direct-feed vault shape trust (buildNotification/planNotifications/hand-built notification/webhook routing/state keys require checksum C… contract StrKeys, value never echoed; a hand-fed secret seed never rides message/hints/webhook body/Idempotency-Key) and 6 for vault id shape trust (--vault/TOLLGATE_VAULT require checksum C… contract StrKeys in notify + ttl-keeper; a pasted secret seed/typo/account id refuses named, never echoed or persisted) and 6 for cli argv echo trust (unknown arguments/illegal flag+env values at every CLI entry echo termSafe-escaped and length-capped, never raw ANSI/CR/newline/bidi), 5 for report structured-field trust (hand-built/foreign fleet records strict at buildAuditReport: 64-hex txHash, RFC3339 at, checksum StrKey slots, malformed refuse named), 5 for indexer structured-field trust (strict txHash/at/contractId/address-slot shapes at decode, malformed envelope fields refuse named/incomplete coverage), 6 for audit-export injection trust (CSV/detail/refusal termSafe escaping, formula-leader neutralization, impossible-numeric refusal), 2 for terminal-injection trust (policy-derived names — unknown field names, merchantCaps keys — render termSafe-escaped in lint findings, diff changes/errors and verdict summary, so a crafted proposed policy cannot forge verdict/SAFE lines or ANSI/CR-overwrite the real weakening line in the owner's terminal; foreign negative ceiling ratios never render as fact, honest 0/positive ratios exact), 1 for diff unknown-field trust (strict deep-compare + key-presence for unknown policy fields: JSON-invisible changes — added Symbol/function/undefined field, NaN/Infinity->null, -0->0, {a:undefined}->{}, Date->ISO string — diff neutral needsReview, never unchanged safeWithoutReview; identical nested JSON and same symbol/function reference stay exact), 4 for ttl entry trust (strict u32 liveUntilLedgerSeq/latestLedger + known kind/status; malformed/duplicate ledger entries name entryProblems and assess malformed, never NaN-remaining ok-healthy or due overwritten by a duplicate; duplicate Allowlist/Policy storage items keep the first, non-vec[symbol] DataKey shapes and scvString allowlist elements named discoveryProblems, discovered allowlist capped at contract MAX_MERCHANTS 64; honest 0/u32-max/64-merchant edges exact), 3 for dashboard fmtStroops trust (fmtStroops strict stroops shape via amount.js fromStroops + dashboard state amounts strict: hex-string/bool/vec/empty/valueOf per_tx_cap/window_limit/balance/merchant-cap/effective_spent/budget-remaining/pending amounts are state-malformed with lint unavailable, never BigInt()-reinterpreted into a lint-clean ACTIVE vault or fake window percent; giant digit strings refuse named out-of-range before allocation/render; honest 0, negative clamp render, giant-bigint spent percent cap and i128 edges exact), 3 for request-id trust (requestSpend strict u64 shape for the confirmed request_spend return value: type-confused RPC XDR — hex/digit-string, bool, vec, u32, symbol, void, u64 0, negative or past-safe-integer id — refuses named malformed return value with the confirmed hash, never Number()-reinterpreted into another request's id; honest id 1 and safe-integer edge exact), 3 for sim-struct trust (fetchVaultState/verify-live/native+fleet demos strict policy/window/merchant-window/allowlist struct shapes — type-confused field XDR refuses named malformed simulation, legacy optional-field defaults exact), 3 for sim-amount trust (getMerchantCap/fetchVaultState/verify-live/native+fleet demos strict i128 shape for get_merchant_cap/vault_balance simulation answers: type-confused RPC XDR — hex/digit-string, bool, vec, symbol, u32, negative or past-i128 cap/balance — refuses named malformed simulation (merchantCapsError partial coverage on the indexer cap path), never BigInt()-reinterpreted into a real cap/balance or into 0 = no sub-budget with coverage complete; honest cap 0, balance 0 and i128-max exact), 3 for denial-envelope shape trust (decodeFailedSpend strict envelope shapes: type-confused Horizon XDR — hex-string/bool/vec/symbol/u32 amount, hex/bool/rounded request id, bool/symbol payee/merchant/new-agent, non-vec allowlist, bool/hex/vec limits, negative/past-i128 amount — refuses named malformed denial and fetchDenials marks coverage incomplete, never BigInt()/Number()-reinterpreted into a denial record or silently dropped with coverage complete; honest amount 0/i128-max, u32-max limits, safe-integer id exact, foreign/non-denial txs still null), 3 for pending-shape trust (getPending/fetchVaultState strict pending shape: type-confused RPC XDR — hex-string/bool/vec/u32 amount, hex/bool/rounded id, bool/hex/vec expires, negative requested, bool/symbol payee, negative/past-i128 amount — refuses named malformed pending (pendingError partial coverage on the indexer path), never Number()/BigInt()-reinterpreted into notify/report/dashboard; honest amount 0/i128-max, u32-max ledgers, safe-integer id exact), 6 for amount magnitude trust (128 significant/result-digit bound before BigInt allocation in both directions — parseStroops giant digit strings/exponent-cancelling fractions and fromStroops giant stroops strings/BigInts fail named out-of-range, zero padding stays exact, i128 edges exact, errors never echo the whole input; report stroops() + notify buildNotification bound-check before BigInt too), 2 for indexer decode-event trust (decodeEvent strict i128/u32/u64 shapes: type-confused RPC XDR — string/bool/vec/symbol amount, hex/bool ledger, bool maxTxs/expires, rounded approval id, negative/past-i128 amount — refuses named into partial/incomplete coverage, never BigInt()/Number()-reinterpreted into the audit trail; honest i128/u32 edges exact), 2 for dashboard policy u32 trust (policyFromState strict u32: hex/scientific/array/bool/object window/maxTxs/expires shape is state-unavailable, never Number()-reinterpreted into a lint-clean guard or unchanged/safe preview; honest u32 edges exact), 2 for diff ceiling-ratio trust (zero old ceiling yields null/unbounded, both-zero 1, never Infinity/NaN/nullx in CLI/preview/JSON; preview renders only finite ratios), 2 for buyer-quickstart merchant response/method trust (same headers, GET-only 405 before proof burn) and 3 for x402-merchant response/method trust (nosniff/CSP/no-store/no-referrer + charset on every merchant answer, reflected proof hash never sniffed as HTML; GET-only quote/redeem, other methods 405 Allow: GET before mutation; loopback bind), 3 for dashboard numeric trust (counts/totals/coverage/tx_count render only as non-negative safe integers — string/object/NaN/negative/fractional/beyond-u32 label ⚠️/STATE MALFORMED, never raw markup or a fake count; BigInt window percentage, never Infinity%; malformed ledger sort cannot throw; honest numbers stay), 3 for dashboard response trust (nosniff/CSP/no-store/no-referrer + charset on every route incl. reflected-id 404 and reflected-parameter 400; fleet page escapes registry asset + indexer tx-hash/count instead of raw script/href breakout; honest rendering stays), 3 for verify-live latest-deployment/fleet-coverage trust (only an absent vault-deployment.json SKIPs; a record naming a fleet member binds asset/agent/merchant — non-XLM or drift FAILs named; non-XLM entries SKIP by name, zero XLM vaults FAIL named instead of all-PASS with nothing verified), 3 for dashboard numeric-parameter trust (u32 preview fields parse strict-decimal — 0x14/0b10100/2e1/20.0 no longer reinterpret to the current value and preview unchanged/safe, they fail closed invalid; honest decimal/guard-clearing/u32 bound stay), 3 for dashboard route-parameter trust (unknown/typo'd or duplicate /preview + /api/preview query parameters refuse 400 named instead of a false unchanged/safe verdict), 3 for verify-live native steps trust (present native evidence with no bound successful compliant settle FAILs named, step selection binds label/hash/status/errorCode, junk/null steps unbound named instead of silent skip or unnamed crash), 3 for verify-live facilitator-evidence settle trust (only an absent evidence file SKIPs; present-but-no-bound-settle FAILs named, selection binds payer/success/hash/body payer/status), 4 for audit-report input trust (malformed indexer records refuse named instead of exporting false totals — unknown kinds, negative/junk amounts, string containers, __proto__ merchant), 4 for dashboard history-amount trust (malformed/negative event/denial amounts + non-array history labelled, never a fleet-page 500 or -5 XLM spend), 4 for verify-live fleet-native settle trust (only an absent evidence file SKIPs; present-but-incomplete FAILs named, selection binds step kind/hash/payer), 4 for dashboard malformed-state trust (present-but-malformed vault state labelled state-malformed, lint unavailable in card + totals, never a fleet-page 500 or lint-clean 0/0, junk kill-switch never truthy-coerced), 8 for TTL discovery trust (present-but-incomplete instance discovery — missing/malformed Allowlist/Policy/executable/storage — names discoveryProblems and breaks keeper healthy instead of silently untracking merchant/token/code entries; explicit merchants/token compensate), 3 for verify-live native getTransaction trust (re-decode SKIPs only on NOT_FOUND retention; RPC fault/malformed/unknown status FAIL named), 3 for verify-live fleet SKIP trust (predates SKIP only on non-existent contract function; RPC 500/malformed retval FAIL named, checkSpend crash named FAIL with later sections still running), 3 for indexer optional-read trust (approval-queue/merchant-cap read failures other than a legacy vault's missing method are named pendingError/merchantCapsError, break fleet coverage, and show as dashboard partial-index gaps; a failed merchant-window read keeps the cap), 3 for verify-live Horizon evidence trust (200-but-bad Horizon body FAILs named at all three tx checks instead of SKIPping as unreachable; record bound to the evidence hash; bogus-signer probe failure named FAIL, fleet section still runs), 2 for live x402-merchant post-payment trust (rejected proof / merchant 510 / non-JSON / dropped connection after the spend named PAID_UNDELIVERED with hash, nonzero exit; merchant handler structured 510 instead of process crash), 3 for buyer-quickstart journal trust (validated-fields-only journal/pending entries, merchant quote extras cannot spoof the record; post-payment delivery failure journals paid-undelivered and spent counts it), 4 for deploy-script denial trust (deploy-testnet.sh denial steps assert the expected contract error code instead of `|| echo denied` — succeeded spends and RPC failures no longer write deployment evidence; wasm always rebuilt, TOLLGATE_KEEP_LIVE junk and friendbot query/fragment refuse named), 5 for operate-tool file trust (report/ttl-keeper/notify/dashboard registry/state/deployment validation), 4 for scenarios/quickstart amount trust (exact-stroop attempted/spent summaries; #4-denied attempts add nothing, no float conversion in examples/), 4 for approval/force-denials/fleet-native registry+env trust (registry kinds/names validated before secret/RPC/spend; force-denials empty plan refuses instead of exiting green having submitted nothing; approval env address kinds + distinct owner/agent keys checked up front, registry no longer first read after the spends), 5 for the remaining demos' deployment/evidence file trust (vault-demo/x402-merchant validate vault-deployment.json kinds+network before secret/RPC/spend — shipped file's missing stranger no longer crashes step 2; verify-live FAILs named on present-but-broken deployment/evidence files instead of silently skipping them, only absent files SKIP), 4 for facilitator deployment/evidence file trust (StrKey kinds + testnet label + evidence vault match validated before secret/network/spend; a contract-id merchant or another vault's evidence file refuses named), 11 for demo submission trust (native/approval/force-denials/fleet-native all confirm only SUCCESS/FAILED for the locally computed envelope hash via shared submitAndConfirmTx; an RPC-returned foreign/junk hash never mints evidence; fleet facilitator verdicts shared, unknown settle blocks fallback), 5 for the entry builder, 6 for the
  `payViaFacilitator` buyer path (incl. facilitator-endpoint transport safety: https-only off loopback, no userinfo/query/fragment, so the apiKey and signed payload never travel in cleartext or misroute) and 13 adversarial tests against it
  (malformed inputs, hostile facilitator bodies, seeded fuzz; gap 4)
  (exact-transfer shape, vault-as-payer credentials, signature
  verifies against an independently recomputed payload hash for both
  credential versions, payee/amount tampering invalidates it).

## Not yet proven / remaining work

1. **Facilitator acceptance — proven on testnet, mainnet open.**
   Coinbase and OpenZeppelin hosted testnet facilitators both
   verified and settled the vault-payer payment (Evidence above),
   with a hand-built payload and no `@x402/*` packages. What
   remains unproven is mainnet facilitator behavior and the stock
   `@x402/stellar` client signer (gap 3).
2. **Fleet on the current wasm — done, native fleet payment
   exercised.** The 5 testnet fleet vaults were redeployed onto the
   current wasm 2026-12-18 (registry `demo/vaults.json`), so every
   fleet vault now has `__check_auth`, and research-agent has
   settled a 0.5 XLM native x402 payment through the Coinbase
   facilitator (Evidence above). The other four fleet vaults have
   not individually settled a native payment; they run the identical
   wasm and are covered by `verify-live`'s per-vault `check_spend`
   dry-runs.
3. **Stock client signer compatibility.** Whether
   `@x402/stellar`'s signer interface can produce a custom-account
   signature (vs. assuming a G payer) is unverified; today the agent
   builds the entry with `src/x402-auth.js` and hands it to the
   merchant/facilitator.
4. **Verify/settle race — mitigated, not eliminated.**
   Between facilitator `/verify` simulation and settlement, policy
   or budget can change. `payViaFacilitator` (`src/facilitator.js`)
   is the one-call buyer path that checks policy before signing and
   re-checks it immediately before `/settle`, so a change caught in
   that window returns the same typed `{code,message,fix}` denial as
   `spend` instead of a failed on-chain transaction or an opaque
   facilitator error (asserted offline in
   `test/facilitator-pay.test.js`: preflight denial contacts the
   facilitator zero times, a policy change between verify and settle
   sends no `/settle`). A settle whose outcome cannot be known
   (transport error, non-JSON, success without a tx hash) returns
   `outcomeUnknown:true` rather than throwing or reading as a clean
   failure, because each call signs a fresh auth nonce and a blind
   retry can double-pay (`test/facilitator-pay-adversarial.test.js`). A change landing during `/settle` itself
   still fails cleanly on-chain — inherent to authorization-entry
   payments, and never an over-limit payment.
5. **Master-key assumption.** If the agent account's master key is
   ever rotated away from being its signer (multisig reconfiguration),
   native payments deny at signature verification while `spend()`
   keeps working; rotate the vault's agent to a plain G account to
   restore the native path.
