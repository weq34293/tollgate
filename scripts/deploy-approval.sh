#!/usr/bin/env bash
# Deploy the human-in-the-loop approval vault to Stellar testnet and run
# the approval demo: threshold 1 XLM, per-tx cap 2.5 XLM, window 5 XLM.
# 0.5 XLM auto-spends; 2 XLM direct spend denies #15 on-chain (failed tx
# kept as evidence); request_spend queues it, owner approve_spend moves
# the money; a second request is rejected. Evidence (ids + tx hashes,
# no secrets) in demo/approval-deployment.json.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
source scripts/lib-endpoints.sh

NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
# Always rebuild: the approval methods must be in the deployed wasm.
(cd contracts/policy-vault && stellar contract build >/dev/null)

for name in tollgate-owner tollgate-agent tollgate-merchant; do
  stellar keys generate "$name" --network $NET >/dev/null 2>&1 || true
  curl -sg "$TOLLGATE_FRIENDBOT?addr=$(stellar keys address "$name")" >/dev/null || true
done
OWNER=$(stellar keys address tollgate-owner)
AGENT=$(stellar keys address tollgate-agent)
MERCHANT=$(stellar keys address tollgate-merchant)
TOKEN=$(stellar contract id asset --asset native --network $NET)
_tollgate_assert_id "owner address" "$OWNER" G
_tollgate_assert_id "agent address" "$AGENT" G
_tollgate_assert_id "merchant address" "$MERCHANT" G
_tollgate_assert_id "token contract id" "$TOKEN" C
echo "owner=$OWNER agent=$AGENT merchant=$MERCHANT"

VAULT=$(stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} -- \
  --owner "$OWNER" --agent "$AGENT" --token "$TOKEN" \
  --per_tx_cap 25000000 --window_limit 50000000 --window_ledgers 17280 \
  --max_txs_per_window 10 --expires_ledger 0 --approval_threshold 10000000)
_tollgate_assert_id "vault contract id" "$VAULT" C
echo "approval vault=$VAULT"

invoke() { stellar contract invoke --id "$VAULT" --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} "$@"; }
invoke --source tollgate-owner -- deposit --amount 100000000 >/dev/null
invoke --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
echo "funded 10 XLM, merchant allowlisted, threshold 1 XLM"

TOLLGATE_CONTRACT="$VAULT" TOLLGATE_MERCHANT="$MERCHANT" TOLLGATE_TOKEN="$TOKEN" \
TOLLGATE_OWNER_SECRET="$(stellar keys secret tollgate-owner)" \
TOLLGATE_AGENT_SECRET="$(stellar keys secret tollgate-agent)" \
  node demo/approval-demo.js
