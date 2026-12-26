#!/usr/bin/env bash
# Deploy a fresh policy vault on the CURRENT wasm (with __check_auth)
# to Stellar testnet and run the native x402 evidence demo
# (demo/native-x402-demo.js): a compliant x402 exact payment settles
# through the vault's __check_auth, over-cap (#5) and
# over-approval-threshold (#15) payments are denied by the auth layer
# on-chain as failed txs, a stranger is denied in simulation (#6).
# The merchant account plays the facilitator settlement role; no
# third-party facilitator is involved or claimed.
# Writes demo/native-x402-deployment.json (ids + tx hashes, no secrets).
# Does not touch the 5-agent fleet registry (demo/vaults.json).
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
source scripts/lib-endpoints.sh

NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
# Always rebuild: deploying a stale wasm would silently put pre-
# __check_auth code on-chain (same rule as deploy-fleet.sh).
(cd contracts/policy-vault && stellar contract build >/dev/null)
WASM_SHA256=$(sha256sum "$WASM" | cut -d' ' -f1)
echo "wasm sha256 $WASM_SHA256"

for name in tollgate-owner tollgate-agent tollgate-merchant tollgate-stranger; do
  stellar keys generate "$name" --network $NET >/dev/null 2>&1 || true
  curl -sg "$TOLLGATE_FRIENDBOT?addr=$(stellar keys address "$name")" >/dev/null || true
done
OWNER=$(stellar keys address tollgate-owner)
AGENT=$(stellar keys address tollgate-agent)
MERCHANT=$(stellar keys address tollgate-merchant)
STRANGER=$(stellar keys address tollgate-stranger)
TOKEN=$(stellar contract id asset --asset native --network $NET)
_tollgate_assert_id "owner address" "$OWNER" G
_tollgate_assert_id "agent address" "$AGENT" G
_tollgate_assert_id "merchant address" "$MERCHANT" G
_tollgate_assert_id "stranger address" "$STRANGER" G
_tollgate_assert_id "token contract id" "$TOKEN" C
echo "owner=$OWNER agent=$AGENT merchant=$MERCHANT token=$TOKEN"

# Policy: per-tx cap 2 XLM, approval threshold 1 XLM (native x402 is
# the automatic tier: 0.5 settles, 1.5 denies #15, 3 denies #5),
# window 5 XLM / 17280 ledgers (~1 day), max 10 txs.
VAULT=$(stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} -- \
  --owner "$OWNER" --agent "$AGENT" --token "$TOKEN" \
  --per_tx_cap 20000000 --window_limit 50000000 --window_ledgers 17280 \
  --max_txs_per_window 10 --expires_ledger 0 --approval_threshold 10000000)
_tollgate_assert_id "vault contract id" "$VAULT" C
echo "vault=$VAULT"

# Retry ONLY pre-submission rejections (preflight queue / 429 /
# connection refused: the tx provably never landed). Retrying every
# failure re-executed a deposit whose CLI call errored ambiguously
# after landing (double-fund); contract denials fail fast, surfaced.
invoke() {
  local attempt out err
  err=$(mktemp) || return 1
  for attempt in 1 2 3 4 5 6; do
    if out=$(stellar contract invoke --id "$VAULT" --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} "$@" 2>"$err"); then
      [ -n "$out" ] && printf '%s\n' "$out"
      cat "$err" >&2; rm -f "$err"; return 0
    fi
    if [ "$attempt" = 6 ] || ! grep -qiE 'preflight queue|429|too many requests|rate.?limit|connection refused' "$err"; then
      [ -n "$out" ] && printf '%s\n' "$out"
      cat "$err" >&2; rm -f "$err"; return 1
    fi
    echo "  invoke retry $attempt (RPC busy?)" >&2
    sleep $((attempt * 8))
  done
}
invoke --source tollgate-owner -- deposit --amount 100000000 >/dev/null
invoke --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
echo "funded 10 XLM, merchant allowlisted"

TOLLGATE_VAULT="$VAULT" \
TOLLGATE_TOKEN="$TOKEN" \
TOLLGATE_OWNER="$OWNER" \
TOLLGATE_MERCHANT="$MERCHANT" \
TOLLGATE_STRANGER="$STRANGER" \
TOLLGATE_WASM_SHA256="$WASM_SHA256" \
TOLLGATE_AGENT_SECRET="$(stellar keys secret tollgate-agent)" \
TOLLGATE_SETTLER_SECRET="$(stellar keys secret tollgate-merchant)" \
  node demo/native-x402-demo.js
