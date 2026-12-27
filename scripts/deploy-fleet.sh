#!/usr/bin/env bash
# Deploy the 5-agent Tollgate fleet to testnet, all on the current
# contract code, so the dashboard/indexer/verify-live run on real
# multi-agent data:
#   research-agent  XLM, cap 2, window 5
#   shopping-agent  XLM, cap 0.5, window 1, max 3 txs (tight)
#   api-agent       USDC via SEP-41 SAC, cap 5, window 12
#   capped-agent    XLM, cap 2, window 5, merchant sub-budget 1.5 (#14;
#                   cap < per-tx cap so verify-live can isolate #14 any time)
#   approval-agent  XLM, threshold 1, cap 2.5, window 5 (#15 queue)
# Every vault lands compliant spends and at least one denial that is
# force-submitted on-chain as a failed tx (demo/force-denials.js;
# approval-agent's #15 denial is forced by demo/approval-demo.js).
# Writes demo/vaults.json (5-entry registry, merchant on every entry),
# demo/usdc-demo.json and demo/approval-deployment.json (evidence).
# Re-runnable: existing keys are kept, friendbot failures tolerated.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
source scripts/lib-endpoints.sh
NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
# Always rebuild: deploying a stale wasm after a contract change would
# silently put old policy code on-chain (same rule as deploy-approval.sh).
(cd contracts/policy-vault && stellar contract build >/dev/null)

for name in tollgate-owner tollgate-merchant tollgate-stranger \
            tollgate-agent-research tollgate-agent-shopping tollgate-agent-api \
            tollgate-agent-approval tollgate-agent-capped \
            tollgate-usdc-issuer; do
  stellar keys generate "$name" --network $NET >/dev/null 2>&1 || true
  curl -sg "$TOLLGATE_FRIENDBOT?addr=$(stellar keys address "$name")" >/dev/null || true
done
OWNER=$(stellar keys address tollgate-owner)
MERCHANT=$(stellar keys address tollgate-merchant)
XLM=$(stellar contract id asset --asset native --network $NET)
_tollgate_assert_id "owner address" "$OWNER" G
_tollgate_assert_id "merchant address" "$MERCHANT" G
_tollgate_assert_id "token contract id" "$XLM" C

deploy_vault() { # agent_key token cap window maxtxs approval_threshold
  stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} -- \
    --owner "$OWNER" --agent "$(stellar keys address "$1")" --token "$2" \
    --per_tx_cap "$3" --window_limit "$4" --window_ledgers 17280 \
    --max_txs_per_window "$5" --expires_ledger 0 --approval_threshold "$6"
}
# Testnet RPC preflight queue fills under load ("preflight queue full;
# retry later"): retry invokes with backoff instead of aborting the
# whole fleet deploy half-way. ONLY the provably pre-submission
# preflight queue retries (_tollgate_invoke_retryable in
# lib-endpoints.sh): 429 / rate limit / connection refused also fire
# while submitting or polling a tx that already landed, so retrying
# them re-executed spends (double-pay); they fail fast, error surfaced.
invoke() {
  local attempt out err
  err=$(mktemp) || return 1
  for attempt in 1 2 3 4 5 6; do
    if out=$(stellar contract invoke --id "$1" --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} "${@:2}" 2>"$err"); then
      [ -n "$out" ] && printf '%s\n' "$out"
      cat "$err" >&2; rm -f "$err"; return 0
    fi
    if [ "$attempt" = 6 ] || ! _tollgate_invoke_retryable "$err"; then
      [ -n "$out" ] && printf '%s\n' "$out"
      cat "$err" >&2; rm -f "$err"; return 1
    fi
    echo "  invoke retry $attempt (RPC busy?)" >&2
    sleep $((attempt * 8))
  done
}

echo "== research-agent: cap 2 XLM, window 5 XLM"
VA=$(deploy_vault tollgate-agent-research "$XLM" 20000000 50000000 10 0)
_tollgate_assert_id "vault contract id" "$VA" C
invoke "$VA" --source tollgate-owner -- deposit --amount 200000000 >/dev/null
invoke "$VA" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VA" --source tollgate-agent-research -- spend --to "$MERCHANT" --amount 15000000 >/dev/null
echo "  spend 1.5 ok (over-cap + stranger denials forced on-chain below)"

