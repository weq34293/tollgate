// Stellar testnet settlement layer. Payments are classic payment ops with
// the policy id in the memo, so every agent spend is verifiable on-chain
// by tx hash and attributable to the policy that authorized it.
import * as StellarSdk from "@stellar/stellar-sdk";
export const HORIZON = "https://horizon-testnet.stellar.org";
export const server = new StellarSdk.Horizon.Server(HORIZON);
export async function fundTestnet(publicKey) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
  return r.json();
}
export async function payXLM({ fromKeypair, to, amount, memo }) {
  const account = await server.loadAccount(fromKeypair.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(StellarSdk.Operation.payment({
    destination: to, asset: StellarSdk.Asset.native(), amount: String(amount),
  })).addMemo(StellarSdk.Memo.text(memo.slice(0, 28))).setTimeout(60).build();
  tx.sign(fromKeypair);
  // Submit via fetch directly (SDK transport can hang behind proxies);
  // on timeout, poll by hash — the tx may already be in a ledger.
  const body = new URLSearchParams({ tx: tx.toXDR() });
  try {
    const r = await fetch(`${HORIZON}/transactions`, { method: "POST", body, signal: AbortSignal.timeout(30000) });
    const res = await r.json();
    if (!r.ok) throw new Error(`horizon ${r.status}: ${JSON.stringify(res.extras || res).slice(0, 300)}`);
    return { hash: res.hash, ledger: res.ledger };
  } catch (e) {
    const hash = tx.hash().toString("hex");
    for (let i = 0; i < 10; i++) {
      await new Promise((s) => setTimeout(s, 3000));
      const r = await fetch(`${HORIZON}/transactions/${hash}`);
      if (r.ok) { const res = await r.json(); return { hash: res.hash, ledger: res.ledger }; }
    }
    throw e;
  }
}
export const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
