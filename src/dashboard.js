// Zero-dependency dashboard: policy, spends, on-chain proof links.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
const data = existsSync(new URL("../demo/demo-result.json", import.meta.url))
  ? JSON.parse(readFileSync(new URL("../demo/demo-result.json", import.meta.url))) : null;
const html = `<!doctype html><meta charset=utf-8><title>Tollgate — agent spend guard</title>
<style>body{font-family:system-ui;background:#0b1020;color:#e8ecf8;margin:40px}h1{font-size:28px}.card{background:#151c33;border-radius:12px;padding:20px;margin:16px 0}a{color:#7dd3fc}code{color:#fbbf24}</style>
<h1>🛂 Tollgate — policy-bound wallets for AI agents on Stellar</h1>
<p>Owners grant agents a spending policy (daily budget, per-tx cap, merchant allowlist, velocity, expiry, revoke).
Every payment is checked <b>before signing</b>; allowed payments settle on Stellar with the policy id in the memo.</p>
${data ? `<div class=card><h2>Live testnet demo</h2>
<p>Policy <code>${data.policy.id}</code>: daily ${data.policy.dailyBudget} XLM, per-tx cap ${data.policy.perTxCap} XLM, allowlist 1 merchant.</p>
<p>Agent <code>${data.agent}</code></p>
${data.spends.map((s) => `<p>✅ ${s.amount} XLM → merchant · ledger ${s.ledger} · <a href="https://stellar.expert/explorer/testnet/tx/${s.txHash}">${s.txHash.slice(0, 16)}…</a></p>`).join("")}
<p>Denied before signing: over-cap payment, non-allowlisted merchant, over-daily-budget payment.</p></div>` : "<p>Run npm run demo first.</p>"}`;
createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(html); })
  .listen(process.env.PORT || 4020, () => console.log("dashboard on http://localhost:" + (process.env.PORT || 4020)));
