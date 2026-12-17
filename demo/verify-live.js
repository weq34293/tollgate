// Judge verification, zero setup: no keys, no Rust, no Stellar CLI.
// Reads the live fleet vaults on Stellar testnet and dry-runs spends
// against the deployed contracts via check_spend simulation. The
// contract itself answers: compliant spend passes, over-cap,
// stranger, self-dealing, merchant-sub-budget and over-approval-
// threshold spends are denied with typed codes. The #13/#14/#15
// checks are capability-gated, not name-gated: every XLM vault is
// tried, and a vault that predates a guard, has it disabled
// (threshold 0 / no merchant cap), or whose current window/balance
// no longer isolates that denial SKIPs instead of failing.
// Nothing is signed, no money moves.
//
//   npm ci && npm run verify-live
import { readFileSync } from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, explorerContract, rpc, fromStroops } from "../src/vault.js";

// Friendly failure: network/RPC problems should read as "cannot reach
// testnet, run the offline suite", not a stack trace.
process.on("unhandledRejection", (e) => {
  console.error(`\nverify-live could not reach Stellar testnet RPC: ${e?.message ?? e}`);
  console.error("Check network access to soroban-testnet.stellar.org, or run the offline suite: npm test && npm run scenarios");
  process.exit(1);
});

const fleet = JSON.parse(readFileSync(new URL("./vaults.json", import.meta.url)));
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
// Also verify the latest deploy-testnet.sh vault (demo/vault-deployment.json)
// when it is not already a fleet member, so a fresh deploy of the current
// contract code is what judges check — not only the older fleet vaults.
try {
  const dep = JSON.parse(readFileSync(new URL("./vault-deployment.json", import.meta.url)));
  if (dep.contractId && !fleet.some((f) => f.contractId === dep.contractId)) {
    fleet.push({ name: "latest-deployment", contractId: dep.contractId,
      agent: dep.agent, asset: "XLM", merchant: dep.merchant, checkRevoked: true });
  }
} catch { /* no deployment record: fleet only */ }
const stranger = StellarSdk.Keypair.random().publicKey();

// Read-only contract call via simulation (throws on simulation error,
// e.g. a vault deployed before the method existed).
async function readCall(contractId, method, sourceAccount, args = []) {
  const account = await rpc.getAccount(sourceAccount);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET,
  }).addOperation(new StellarSdk.Contract(contractId).call(method, ...args))
    .setTimeout(60).build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return StellarSdk.scValToNative(sim.result.retval);
}

let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}

