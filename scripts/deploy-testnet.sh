#!/usr/bin/env bash
# Deploy policy-vault to Stellar testnet and run the enforcement demo:
# compliant spend lands on-chain; over-cap, stranger, self-dealing,
# merchant-sub-budget, over-window and post-revoke spends are denied
# by the contract itself.
# Writes demo/vault-deployment.json (ids + tx hashes, no secrets).
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
source scripts/lib-endpoints.sh

NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
[ -f "$WASM" ] || (cd contracts/policy-vault && stellar contract build)

for name in tollgate-owner tollgate-agent tollgate-merchant tollgate-stranger; do
  stellar keys generate "$name" --network $NET >/dev/null 2>&1 || true
  curl -s "$TOLLGATE_FRIENDBOT?addr=$(stellar keys address "$name")" >/dev/null || true
done
OWNER=$(stellar keys address tollgate-owner)
AGENT=$(stellar keys address tollgate-agent)
MERCHANT=$(stellar keys address tollgate-merchant)
STRANGER=$(stellar keys address tollgate-stranger)
TOKEN=$(stellar contract id asset --asset native --network $NET)
echo "owner=$OWNER agent=$AGENT merchant=$MERCHANT token=$TOKEN"

# Policy: per-tx cap 2 XLM, window 5 XLM / 17280 ledgers (~1 day), max 10 txs.
VAULT=$(stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} -- \
  --owner "$OWNER" --agent "$AGENT" --token "$TOKEN" \
  --per_tx_cap 20000000 --window_limit 50000000 --window_ledgers 17280 \
  --max_txs_per_window 10 --expires_ledger 0 --approval_threshold 0)
echo "vault=$VAULT"

invoke() { stellar contract invoke --id "$VAULT" --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} "$@"; }

invoke --source tollgate-owner -- deposit --amount 200000000 >/dev/null
invoke --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
echo "funded 20 XLM, merchant allowlisted"

echo "1) agent spends 1.5 XLM to merchant (within policy)"
invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 15000000

echo "2) agent tries 3 XLM (over per-tx cap) — contract must deny"
invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 30000000 || echo "   denied as expected"

echo "3) agent tries paying a stranger — contract must deny"
invoke --source tollgate-agent -- spend --to "$STRANGER" --amount 5000000 || echo "   denied as expected"

echo "3b) agent tries paying ITSELF (self-dealing cash-out) — contract must deny #13"
invoke --source tollgate-agent -- spend --to "$AGENT" --amount 1000000 || echo "   denied as expected (self-dealing)"

echo "3c) owner tries allowlisting the agent — contract must deny #13, list unchanged"
invoke --source tollgate-owner -- set_allowlist --merchants "[\"$MERCHANT\",\"$AGENT\"]" || echo "   denied as expected (self-dealing)"

echo "3d) owner sets merchant sub-budget 2 XLM (1.5 already spent counts against it)"
invoke --source tollgate-owner -- set_merchant_cap --merchant "$MERCHANT" --cap 20000000 >/dev/null
echo "3e) agent tries 1 XLM more to that merchant — global window has room"
echo "    (1.5 + 1 = 2.5 of 5), merchant cap must deny #14"
if invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 10000000; then
  echo "ERROR: merchant-cap spend was not denied"; exit 1
else
  echo "   denied as expected (merchant cap #14)"
fi

if [ "${TOLLGATE_KEEP_LIVE:-0}" = "1" ]; then
  echo "4) skipped window-fill (vault left with budget for JS demo)"
else
  echo "4) owner clears the merchant cap, agent spends 2 + 1.5 XLM"
  echo "   (window total exactly 5), next stroop denied"
  invoke --source tollgate-owner -- set_merchant_cap --merchant "$MERCHANT" --cap 0 >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 20000000 >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 15000000 >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 1 || echo "   denied as expected (window)"
fi

if [ "${TOLLGATE_KEEP_LIVE:-0}" = "1" ]; then
  echo "5) skipped revoke (TOLLGATE_KEEP_LIVE=1, vault left live for JS demo)"
else
  echo "5) owner revokes; agent spend must deny even within limits"
  invoke --source tollgate-owner -- revoke >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 1000000 || echo "   denied as expected (revoked)"
fi

echo "merchant cap (stroops):"; invoke --source tollgate-owner -- get_merchant_cap --merchant "$MERCHANT"
echo "merchant window state:"; invoke --source tollgate-owner -- merchant_window_state --merchant "$MERCHANT"
echo "window state:"; invoke --source tollgate-owner -- window_state
echo "vault balance (stroops):"; invoke --source tollgate-owner -- vault_balance

MERCHANT_CAP=0
[ "${TOLLGATE_KEEP_LIVE:-0}" = "1" ] && MERCHANT_CAP=20000000
mkdir -p demo
cat > demo/vault-deployment.json <<EOF
{
  "network": "testnet",
  "contractId": "$VAULT",
  "token": "$TOKEN",
  "owner": "$OWNER",
  "agent": "$AGENT",
  "merchant": "$MERCHANT",
  "stranger": "$STRANGER",
  "policy": { "perTxCapStroops": 20000000, "windowLimitStroops": 50000000, "windowLedgers": 17280, "maxTxsPerWindow": 10, "merchantCapStroops": $MERCHANT_CAP },
  "explorer": "https://stellar.expert/explorer/testnet/contract/$VAULT",
  "deployedAt": "$(date -u +%FT%TZ)"
}
EOF
echo "wrote demo/vault-deployment.json"