echo "== shopping-agent: cap 0.5 XLM, window 1 XLM, max 3 txs"
VB=$(deploy_vault tollgate-agent-shopping "$XLM" 5000000 10000000 3 0)
_tollgate_assert_id "vault contract id" "$VB" C
invoke "$VB" --source tollgate-owner -- deposit --amount 50000000 >/dev/null
invoke "$VB" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VB" --source tollgate-agent-shopping -- spend --to "$MERCHANT" --amount 4000000 >/dev/null
echo "  spend 0.4 ok"
invoke "$VB" --source tollgate-agent-shopping -- spend --to "$MERCHANT" --amount 4000000 >/dev/null
echo "  spend 0.4 ok (window denial 0.8+0.4>1 forced below)"

echo "== api-agent: USDC (SEP-41 SAC), cap 5, window 12"
ISSUER=$(stellar keys address tollgate-usdc-issuer)
TOLLGATE_USDC_ISSUER_SECRET="$(stellar keys secret tollgate-usdc-issuer)" \
TOLLGATE_OWNER_SECRET="$(stellar keys secret tollgate-owner)" \
TOLLGATE_MERCHANT_SECRET="$(stellar keys secret tollgate-merchant)" \
TOLLGATE_MERCHANT="$MERCHANT" node demo/usdc-setup.js
_tollgate_assert_id "usdc issuer address" "$ISSUER" G
USDC=$(stellar contract id asset --asset "USDC:$ISSUER" --network $NET)
_tollgate_assert_id "usdc contract id" "$USDC" C
stellar contract asset deploy --asset "USDC:$ISSUER" --source-account tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} >/dev/null 2>&1 || true
echo "  USDC SAC $USDC (issuer $ISSUER)"
VC=$(deploy_vault tollgate-agent-api "$USDC" 50000000 120000000 10 0)
_tollgate_assert_id "vault contract id" "$VC" C
invoke "$VC" --source tollgate-owner -- deposit --amount 500000000 >/dev/null
invoke "$VC" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 40000000 >/dev/null
echo "  spend 4 USDC ok"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 40000000 >/dev/null
echo "  spend 4 USDC ok"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 20000000 >/dev/null
echo "  spend 2 USDC ok (10/12; over-cap + window denials forced below)"

echo "== capped-agent: cap 2 XLM, window 5 XLM, merchant sub-budget 1.5 XLM"
VD=$(deploy_vault tollgate-agent-capped "$XLM" 20000000 50000000 10 0)
_tollgate_assert_id "vault contract id" "$VD" C
invoke "$VD" --source tollgate-owner -- deposit --amount 100000000 >/dev/null
invoke "$VD" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VD" --source tollgate-owner -- set_merchant_cap --merchant "$MERCHANT" --cap 15000000 >/dev/null
echo "  merchant sub-budget set to 1.5 XLM"
invoke "$VD" --source tollgate-agent-capped -- spend --to "$MERCHANT" --amount 10000000 >/dev/null
echo "  spend 1.0 ok (next 1 XLM breaks only the sub-budget: #14 forced below, global window has room)"

echo "== approval-agent: threshold 1 XLM, cap 2.5 XLM, window 5 XLM"
VE=$(deploy_vault tollgate-agent-approval "$XLM" 25000000 50000000 10 10000000)
_tollgate_assert_id "vault contract id" "$VE" C
invoke "$VE" --source tollgate-owner -- deposit --amount 100000000 >/dev/null
invoke "$VE" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
# approval-demo.js runs the full queue flow (0.5 auto, 2 XLM direct
# denied #15 on-chain, request -> owner approve, request -> reject)
# and writes demo/approval-deployment.json + demo/vault-deployment.json.
# It also appends itself to demo/vaults.json; the registry write below
# overwrites that with the complete 5-agent fleet either way.
TOLLGATE_CONTRACT="$VE" TOLLGATE_MERCHANT="$MERCHANT" TOLLGATE_TOKEN="$XLM" \
TOLLGATE_OWNER_SECRET="$(stellar keys secret tollgate-owner)" \
TOLLGATE_AGENT_SECRET="$(stellar keys secret tollgate-agent-approval)" \
  node demo/approval-demo.js