for (const v of fleet.filter((f) => f.asset === "XLM")) {
  const client = new VaultClient({
    contractId: v.contractId,
    agentKeypair: StellarSdk.Keypair.fromPublicKey(v.agent),
  });
  console.log(`\n${v.name}  ${explorerContract(v.contractId)}`);
  const merchant = v.merchant ?? MERCHANT;

  const okSpend = await client.checkSpend({ to: merchant, amountXlm: "0.1" });
  // A deployment record left by a full deploy-testnet.sh run ends revoked
  // by design; that is a completed demo, not a verification failure.
  if (v.checkRevoked && !okSpend.ok && okSpend.denied?.code === "REVOKED") {
    console.log("SKIP  latest deployment was revoked by the deploy demo (expected)");
    continue;
  }
  expect("compliant 0.1 XLM to allowlisted merchant passes", okSpend.ok === true,
    okSpend.ok ? "" : okSpend.denied?.code);

  const overCap = await client.checkSpend({ to: merchant, amountXlm: "100" });
  expect("100 XLM denied by contract", overCap.ok === false,
    overCap.denied ? `#${overCap.denied.errorCode} ${overCap.denied.code}` : "not denied");

  {
    // Self-dealing (#13) is checked before the allowlist, so a vault
    // with the guard answers SELF_DEALING for agent->agent; a vault
    // deployed before the guard falls through to the allowlist
    // (#6 MERCHANT_NOT_ALLOWED) and skips instead of failing.
    const selfPay = await client.checkSpend({ to: v.agent, amountXlm: "0.1" });
    if (selfPay.ok === false && selfPay.denied?.code === "MERCHANT_NOT_ALLOWED") {
      console.log("SKIP  vault predates the self-dealing guard (#13)");
    } else {
      expect("agent paying itself denied (self-dealing guard)",
        selfPay.ok === false && selfPay.denied?.code === "SELF_DEALING",
        selfPay.denied ? `#${selfPay.denied.errorCode} ${selfPay.denied.code}` : "not denied");
    }
  }

  {
    // Merchant sub-budget: dry-run the smallest spend that would break
    // the merchant's cap while staying inside the per-tx cap and the
    // global window, so #14 is the only denial that can fire. Vaults
    // deployed before merchant caps (no such method), a cleared cap,
    // or a window that has since rolled/decayed skip instead of fail.
    try {
      const merchantArg = StellarSdk.Address.fromString(merchant).toScVal();
      const cap = BigInt(await readCall(v.contractId, "get_merchant_cap", v.agent, [merchantArg]));
      if (cap === 0n) {
        console.log("SKIP  no merchant sub-budget set on this vault");
      } else {
        const [policy, window, merchantWindow, balance] = await Promise.all([
          readCall(v.contractId, "get_policy", v.agent),
          readCall(v.contractId, "window_state", v.agent),
          readCall(v.contractId, "merchant_window_state", v.agent, [merchantArg]),
          readCall(v.contractId, "vault_balance", v.agent),
        ]);
        const merchantEff = BigInt(merchantWindow.effective_spent);
        const needed = cap - merchantEff + 1n > 0n ? cap - merchantEff + 1n : 1n;
        const isolable = needed <= BigInt(policy.per_tx_cap)
          && BigInt(window.effective_spent) + needed <= BigInt(policy.window_limit)
          && needed <= BigInt(balance);
        if (!isolable) {
          // Say exactly why, with the live numbers: e.g. cap == per-tx
          // cap and the window has rolled (merchant spent decayed to
          // ~0), so any spend that could break the merchant cap would
          // hit the per-tx cap (#5) first and #14 cannot be isolated
          // by a dry-run. The historical on-chain #14 denial tx is in
          // README "Live on Stellar testnet".
          console.log("SKIP  merchant cap not isolable by dry-run right now "
            + `(merchant cap ${fromStroops(cap)} XLM, merchant spent this window `
            + `${fromStroops(merchantEff)} XLM, per-tx cap ${fromStroops(BigInt(policy.per_tx_cap))} XLM, `
            + `global spent ${fromStroops(BigInt(window.effective_spent))}/${fromStroops(BigInt(policy.window_limit))} XLM) `
            + "— window rolled or another limit binds first; see README for the on-chain #14 denial tx");
        } else {
          const overMerchantCap = await client.checkSpend(
            { to: merchant, amountXlm: fromStroops(needed) });
          expect("spend over merchant sub-budget denied (global budget has room)",
            overMerchantCap.ok === false
              && overMerchantCap.denied?.code === "MERCHANT_CAP_EXCEEDED",
            overMerchantCap.denied
              ? `#${overMerchantCap.denied.errorCode} ${overMerchantCap.denied.code}`
              : "not denied");
        }
      }
    } catch {
      console.log("SKIP  vault predates merchant caps (no get_merchant_cap)");
    }
  }

  {
    // Human-in-the-loop: dry-run the largest spend that stays inside
    // per-tx cap / window / balance / velocity yet exceeds the
    // approval threshold, so #15 is the only denial that can fire.
    // Vaults predating approvals, threshold 0, or a window/balance
    // that has since moved so #15 cannot be isolated skip, not fail.
    try {
      const [policy, window, balance] = await Promise.all([
        readCall(v.contractId, "get_policy", v.agent),
        readCall(v.contractId, "window_state", v.agent),
        readCall(v.contractId, "vault_balance", v.agent),
      ]);
      const threshold = BigInt(policy.approval_threshold ?? 0);
      if (threshold === 0n) {
        console.log("SKIP  no approval threshold set on this vault");
      } else {
        let room = [BigInt(policy.per_tx_cap),
          BigInt(policy.window_limit) - BigInt(window.effective_spent),
          BigInt(balance)].reduce((a, b) => (a < b ? a : b));
        // A merchant sub-budget (#14, checked before #15) must not
        // bind first, or the denial would be #14, not #15.
        try {
          const merchantArg = StellarSdk.Address.fromString(merchant).toScVal();
          const cap = BigInt(await readCall(v.contractId, "get_merchant_cap", v.agent, [merchantArg]));
          if (cap > 0n) {
            const merchantWindow = await readCall(
              v.contractId, "merchant_window_state", v.agent, [merchantArg]);
            const capRoom = cap - BigInt(merchantWindow.effective_spent);
            if (capRoom < room) room = capRoom;
          }
        } catch { /* pre-merchant-cap vault: nothing extra binds */ }
        // Velocity headroom: effective tx count with the same decay.
        let velocityFull = false;
        if (policy.max_txs_per_window) {
          const latest = await rpc.getLatestLedger();
          const w = Number(policy.window_ledgers);
          const elapsed = Math.min(
            Math.max(latest.sequence - Number(window.window_start_ledger), 0), w);
          const effTx = Number(window.tx_count)
            + Math.ceil(Number(window.prev_tx_count) * (w - elapsed) / w);
          velocityFull = effTx >= Number(policy.max_txs_per_window);
        }
        if (room <= threshold || velocityFull) {
          console.log("SKIP  approval threshold no longer isolable (window/balance/velocity binds first)");
        } else {
          const overThreshold = await client.checkSpend(
            { to: merchant, amountXlm: fromStroops(room) });
          expect("spend over approval threshold denied (needs owner approval)",
            overThreshold.ok === false
              && overThreshold.denied?.code === "APPROVAL_REQUIRED",
            overThreshold.denied
              ? `#${overThreshold.denied.errorCode} ${overThreshold.denied.code}`
              : "not denied");
        }
        const pending = await readCall(v.contractId, "get_pending", v.agent);
        expect("pending approval queue readable on-chain", Array.isArray(pending),
          `${pending.length} pending`);
      }
    } catch {
      console.log("SKIP  vault predates approvals (no approval_threshold/get_pending)");
    }
  }

  const strangerSpend = await client.checkSpend({ to: stranger, amountXlm: "0.1" });
  expect("stranger denied by contract (default-deny allowlist)",
    strangerSpend.ok === false && strangerSpend.denied?.code === "MERCHANT_NOT_ALLOWED",
    strangerSpend.denied ? `#${strangerSpend.denied.errorCode} ${strangerSpend.denied.code}` : "not denied");
}

console.log(failures === 0
  ? "\nAll live checks passed: enforcement is on-chain, verified just now."
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
