// Tollgate fleet dashboard: every agent, one screen, real testnet data.
// Data comes from src/indexer.js (Soroban events + Horizon failed txs +
// live contract reads). Zero dependencies; JSON at /api/fleet.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { indexFleet } from "./indexer.js";
import { fromStroops, explorerTx, explorerContract } from "./vault.js";

const registryPath = new URL("../demo/vaults.json", import.meta.url);
const registry = existsSync(registryPath)
  ? JSON.parse(readFileSync(registryPath)) : [];
let cache = null, cacheAt = 0, inflight = null;

// A full index scan takes ~1 minute against the public RPC's
// getEvents limits (src/indexer.js), so cache for 5 minutes — the
// page shows indexedAt — and share one in-flight scan across
// concurrent requests instead of starting a scan per request.
async function fleet() {
  if (cache && Date.now() - cacheAt < 300_000) return cache;
  inflight ??= indexFleet(registry)
    .then((data) => { cache = data; cacheAt = Date.now(); return data; })
    .finally(() => { inflight = null; });
  return inflight;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const short = (a) => a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—";
const amt = (v, asset) => `${fromStroops(v)} ${asset}`;

function vaultCard(v) {
  const p = v.state?.policy, w = v.state?.window;
  const pct = p && BigInt(p.window_limit) > 0n
    ? Number(BigInt(w.effective_spent ?? w.spent) * 100n / BigInt(p.window_limit)) : 0;
  const status = p?.revoked ? "⛔ REVOKED" : p?.paused ? "⏸ PAUSED" : "🟢 ACTIVE";
  const rows = [
    ...v.events.filter((e) => e.kind === "spend").map((e) => ({
      ledger: e.ledger, html: `✅ spend <b>${amt(e.amount, v.asset)}</b> → ${short(e.to)} · <a href="${explorerTx(e.txHash)}">tx</a>` })),
    ...v.events.filter((e) => e.kind === "owner").map((e) => ({
      ledger: e.ledger, html: `🛠 owner ${esc(e.action)}${e.merchant ? ` ${short(e.merchant)}` : ""}${e.cap != null ? ` cap ${amt(e.cap, v.asset)}` : ""}${e.newAgent ? ` → ${short(e.newAgent)}` : ""} · <a href="${explorerTx(e.txHash)}">tx</a>` })),
    ...v.events.filter((e) => e.kind === "approval").map((e) => ({
      ledger: e.ledger, html: `${e.action === "requested" ? "🙋" : e.action === "approved" ? "✅" : "🚫"} approval ${esc(e.action)} #${e.id} <b>${amt(e.amount, v.asset)}</b> → ${short(e.to)} · <a href="${explorerTx(e.txHash)}">tx</a>` })),
    ...v.denials.map((d) => ({
      ledger: d.ledger, html: `🚫 denied <b>${amt(d.amount, v.asset)}</b> → ${short(d.to)} · ${esc(d.reason?.code ?? "DENIED")} · <a href="${explorerTx(d.txHash)}">tx</a>` })),
  ].sort((a, b) => b.ledger - a.ledger).slice(0, 8);
  const pending = (v.state?.pending ?? []).map((r) =>
    `⏳ pending approval #${r.id}: <b>${amt(r.amount, v.asset)}</b> → ${short(r.to)} (expires ledger ${r.expiresLedger})`);
  const subBudgets = Object.entries(v.state?.merchantCaps ?? {})
    .filter(([, cap]) => BigInt(cap) > 0n)
    .map(([merchant, cap]) => {
      const used = v.state.merchantWindows?.[merchant]?.effective_spent ?? 0n;
      return `merchant sub-budget ${short(merchant)}: <b>${amt(used, v.asset)} / ${amt(cap, v.asset)}</b>`;
    });
  return `<div class=card>
  <h2>${esc(v.name)} <span class=asset>${v.asset}</span> <span class=status>${status}</span></h2>
  <p class=mono>vault <a href="${explorerContract(v.contractId)}">${short(v.contractId)}</a> · agent ${short(v.agent)}</p>
  ${p ? `<p>per-tx cap <b>${amt(p.per_tx_cap, v.asset)}</b> · window <b>${amt(w.effective_spent ?? w.spent, v.asset)} / ${amt(p.window_limit, v.asset)}</b>
    (${pct}%) · budget left <b>${amt(v.budgetRemaining, v.asset)}</b> · vault balance <b>${amt(v.state.balance, v.asset)}</b>
    · allowlist ${v.state.allowlist.length} merchant(s) · txs this window ${w.tx_count}${p.max_txs_per_window ? `/${p.max_txs_per_window}` : ""}</p>
  <div class=bar><div style="width:${Math.min(100, pct)}%"></div></div>
  ${p.approval_threshold > 0n ? `<p>human approval above <b>${amt(p.approval_threshold, v.asset)}</b> — small spends automatic, large spends queue for the owner</p>` : ""}
  ${pending.length ? `<p>${pending.join("<br>")}</p>` : ""}
  ${subBudgets.length ? `<p>${subBudgets.join(" · ")}</p>` : ""}` : "<p>state unavailable</p>"}
  <p>${v.spendCount} spends (${amt(v.spentTotal, v.asset)} total) · ${v.denialCount} denials indexed · ${v.ownerActionCount ?? 0} owner actions · approvals ${v.approvalCounts?.requested ?? 0} requested / ${v.approvalCounts?.approved ?? 0} approved / ${v.approvalCounts?.rejected ?? 0} rejected · ${v.pendingCount ?? 0} pending</p>
  ${rows.map((r) => `<p class=row>${r.html}</p>`).join("") || "<p class=row>no activity indexed yet</p>"}
  </div>`;
}

function page({ vaults, totals, indexedAt }) {
  return `<!doctype html><meta charset=utf-8><title>Tollgate fleet — agent spend guard</title>
<style>body{font-family:system-ui;background:#0b1020;color:#e8ecf8;margin:40px;max-width:980px}
h1{font-size:28px}.card{background:#151c33;border-radius:12px;padding:20px;margin:16px 0}
a{color:#7dd3fc}.mono{font-family:monospace;color:#94a3b8}.asset{background:#1e3a5f;border-radius:6px;padding:2px 8px;font-size:13px}
.status{font-size:14px}.bar{background:#1e293b;border-radius:6px;height:10px;overflow:hidden}
.bar div{background:#f59e0b;height:100%}.row{margin:4px 0;color:#cbd5e1}</style>
<h1>🛂 Tollgate fleet — policy-bound wallets for AI agents</h1>
<p>Owners fund on-chain policy vaults; agents can only spend inside the policy.
Every spend and denial below is indexed live from Stellar testnet
(Soroban events + failed transactions), indexed at ${esc(indexedAt)}.</p>
<p><b>${totals.agents} agents</b> · ${totals.spends} spends · ${totals.denials} denials stopped by contract · ${totals.revoked} revoked · ${totals.approvalsApproved ?? 0} owner-approved large spends · ${totals.pending ?? 0} pending approval</p>
${vaults.map(vaultCard).join("")}`;
}

createServer(async (req, res) => {
  try {
    const data = await fleet();
    if (req.url === "/api/fleet") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data, (k, v) => typeof v === "bigint" ? v.toString() : v, 2));
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(data));
    }
  } catch (e) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("indexer error: " + e.message);
  }
}).listen(process.env.PORT || 4020,
  () => console.log("dashboard on http://localhost:" + (process.env.PORT || 4020)));
