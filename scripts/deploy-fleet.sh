#!/usr/bin/env bash
# Deploy a 3-agent Tollgate fleet to testnet so the dashboard/indexer run
# on real multi-agent data: research (XLM), shopping (XLM, tight), api
# (USDC via SEP-41 SAC). Each agent spends within policy and hits denials.
# Writes demo/vaults.json (registry) + demo/usdc-demo.json (evidence).
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
NET=testnet
WASM=contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm
[ -f "$WASM" ] || (cd contracts/policy-vault && stellar contract build)

for name in tollgate-owner tollgate-merchant tollgate-stranger \
            tollgate-agent-research tollgate-agent-shopping tollgate-agent-api \
            tollgate-usdc-issuer; do
  stellar keys generate "$name" --network $NET >/dev/null 2>&1 || true
  curl -s "https://friendbot.stellar.org?addr=$(stellar keys address "$name")" >/dev/null || true
done
OWNER=$(stellar keys address tollgate-owner)
MERCHANT=$(stellar keys address tollgate-merchant)
STRANGER=$(stellar keys address tollgate-stranger)
XLM=$(stellar contract id asset --asset native --network $NET)

deploy_vault() { # agent_key token cap window maxtxs
  stellar contract deploy --wasm "$WASM" --source tollgate-owner --network $NET -- \
    --owner "$OWNER" --agent "$(stellar keys address "$1")" --token "$2" \
    --per_tx_cap "$3" --window_limit "$4" --window_ledgers 17280 \
    --max_txs_per_window "$5" --expires_ledger 0 --approval_threshold 0
}
invoke() { stellar contract invoke --id "$1" --network $NET "${@:2}"; }

echo "== research-agent: cap 2 XLM, window 5 XLM"
VA=$(deploy_vault tollgate-agent-research "$XLM" 20000000 50000000 10)
invoke "$VA" --source tollgate-owner -- deposit --amount 200000000 >/dev/null
invoke "$VA" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VA" --source tollgate-agent-research -- spend --to "$MERCHANT" --amount 15000000 >/dev/null && echo "  spend 1.5 ok"
invoke "$VA" --source tollgate-agent-research -- spend --to "$MERCHANT" --amount 30000000 2>/dev/null || echo "  over-cap denied"
invoke "$VA" --source tollgate-agent-research -- spend --to "$STRANGER" --amount 5000000 2>/dev/null || echo "  stranger denied"

echo "== shopping-agent: cap 0.5 XLM, window 1 XLM, max 3 txs"
VB=$(deploy_vault tollgate-agent-shopping "$XLM" 5000000 10000000 3)
invoke "$VB" --source tollgate-owner -- deposit --amount 50000000 >/dev/null
invoke "$VB" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VB" --source tollgate-agent-shopping -- spend --to "$MERCHANT" --amount 4000000 >/dev/null && echo "  spend 0.4 ok"
invoke "$VB" --source tollgate-agent-shopping -- spend --to "$MERCHANT" --amount 4000000 >/dev/null && echo "  spend 0.4 ok"
invoke "$VB" --source tollgate-agent-shopping -- spend --to "$MERCHANT" --amount 4000000 2>/dev/null || echo "  window denied (0.8+0.4>1)"

echo "== api-agent: USDC (SEP-41 SAC), cap 5, window 12"
ISSUER=$(stellar keys address tollgate-usdc-issuer)
TOLLGATE_USDC_ISSUER_SECRET=$(stellar keys secret tollgate-usdc-issuer) \
TOLLGATE_OWNER_SECRET=$(stellar keys secret tollgate-owner) \
TOLLGATE_MERCHANT_SECRET=$(stellar keys secret tollgate-merchant) \
TOLLGATE_MERCHANT="$MERCHANT" node demo/usdc-setup.js
USDC=$(stellar contract id asset --asset "USDC:$ISSUER" --network $NET)
stellar contract asset deploy --asset "USDC:$ISSUER" --source-account tollgate-owner --network $NET >/dev/null 2>&1 || true
echo "  USDC SAC $USDC (issuer $ISSUER)"
VC=$(deploy_vault tollgate-agent-api "$USDC" 50000000 120000000 10)
invoke "$VC" --source tollgate-owner -- deposit --amount 500000000 >/dev/null
invoke "$VC" --source tollgate-owner -- add_merchant --merchant "$MERCHANT" >/dev/null
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 40000000 >/dev/null && echo "  spend 4 USDC ok"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 60000000 2>/dev/null || echo "  over-cap 6 USDC denied"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 40000000 >/dev/null && echo "  spend 4 USDC ok"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 40000000 >/dev/null && echo "  spend 4 USDC ok (window full)"
invoke "$VC" --source tollgate-agent-api -- spend --to "$MERCHANT" --amount 10000000 2>/dev/null || echo "  window denied (12+1>12)"

# Registry: fleet + the original live vault from vault-deployment.json.
RA=$(stellar keys address tollgate-agent-research)
SA=$(stellar keys address tollgate-agent-shopping)
AA=$(stellar keys address tollgate-agent-api)
node - "$VA" "$RA" "$VB" "$SA" "$VC" "$AA" "$USDC" "$ISSUER" <<'NODEEOF'
import { readFileSync, writeFileSync } from "node:fs";
const [va, ra, vb, sa, vc, aa, usdc, issuer] = process.argv.slice(2);
const orig = JSON.parse(readFileSync("demo/vault-deployment.json", "utf8"));
const registry = [
  { name: "research-agent", contractId: va, agent: ra, asset: "XLM" },
  { name: "shopping-agent", contractId: vb, agent: sa, asset: "XLM" },
  { name: "api-agent", contractId: vc, agent: aa, asset: "USDC" },
  { name: "first-vault", contractId: orig.contractId, agent: orig.agent, asset: "XLM" },
];
writeFileSync("demo/vaults.json", JSON.stringify(registry, null, 2) + "\n");
writeFileSync("demo/usdc-demo.json", JSON.stringify({
  asset: "USDC", issuer, sac: usdc, vault: vc,
  note: "Test-issuer USDC wrapped in the SEP-41 Stellar Asset Contract; the vault sees a standard SEP-41 token, so Circle USDC on mainnet is a config change.",
  policy: { perTxCap: "5 USDC", windowLimit: "12 USDC", deposited: "50 USDC" },
  explorer: "https://stellar.expert/explorer/testnet/contract/" + vc,
  deployedAt: new Date().toISOString(),
}, null, 2) + "\n");
console.log("wrote demo/vaults.json + demo/usdc-demo.json");
NODEEOF
echo "fleet deployed: research=$VA shopping=$VB api=$VC"