# Registry: the complete fleet, merchant on every entry (verify-live
# and force-denials read it from here, never from a hardcoded guess).
RA=$(stellar keys address tollgate-agent-research)
SA=$(stellar keys address tollgate-agent-shopping)
AA=$(stellar keys address tollgate-agent-api)
CA=$(stellar keys address tollgate-agent-capped)
PA=$(stellar keys address tollgate-agent-approval)
for _addr in "$RA" "$SA" "$AA" "$CA" "$PA"; do
  _tollgate_assert_id "agent address" "$_addr" G
done
unset _addr
node - "$VA" "$RA" "$VB" "$SA" "$VC" "$AA" "$VD" "$CA" "$VE" "$PA" \
       "$MERCHANT" "$USDC" "$ISSUER" <<'NODEEOF'
import { writeFileNoFollow } from "./src/safe-write.js";
// Registry write must not follow a planted symlink (hostile
// checkout pointing demo/vaults.json — or demo/ itself — at an
// operator file; the file-only lstat this replaced let a symlinked
// demo/ write the registry outside the repo, and neither check was
// atomic against a concurrent parent swap). Anchored no-follow
// write, same as the demo evidence paths.
const [va, ra, vb, sa, vc, aa, vd, ca, ve, pa, merchant, usdc, issuer] =
  process.argv.slice(2);
const registry = [
  { name: "research-agent", contractId: va, agent: ra, asset: "XLM", merchant },
  { name: "shopping-agent", contractId: vb, agent: sa, asset: "XLM", merchant },
  { name: "api-agent", contractId: vc, agent: aa, asset: "USDC", merchant },
  { name: "capped-agent", contractId: vd, agent: ca, asset: "XLM", merchant },
  { name: "approval-agent", contractId: ve, agent: pa, asset: "XLM", merchant },
];
writeFileNoFollow("demo/vaults.json", JSON.stringify(registry, null, 2) + "\n",
  "demo/vaults.json", { parentMustNotBeSymlink: true });
writeFileNoFollow("demo/usdc-demo.json", JSON.stringify({
  asset: "USDC", issuer, sac: usdc, vault: vc,
  note: "Test-issuer USDC wrapped in the SEP-41 Stellar Asset Contract; the vault sees a standard SEP-41 token, so Circle USDC on mainnet is a config change.",
  policy: { perTxCap: "5 USDC", windowLimit: "12 USDC", deposited: "50 USDC" },
  explorer: "https://stellar.expert/explorer/testnet/contract/" + vc,
  deployedAt: new Date().toISOString(),
}, null, 2) + "\n", "demo/usdc-demo.json", { parentMustNotBeSymlink: true });
console.log("wrote demo/vaults.json (5 agents) + demo/usdc-demo.json");
NODEEOF

# Denials on-chain: normal clients simulate and never submit a denial,
# so force-submit them — Horizon keeps the failed txs as audit evidence
# the indexer/dashboard count. approval-agent's #15 already landed via
# approval-demo.js above.
echo "== forcing denials on-chain (failed txs as evidence)"
TOLLGATE_SECRET_RESEARCH_AGENT="$(stellar keys secret tollgate-agent-research)" \
TOLLGATE_SECRET_SHOPPING_AGENT="$(stellar keys secret tollgate-agent-shopping)" \
TOLLGATE_SECRET_API_AGENT="$(stellar keys secret tollgate-agent-api)" \
TOLLGATE_SECRET_CAPPED_AGENT="$(stellar keys secret tollgate-agent-capped)" \
  node demo/force-denials.js

echo "fleet deployed: research=$VA shopping=$VB api=$VC capped=$VD approval=$VE"
