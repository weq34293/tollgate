// Owner audit report: the export behind the dashboard.
//
// The dashboard answers "what is happening now?"; an owner who hands
// an agent a budget also has to answer accounting's "what was spent,
// to whom, and what was refused?" — in a file, not a screenshot.
// buildAuditReport turns indexer records (src/indexer.js: spend /
// approval / owner events + recovered denials) into one ledger-ordered
// row set plus per-vault and per-asset summaries:
//
//  - amounts are exact stroops strings plus a decimal rendering
//    (fromStroops) — never floats, so a 1-stroop spend and a
//    >2^53-stroop spend both survive JSON/CSV round-trips;
//  - totals are split by asset: XLM and USDC are never summed into
//    one meaningless number;
//  - native x402 spends (recovered from the SEP-41 transfer event,
//    via:"transfer" in the indexer) are labelled via:"native-x402"
//    so the owner can tell which rail a payment took;
//  - a denial whose code was recovered by replaying check_spend
//    keeps reasonSource:"replay" — state may have moved since the
//    denial, and the export must not present it as on-chain fact.
//
// CLI: npm run report [-- --format json|csv] [--out file]
//      [--registry demo/vaults.json]
// Indexes the live fleet (same scan as the dashboard, ~1 minute on
// the public RPC) and prints or writes the report. Read-only: no
// keys, no signing.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fromStroops, explorerTx } from "./vault.js";

const amountFields = (amount) => amount == null
  ? { amountStroops: null, amount: null }
  : { amountStroops: BigInt(amount).toString(), amount: fromStroops(amount) };

/** Pure: indexer fleet data -> audit report (JSON-safe, no BigInt). */
export function buildAuditReport({ vaults = [], indexedAt = null } = {}) {
  const rows = [];
  const vaultSummaries = [];
  const totalsByAsset = {};

  for (const v of vaults) {
    const base = { vault: v.name, contractId: v.contractId, asset: v.asset };
    const spentByMerchant = {};
    const denialsByCode = {};
    const approvals = { requested: 0, approved: 0, rejected: 0 };
    let spent = 0n, spends = 0, nativeX402Spends = 0, ownerActions = 0;

    for (const e of v.events ?? []) {
      if (e.kind === "spend") {
        const via = e.via === "transfer" ? "native-x402" : "spend";
        rows.push({ ...base, ledger: e.ledger, at: e.at ?? null, kind: "spend",
          via, to: e.to, ...amountFields(e.amount),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: via === "native-x402" ? "native x402 exact payment" : "vault spend",
          txHash: e.txHash, explorer: explorerTx(e.txHash) });
        spent += BigInt(e.amount); spends += 1;
        if (via === "native-x402") nativeX402Spends += 1;
        const m = spentByMerchant[e.to] ??= { stroops: 0n, spends: 0 };
        m.stroops += BigInt(e.amount); m.spends += 1;
      } else if (e.kind === "approval") {
        approvals[e.action] = (approvals[e.action] ?? 0) + 1;
        rows.push({ ...base, ledger: e.ledger, at: e.at ?? null, kind: "approval",
          via: null, to: e.to ?? null, ...amountFields(e.amount),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: `approval ${e.action} #${e.id}`,
          txHash: e.txHash, explorer: explorerTx(e.txHash) });
      } else if (e.kind === "owner") {
        ownerActions += 1;
        rows.push({ ...base, ledger: e.ledger, at: e.at ?? null, kind: "owner",
          via: null, to: e.merchant ?? e.newAgent ?? null,
          ...amountFields(e.cap ?? null),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: `owner ${e.action}`,
          txHash: e.txHash, explorer: explorerTx(e.txHash) });
      } else if (e.kind === "revoked") {
        rows.push({ ...base, ledger: e.ledger, at: e.at ?? null, kind: "revoked",
          via: null, to: null, ...amountFields(null),
          errorCode: null, reasonCode: null, reasonSource: null,
          detail: "policy revoked by owner",
          txHash: e.txHash, explorer: explorerTx(e.txHash) });
      }
    }
    for (const d of v.denials ?? []) {
      const key = d.errorCode == null ? "unknown" : String(d.errorCode);
      const bucket = denialsByCode[key] ??=
        { count: 0, reasonCode: d.reason?.code ?? null };
      bucket.count += 1;
      rows.push({ ...base, ledger: d.ledger, at: d.at ?? null, kind: "denied",
        via: null, to: d.to, ...amountFields(d.amount),
        errorCode: d.errorCode ?? null,
        reasonCode: d.reason?.code ?? null,
        reasonSource: d.reasonSource ?? null,
        detail: d.reason?.code ?? "denied",
        txHash: d.txHash, explorer: explorerTx(d.txHash) });
    }

    vaultSummaries.push({
      ...base, agent: v.agent,
      spentStroops: spent.toString(), spent: fromStroops(spent),
      spends, nativeX402Spends,
      denials: (v.denials ?? []).length,
      spentByMerchant: Object.fromEntries(Object.entries(spentByMerchant)
        .map(([m, x]) => [m, { stroops: x.stroops.toString(),
          amount: fromStroops(x.stroops), spends: x.spends }])),
      denialsByCode, approvals, ownerActions,
    });

    const t = totalsByAsset[v.asset] ??= {
      spent: 0n, spends: 0, nativeX402Spends: 0, denials: 0, vaults: 0 };
    t.spent += spent; t.spends += spends;
    t.nativeX402Spends += nativeX402Spends;
    t.denials += (v.denials ?? []).length; t.vaults += 1;
  }

  rows.sort((a, b) => a.ledger - b.ledger
    || String(a.txHash).localeCompare(String(b.txHash)));
  return {
    indexedAt, rows, vaults: vaultSummaries,
    totalsByAsset: Object.fromEntries(Object.entries(totalsByAsset)
      .map(([asset, t]) => [asset, {
        spentStroops: t.spent.toString(), spent: fromStroops(t.spent),
        spends: t.spends, nativeX402Spends: t.nativeX402Spends,
        denials: t.denials, vaults: t.vaults }])),
  };
}

