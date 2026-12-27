#!/usr/bin/env bash
# Deploy policy-vault to Stellar testnet and run the enforcement demo:
# compliant spend lands on-chain; over-cap, stranger, self-dealing,
# merchant-sub-budget, over-window and post-revoke spends are denied
# by the contract itself.
# Writes demo/vault-deployment.json (ids + tx hashes, no secrets).
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
# TOLLGATE_KEEP_LIVE=1 leaves the vault funded/live for the JS demo;
# unset/0 fills the window and revokes. Anything else ("true", "yes")
# refuses named here, before any build/deploy/spend: silently reading
# junk as 0 would revoke the vault the operator meant to keep live.
KEEP_LIVE="${TOLLGATE_KEEP_LIVE:-0}"
case "$KEEP_LIVE" in
  0|1) ;;
  *) echo "TOLLGATE_KEEP_LIVE must be 0 or 1 (unset means 0); refusing to guess" >&2; exit 1 ;;
esac
source scripts/lib-endpoints.sh

NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
# Always rebuild (same rule as the other deploy scripts): deploying a
# stale wasm would silently put old policy code on-chain and the
# denial steps below would "prove" enforcement that is not there.
(cd contracts/policy-vault && stellar contract build >/dev/null)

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

# Policy: per-tx cap 2 XLM, window 5 XLM / 17280 ledgers (~1 day), max 10 txs.
VAULT=$(stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} -- \
  --owner "$OWNER" --agent "$AGENT" --token "$TOKEN" \
  --per_tx_cap 20000000 --window_limit 50000000 --window_ledgers 17280 \
  --max_txs_per_window 10 --expires_ledger 0 --approval_threshold 0)
_tollgate_assert_id "vault contract id" "$VAULT" C
echo "vault=$VAULT"

invoke() { stellar contract invoke --id "$VAULT" --network $NET ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"} "$@"; }

# A denial step only counts when the contract itself denies with the
# expected error code. `invoke ... || echo denied` counted a spend
# that SUCCEEDED on-chain (stale wasm / wrong policy) and an invoke
# that failed for any other reason (RPC down, auth) as "denied",
# then wrote deployment evidence for enforcement never observed.
expect_denied() { # $1=contract error code, $2=label, rest=invoke args
  local code="$1" label="$2"; shift 2
  local out
  if out=$(invoke "$@" 2>&1); then
    echo "ERROR: $label was not denied (invoke succeeded); refusing to write deployment evidence" >&2
    exit 1
  fi
  case "$out" in
    *"Error(Contract, #$code)"*) echo "   denied as expected ($label #$code)" ;;
    *)
      echo "ERROR: $label failed without contract error #$code; not counting it as denied:" >&2
      echo "$out" >&2
      exit 1 ;;
  esac
}

invoke --source tollgate-owner -- deposit --amount 200000000 >/dev/null
invoke --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
echo "funded 20 XLM, merchant allowlisted"

echo "1) agent spends 1.5 XLM to merchant (within policy)"
invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 15000000

echo "2) agent tries 3 XLM (over per-tx cap) — contract must deny"
expect_denied 5 "over-cap spend" --source tollgate-agent -- spend --to "$MERCHANT" --amount 30000000

echo "3) agent tries paying a stranger — contract must deny"
expect_denied 6 "stranger spend" --source tollgate-agent -- spend --to "$STRANGER" --amount 5000000

echo "3b) agent tries paying ITSELF (self-dealing cash-out) — contract must deny #13"
expect_denied 13 "self-dealing spend" --source tollgate-agent -- spend --to "$AGENT" --amount 1000000

echo "3c) owner tries allowlisting the agent — contract must deny #13, list unchanged"
expect_denied 13 "allowlisting the agent" --source tollgate-owner -- set_allowlist --merchants "[\"$MERCHANT\",\"$AGENT\"]"

echo "3d) owner sets merchant sub-budget 2 XLM (1.5 already spent counts against it)"
invoke --source tollgate-owner -- set_merchant_cap --merchant "$MERCHANT" --cap 20000000 >/dev/null
echo "3e) agent tries 1 XLM more to that merchant — global window has room"
echo "    (1.5 + 1 = 2.5 of 5), merchant cap must deny #14"
expect_denied 14 "merchant-cap spend" --source tollgate-agent -- spend --to "$MERCHANT" --amount 10000000

if [ "$KEEP_LIVE" = "1" ]; then
  echo "4) skipped window-fill (vault left with budget for JS demo)"
else
  echo "4) owner clears the merchant cap, agent spends 2 + 1.5 XLM"
  echo "   (window total exactly 5), next stroop denied"
  invoke --source tollgate-owner -- set_merchant_cap --merchant "$MERCHANT" --cap 0 >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 20000000 >/dev/null
  invoke --source tollgate-agent -- spend --to "$MERCHANT" --amount 15000000 >/dev/null
  expect_denied 7 "over-window spend" --source tollgate-agent -- spend --to "$MERCHANT" --amount 1
fi

if [ "$KEEP_LIVE" = "1" ]; then
  echo "5) skipped revoke (TOLLGATE_KEEP_LIVE=1, vault left live for JS demo)"
else
  echo "5) owner revokes; agent spend must deny even within limits"
  invoke --source tollgate-owner -- revoke >/dev/null
  expect_denied 1 "post-revoke spend" --source tollgate-agent -- spend --to "$MERCHANT" --amount 1000000
fi

echo "merchant cap (stroops):"; invoke --source tollgate-owner -- get_merchant_cap --merchant "$MERCHANT"
echo "merchant window state:"; invoke --source tollgate-owner -- merchant_window_state --merchant "$MERCHANT"
echo "window state:"; invoke --source tollgate-owner -- window_state
echo "vault balance (stroops):"; invoke --source tollgate-owner -- vault_balance

MERCHANT_CAP=0
[ "$KEEP_LIVE" = "1" ] && MERCHANT_CAP=20000000
mkdir -p demo
# Evidence write must not follow a planted symlink (a hostile
# checkout could point it at e.g. ~/.bashrc and the deploy would
# overwrite it with JSON).
if [ -L demo ] || [ -L demo/vault-deployment.json ]; then
  echo "refusing: demo/vault-deployment.json (or demo/) is a symlink; not writing evidence through it" >&2
  exit 1
fi
# Anchored no-follow write (src/safe-write.js): the [ -L ] check above
# is the named early refusal, but check-then-redirect was not atomic
# against a concurrent parent-directory swap.
node --input-type=module -e 'import { writeFileNoFollow } from "./src/safe-write.js"; import { readFileSync } from "node:fs"; writeFileNoFollow("demo/vault-deployment.json", readFileSync(0, "utf8"), "demo/vault-deployment.json", { parentMustNotBeSymlink: true });' <<EOF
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