const CSV_COLUMNS = ["ledger", "at", "vault", "contractId", "asset", "kind",
  "via", "to", "amount", "amountStroops", "errorCode", "reasonCode",
  "reasonSource", "detail", "txHash", "explorer"];

/** RFC 4180 CSV: CRLF rows, fields quoted when they need it. */
export function reportToCsv(report) {
  const esc = (x) => {
    const s = x == null ? "" : String(x);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [CSV_COLUMNS.join(","),
    ...report.rows.map((r) => CSV_COLUMNS.map((c) => esc(r[c])).join(",")),
  ].join("\r\n") + "\r\n";
}

export function parseReportArgs(argv) {
  const out = { format: "json", out: null, registry: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--format") {
      out.format = argv[++i];
      if (!["json", "csv"].includes(out.format)) {
        throw new Error(`--format must be json or csv, got ${out.format}`);
      }
    } else if (a === "--out") out.out = argv[++i] ?? null;
    else if (a === "--registry") out.registry = argv[++i] ?? null;
    else throw new Error(`unknown argument ${a} (expected --format/--out/--registry)`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseReportArgs(argv);
  const registryPath = args.registry
    ?? fileURLToPath(new URL("../demo/vaults.json", import.meta.url));
  if (!existsSync(registryPath)) {
    throw new Error(`registry not found: ${registryPath}`);
  }
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const { indexFleet } = await import("./indexer.js");
  const report = buildAuditReport(await indexFleet(registry));
  const text = args.format === "csv"
    ? reportToCsv(report) : JSON.stringify(report, null, 2) + "\n";
  if (args.out) {
    writeFileSync(args.out, text);
    console.error(`wrote ${report.rows.length} rows to ${args.out}`);
  } else process.stdout.write(text);
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
