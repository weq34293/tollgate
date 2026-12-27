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
// The fleet native x402 section (when demo/fleet-native-evidence.json
// exists) verifies on Horizon that a fleet vault itself settled a
// native x402 payment through a third-party facilitator. The native
// x402 section (when demo/native-x402-deployment.json
// exists) verifies the __check_auth evidence txs on Horizon/RPC and
// probes the deployed vault with a bogus-signer auth entry in
// enforce-mode simulation: the vault's own __check_auth must run and
// reject the signature. No agent secret is needed for any of this.
// Nothing is signed with a real key, no money moves.
//
//   npm ci && npm run verify-live
import { readTextFileBounded } from "../src/safe-read.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { VaultClient, explorerContract, rpcFromEnv, fromStroops, horizonFromEnv, decodeSimAmount, decodePolicyState, decodeWindowState, decodeMerchantWindowState } from "../src/vault.js";
import { buildNativeX402AuthEntry } from "../src/x402-auth.js";
import { extractContractErrorCode } from "../src/indexer.js";
import { guardNoArgs } from "../src/no-args.js";
import {
  parseDemoJson, readOptionalDemoJson, validateVaultDeployment,
  validateFleetRegistry, validateNativeX402Evidence,
  validateFleetNativeEvidence, validateFacilitatorEvidence,
  fleetNativeSettleStep, facilitatorSettleAttempts,
  nativeX402EvidenceSteps,
} from "../src/demo-env.js";
import { sanitizeErrorText } from "../src/lint.js";
import { demoSimResultNative, demoSimIsError, demoSimAssertSuccess } from "../src/demo-sim.js";

guardNoArgs("usage: npm run verify-live  (no arguments; no keys, read-only live testnet checks, nothing is signed; env: TOLLGATE_RPC_URL/TOLLGATE_HORIZON_URL own RPC/Horizon providers, https, http only loopback, junk refuses startup)");
// Own Horizon provider for the tx checks, resolved eagerly: junk
// refuses named instead of silently verifying through the public
// endpoint. Only the class is logged, never the URL.
let horizonBase, horizonUrl, rpc, rpcUrl;
try {
  ({ horizonBase, horizonUrl } = horizonFromEnv(process.env));
  ({ rpcImpl: rpc, rpcUrl } = rpcFromEnv(process.env));
} catch (e) { console.error(sanitizeErrorText(e)); process.exit(2); }
console.log(`rpc: ${rpcUrl ? "own endpoint (TOLLGATE_RPC_URL)" : "public testnet endpoint"}`);
console.log(`horizon: ${horizonUrl ? "own endpoint (TOLLGATE_HORIZON_URL)" : "public testnet endpoint"}`);

// Friendly failure: network/RPC problems should read as "cannot reach
// testnet, run the offline suite", not a stack trace.
process.on("unhandledRejection", (e) => {
  console.error(`\nverify-live could not reach Stellar testnet RPC: ${sanitizeErrorText(e)}`);
  console.error(`Check network access to ${rpcUrl ? "your TOLLGATE_RPC_URL endpoint" : "soroban-testnet.stellar.org"}, or run the offline suite: npm test && npm run scenarios`);
  process.exit(1);
});

// Deployment/evidence files are validated named (shape/kinds)
// before anything is checked against them. A genuinely absent
// optional file SKIPs visibly; a present-but-broken one FAILs —
// silently swallowing it would let this script print all-PASS
// with the latest vault / evidence txs never checked.
let fleet;
try {
  fleet = validateFleetRegistry(parseDemoJson(
    readTextFileBounded(new URL("./vaults.json", import.meta.url), "demo/vaults.json", { parentMustNotBeSymlink: true }),
    "demo/vaults.json"));
} catch (e) { console.error(sanitizeErrorText(e)); process.exit(2); }
const MERCHANT = "GACW4VKYBIBSDTBMXGG67TCH7GNL2RHXQIAPAJMPLWCG472CQFN5QX4B";
let failures = 0;
function expect(label, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}
// Horizon tx evidence, one SKIP/FAIL semantics for all three tx
// checks below. Unreachable / HTTP 5xx SKIPs (cannot check now).
// But an endpoint that answers 200 with a body that is not a tx
// record for THIS hash FAILs — it answered, and the evidence does
// not match; skipping it printed all-PASS with the settle tx never
// verified (probe: 200 text/html and 200 null SKIPped as "Horizon
// unreachable" at all three sites, exit 0; a 200 record for a
// different hash PASSed; facilitator 404 SKIPped while the other
// two sites FAILed it). Returns the record, or null after logging
// the SKIP/FAIL.
async function horizonTxRecord(txHash, label) {
  let res;
  try {
    res = await fetch(`${horizonBase}/transactions/${txHash}`);
  } catch (e) {
    console.log(`SKIP  Horizon unreachable for ${label} (${sanitizeErrorText(e)})`);
    return null;
  }
  if (res.status === 404) {
    expect(`${label} exists on Horizon`, false, txHash);
    return null;
  }
  if (!res.ok) {
    console.log(`SKIP  Horizon HTTP ${res.status} for ${label}`);
    return null;
  }
  let rec;
  try {
    rec = await res.json();
  } catch { expect(`${label} record readable on Horizon`, false, "HTTP 200 but body is not JSON"); return null; }
  if (!rec || typeof rec !== "object" || typeof rec.successful !== "boolean"
      || rec.hash !== txHash) {
    expect(`${label} record matches evidence on Horizon`, false,
      `record hash ${rec?.hash ?? "?"} successful ${rec?.successful ?? "?"}, expected hash ${txHash}`);
    return null;
  }
  return rec;
}
// Also verify the latest deploy-testnet.sh vault (demo/vault-deployment.json)
// when it is not already a fleet member, so a fresh deploy of the current
// contract code is what judges check — not only the older fleet vaults.
// Only a genuinely absent file SKIPs (a broken one already FAILed
// above, no SKIP line after it). A record naming a fleet member
// must bind to that member: the bare contractId match this replaces
// neither pushed nor logged anything, so a record pointing at a
// non-XLM member (filtered out of the fleet loop below) with a
// drifted agent/merchant exited 0 all-PASS with the latest
// deployment never checked (probe: USDC member + drifted
// agent/merchant, zero checks, exit 0).
{
  let dep = null;
  let depPresent = false;
  try {
    dep = readOptionalDemoJson(
      new URL("./vault-deployment.json", import.meta.url),
      "demo/vault-deployment.json");
    if (dep) {
      depPresent = true;
      validateVaultDeployment(dep, "demo/vault-deployment.json",
        { require: ["contractId", "agent", "merchant"] });
    }
  } catch (e) {
    expect("latest deployment record usable", false, sanitizeErrorText(e));
    dep = null;
    depPresent = true;
  }
  if (!depPresent) {
    console.log("SKIP  no latest deployment record (demo/vault-deployment.json); fleet only");
  } else if (dep) {
    const member = fleet.find((f) => f.contractId === dep.contractId);
    if (!member) {
      fleet.push({ name: "latest-deployment", contractId: dep.contractId,
        agent: dep.agent, asset: "XLM", merchant: dep.merchant, checkRevoked: true });
    } else {
      const drift = [];
      if (member.asset !== "XLM")
        drift.push(`fleet entry ${member.name} asset ${JSON.stringify(member.asset ?? null)} is not XLM, so the fleet dry-runs would skip this vault`);
      if (member.agent !== dep.agent)
        drift.push(`agent differs (registry ${member.agent}, deployment record ${dep.agent})`);
      if ((member.merchant ?? MERCHANT) !== dep.merchant)
        drift.push(`merchant differs (registry ${member.merchant ?? MERCHANT}, deployment record ${dep.merchant})`);
      if (drift.length)
        expect("latest deployment record matches fleet registry", false,
          `${drift.join("; ")}; fix demo/vaults.json or regenerate demo/vault-deployment.json`);
    }
  }
}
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
  return demoSimResultNative(sim);
}

// Capability gate for the #14/#15 blocks: ONLY a missing contract
// method means the vault predates the guard. The bare catch-all
// this replaces printed the same predates SKIP for RPC 500s and
// malformed retvals and exited 0 all-PASS (probe: transport fault
// and genuine legacy vault were indistinguishable).
function isMissingMethod(e) {
  return /non-existent contract function/.test(sanitizeErrorText(e));
}
// Fleet checkSpend dry-runs: a transport failure or non-denial
// simulation error (wasm trap) is a named FAIL, not a raw stack
// trace — top-level await rejections bypass the unhandledRejection
// handler above, and one vault's crash left every later check
// unrun. Returns null after logging the FAIL.
async function spendCheck(label, fn) {
  try { return await fn(); } catch (e) {
    expect(`${label} runnable`, false, sanitizeErrorText(e));
    return null;
  }
}

// Fleet coverage is explicit: the dry-runs are XLM-denominated, so
// a non-XLM entry (the USDC api-agent) SKIPs visibly by name
// instead of vanishing from the report, and a registry with no XLM
// vault at all (empty, or every asset lowercase/junk — asset is not
// kind-checked by validateFleetRegistry) FAILs named instead of
// exiting 0 all-PASS with zero vaults verified (probe: all-"xlm"
// registry and empty registry both printed all-PASS, exit 0).
const xlmFleet = fleet.filter((f) => f.asset === "XLM");
for (const v of fleet) {
  if (v.asset !== "XLM")
    console.log(`\nSKIP  ${v.name} asset ${JSON.stringify(v.asset ?? null)} — fleet dry-runs are XLM-denominated, this vault is not verified here`);
}
if (!xlmFleet.length)
  expect("fleet has an XLM vault to verify", false,
    "demo/vaults.json (+ latest deployment) names no XLM vault; refusing all-PASS with no fleet vault checked");

for (const v of xlmFleet) {
  const client = new VaultClient({
    contractId: v.contractId,
    agentKeypair: StellarSdk.Keypair.fromPublicKey(v.agent),
    rpcImpl: rpc,
  });
  console.log(`\n${v.name}  ${explorerContract(v.contractId)}`);
  const merchant = v.merchant ?? MERCHANT;

  const okSpend = await spendCheck("compliant spend check",
    () => client.checkSpend({ to: merchant, amountXlm: "0.1" }));
  if (!okSpend) continue;
  // A deployment record left by a full deploy-testnet.sh run ends revoked
  // by design; that is a completed demo, not a verification failure.
  if (v.checkRevoked && !okSpend.ok && okSpend.denied?.code === "REVOKED") {
    console.log("SKIP  latest deployment was revoked by the deploy demo (expected)");
    continue;
  }
  expect("compliant 0.1 XLM to allowlisted merchant passes", okSpend.ok === true,
    okSpend.ok ? "" : okSpend.denied?.code);

  const overCap = await spendCheck("over-cap spend check",
    () => client.checkSpend({ to: merchant, amountXlm: "100" }));
  if (overCap) expect("100 XLM denied by contract", overCap.ok === false,
    overCap.denied ? `#${overCap.denied.errorCode} ${overCap.denied.code}` : "not denied");

  {
    // Self-dealing (#13) is checked before the allowlist, so a vault
    // with the guard answers SELF_DEALING for agent->agent; a vault
    // deployed before the guard falls through to the allowlist
    // (#6 MERCHANT_NOT_ALLOWED) and skips instead of failing.
    const selfPay = await spendCheck("self-dealing spend check",
      () => client.checkSpend({ to: v.agent, amountXlm: "0.1" }));
    if (!selfPay) {
      // named FAIL already logged by spendCheck
    } else if (selfPay.ok === false && selfPay.denied?.code === "MERCHANT_NOT_ALLOWED") {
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
      const cap = decodeSimAmount(await readCall(v.contractId, "get_merchant_cap", v.agent, [merchantArg]), "merchant cap");
      if (cap === 0n) {
        console.log("SKIP  no merchant sub-budget set on this vault");
      } else {
        const [policy, window, merchantWindow, balance] = await Promise.all([
          readCall(v.contractId, "get_policy", v.agent).then(decodePolicyState),
          readCall(v.contractId, "window_state", v.agent).then(decodeWindowState),
          readCall(v.contractId, "merchant_window_state", v.agent, [merchantArg]).then(decodeMerchantWindowState),
          readCall(v.contractId, "vault_balance", v.agent),
        ]);
        const merchantEff = merchantWindow.effective_spent;
        const needed = cap - merchantEff + 1n > 0n ? cap - merchantEff + 1n : 1n;
        const isolable = needed <= policy.per_tx_cap
          && window.effective_spent + needed <= policy.window_limit
          && needed <= decodeSimAmount(balance, "vault balance");
        if (!isolable) {
          // Say exactly why, with the live numbers: e.g. cap == per-tx
          // cap and the window has rolled (merchant spent decayed to
          // ~0), so any spend that could break the merchant cap would
          // hit the per-tx cap (#5) first and #14 cannot be isolated
          // by a dry-run. The historical on-chain #14 denial tx is in
          // README "Live on Stellar testnet".
          console.log("SKIP  merchant cap not isolable by dry-run right now "
            + `(merchant cap ${fromStroops(cap)} XLM, merchant spent this window `
            + `${fromStroops(merchantEff)} XLM, per-tx cap ${fromStroops(policy.per_tx_cap)} XLM, `
            + `global spent ${fromStroops(window.effective_spent)}/${fromStroops(policy.window_limit)} XLM) `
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
    } catch (e) {
      if (isMissingMethod(e)) {
        console.log("SKIP  vault predates merchant caps (no get_merchant_cap)");
      } else {
        expect("merchant sub-budget check runnable", false, sanitizeErrorText(e));
      }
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
        readCall(v.contractId, "get_policy", v.agent).then(decodePolicyState),
        readCall(v.contractId, "window_state", v.agent).then(decodeWindowState),
        readCall(v.contractId, "vault_balance", v.agent),
      ]);
      if (!policy || typeof policy !== "object") {
        throw new Error(`get_policy returned ${typeof policy}, not a policy struct`);
      }
      const threshold = policy.approval_threshold;
      if (threshold === 0n) {
        console.log("SKIP  no approval threshold set on this vault");
      } else {
        let room = [policy.per_tx_cap,
          policy.window_limit - window.effective_spent,
          decodeSimAmount(balance, "vault balance")].reduce((a, b) => (a < b ? a : b));
        // A merchant sub-budget (#14, checked before #15) must not
        // bind first, or the denial would be #14, not #15.
        try {
          const merchantArg = StellarSdk.Address.fromString(merchant).toScVal();
          const cap = decodeSimAmount(await readCall(v.contractId, "get_merchant_cap", v.agent, [merchantArg]), "merchant cap");
          if (cap > 0n) {
            const merchantWindow = decodeMerchantWindowState(await readCall(
              v.contractId, "merchant_window_state", v.agent, [merchantArg]));
            const capRoom = cap - merchantWindow.effective_spent;
            if (capRoom < room) room = capRoom;
          }
        } catch (e) { if (!isMissingMethod(e)) throw e; }
        // Velocity headroom: effective tx count with the same decay.
        let velocityFull = false;
        if (policy.max_txs_per_window) {
          const latest = await rpc.getLatestLedger();
          const w = policy.window_ledgers;
          const elapsed = Math.min(
            Math.max(latest.sequence - window.window_start_ledger, 0), w);
          const effTx = window.tx_count
            + Math.ceil(window.prev_tx_count * (w - elapsed) / w);
          velocityFull = effTx >= policy.max_txs_per_window;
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
    } catch (e) {
      if (isMissingMethod(e)) {
        console.log("SKIP  vault predates approvals (no approval_threshold/get_pending)");
      } else {
        expect("approval check runnable", false, sanitizeErrorText(e));
      }
    }
  }

  const strangerSpend = await spendCheck("stranger spend check",
    () => client.checkSpend({ to: stranger, amountXlm: "0.1" }));
  if (strangerSpend) expect("stranger denied by contract (default-deny allowlist)",
    strangerSpend.ok === false && strangerSpend.denied?.code === "MERCHANT_NOT_ALLOWED",
    strangerSpend.denied ? `#${strangerSpend.denied.errorCode} ${strangerSpend.denied.code}` : "not denied");
}

// Native x402 (__check_auth) evidence: the vault-as-payer vault from
// scripts/deploy-native-x402.sh. Capability-gated on the evidence
// file existing; every check is read-only and keyless. The settle /
// denial txs are verified against Horizon (permanent) and, while RPC
// retention lasts, their typed denial codes are re-decoded from the
// diagnostic events. The bogus-signer probe proves __check_auth is
// live in the deployed wasm today, not just in the historical txs:
// enforce-mode simulation of a transfer carrying an auth entry signed
// by a random (non-agent) key must reach the vault's __check_auth and
// fail ED25519 verification there. A pre-__check_auth wasm instead
// reports a non-existent contract function — that FAILs here, because
// the evidence vault is supposed to run the current code.
{
  let ev = null;
  try {
    ev = readOptionalDemoJson(
      new URL("./native-x402-deployment.json", import.meta.url),
      "demo/native-x402-deployment.json");
    if (ev) validateNativeX402Evidence(ev);
  } catch (e) {
    expect("native x402 evidence file usable", false, sanitizeErrorText(e));
    ev = null;
  }
  if (!ev?.contractId) {
    console.log("\nSKIP  no native x402 evidence file (demo/native-x402-deployment.json)");
  } else {
    console.log(`\nnative-x402 vault  ${explorerContract(ev.contractId)}`);
    // Bound step selection: a present evidence file with no bound
    // successful settle (steps empty, only the simulation-only
    // step, only denials, a settle step with a junk hash/status)
    // FAILs named, as does any unbound recorded step — the bare
    // continue loop this replaces recorded no check then and the
    // run could exit 0 all-PASS with no native settle verified,
    // read a missing txStatus as "expected FAILED", sent junk
    // hashes to Horizon, and died unnamed on a null step.
    const { txSteps, unbound } = nativeX402EvidenceSteps(ev);
    if (!txSteps.some((s) => s.label === "compliant settle"
        && s.txStatus === "SUCCESS")) {
      expect("native x402 evidence records a successful settle", false,
        "demo/native-x402-deployment.json is present but no step is a bound "
        + "successful compliant settle; regenerate it with "
        + "demo/native-x402-demo.js or remove the incomplete file");
    }
    if (unbound.length) {
      expect("native x402 evidence steps are all bound recorded steps", false,
        `${unbound.length} step(s) in demo/native-x402-deployment.json are `
        + "not bound settle/denial/sim-only steps (junk hash, status, "
        + "label or errorCode); fix or regenerate it with "
        + "demo/native-x402-demo.js");
    }
    for (const step of txSteps) {
      const rec = await horizonTxRecord(step.txHash, `native x402 ${step.label} tx`);
      if (rec) {
        expect(`native x402 ${step.label} tx ${step.txStatus} on Horizon`,
          rec.successful === (step.txStatus === "SUCCESS"),
          `ledger ${rec.ledger}`);
      }
      if (step.errorCode != null) {
        // Only NOT_FOUND is retention expiry. The bare catch-all
        // this replaces SKIPped HTTP 500s, JSON-RPC errors and
        // malformed results identically and exited 0 all-PASS
        // with the denial code never re-decoded (probe: all five
        // fault shapes SKIPped, exit 0). A getTransaction fault is
        // a named FAIL, like the fleet RPC faults above; later
        // checks still run.
        try {
          const got = await rpc.getTransaction(step.txHash);
          if (got.status === "NOT_FOUND") {
            console.log(`SKIP  ${step.label} tx beyond RPC retention; denial code #${step.errorCode} not re-decoded`);
          } else if (got.status !== "SUCCESS" && got.status !== "FAILED") {
            expect(`native x402 ${step.label} tx status readable via RPC`, false,
              `status ${got.status ?? "?"}`);
          } else {
            const code = extractContractErrorCode(
              got.diagnosticEventsXdr ?? got.diagnosticEvents, ev.contractId);
            expect(`native x402 ${step.label} code re-decoded from diagnostics`,
              code === step.errorCode, `#${code}`);
          }
        } catch (e) {
          expect(`native x402 ${step.label} code re-decode runnable`, false,
            sanitizeErrorText(e));
        }
      }
    }
    // Third-party facilitator settles (demo/facilitator-evidence.json):
    // each recorded successful settle for THIS vault must be a
    // SUCCESS tx on Horizon. Rejections stay in the evidence file
    // as measured history; only successes are asserted here. Only
    // a genuinely absent file SKIPs: a present file with no bound
    // successful settle for this vault (empty attempts, only
    // rejections/interrupted runs, a success body with no
    // transaction) FAILs named — the bare-continue loop this
    // replaces recorded no check at all then and the run could
    // exit 0 all-PASS with no facilitator settle ever verified.
    let fev = null;
    let fevPresent = false;
    try {
      fev = readOptionalDemoJson(
        new URL("./facilitator-evidence.json", import.meta.url),
        "demo/facilitator-evidence.json");
      if (fev) {
        fevPresent = true;
        validateFacilitatorEvidence(fev, null);
      }
    } catch (e) {
      expect("facilitator evidence file usable", false, sanitizeErrorText(e));
      fev = null;
      fevPresent = true;
    }
    if (!fevPresent) {
      console.log("SKIP  no facilitator evidence file (demo/facilitator-evidence.json)");
    } else if (fev) {
      const settles = facilitatorSettleAttempts(fev, ev.contractId);
      if (!settles.length) {
        expect("facilitator evidence records a successful settle for this vault", false,
          "demo/facilitator-evidence.json is present but no attempt is a bound "
          + "successful facilitator settle for this vault; regenerate it with "
          + "demo/facilitator-demo.js or remove the incomplete file");
      }
      for (const a of settles) {
        const tx = a.settle.body.transaction;
        const rec = await horizonTxRecord(tx, `${a.facilitator} settle tx`);
        if (rec) {
          expect(`facilitator ${a.facilitator} settle tx SUCCESS on Horizon`,
            rec.successful === true, `ledger ${rec.ledger}`);
        }
      }
    }
    // Bogus-signer __check_auth probe (enforce-mode simulation).
    try {
      const latest = await rpc.getLatestLedger();
      const { entry } = buildNativeX402AuthEntry({
        vaultId: ev.contractId, tokenId: ev.token, to: ev.merchant,
        amountStroops: 1000000n, agentKeypair: StellarSdk.Keypair.random(),
        signatureExpirationLedger: latest.sequence + 100,
      });
      const account = await rpc.getAccount(ev.merchant);
      const func = StellarSdk.xdr.HostFunction.hostFunctionTypeInvokeContract(
        new StellarSdk.xdr.InvokeContractArgs({
          contractAddress: StellarSdk.Address.fromString(ev.token).toScAddress(),
          functionName: "transfer",
          args: [
            StellarSdk.Address.fromString(ev.contractId).toScVal(),
            StellarSdk.Address.fromString(ev.merchant).toScVal(),
            StellarSdk.nativeToScVal(1000000n, { type: "i128" }),
          ],
        }));
      const tx = new StellarSdk.TransactionBuilder(account, {
        fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET,
      }).addOperation(StellarSdk.Operation.invokeHostFunction({ func, auth: [entry] }))
        .setTimeout(60).build();
      const sim = await rpc.simulateTransaction(tx, undefined, "enforce");
      if (!demoSimIsError(sim)) {
        // Only a real success shape is "SUCCEEDED": a garbage
        // success ({}, []) is a malformed answer, named as such
        // instead of minting either verdict from it.
        let detail = "simulation SUCCEEDED with a non-agent signature";
        try { demoSimAssertSuccess(sim); }
        catch (e) { detail = sanitizeErrorText(e); }
        expect("bogus-signer native x402 entry rejected by __check_auth", false,
          detail);
      } else {
        let simEvents;
        try { simEvents = sim.events; } catch { simEvents = undefined; }
        const diag = (Array.isArray(simEvents) ? simEvents : []).map((e) => {
          try {
            return JSON.stringify(StellarSdk.xdr.DiagnosticEvent.fromXDR(String(e), "base64"));
          } catch { return ""; }
        }).join("\n");
        if (diag.includes("non-existent contract function")) {
          expect("deployed vault wasm implements __check_auth", false,
            "host reports non-existent contract function (pre-__check_auth wasm)");
        } else {
          expect("bogus-signer native x402 entry rejected inside __check_auth",
            diag.includes("failed ED25519 verification") && diag.includes(ev.contractId),
            "vault __check_auth ran and rejected the non-agent signature");
        }
      }
    } catch (e) {
      // Bare await here crashed with a stack trace (exit 1, fleet
      // section never ran); a probe that cannot run is a named
      // FAIL and the remaining checks still report.
      expect("bogus-signer native x402 probe runnable", false,
        `RPC probe failed: ${sanitizeErrorText(e)}`);
    }
  }
}

// Fleet native x402 evidence (demo/fleet-native-evidence.json, written
// by demo/fleet-native-demo.js): a fleet vault — not only the
// standalone native-x402 vault — settled a native x402 payment as
// payer through a third-party facilitator. Read-only Horizon check
// that the recorded settle tx succeeded, and that the payer is a
// current fleet registry member (a redeployed fleet would make the
// evidence historical, which SKIPs instead of failing).
{
  // Only a genuinely absent file SKIPs. A present-but-broken file
  // already FAILed above; a present file with no bound successful
  // settle (interrupted incremental run: steps empty, only denial
  // sims, facilitator refused) FAILs named — it used to print the
  // no-file SKIP and the run could exit 0 all-PASS with the fleet
  // settle never verified.
  let fev = null;
  let fevPresent = false;
  try {
    fev = readOptionalDemoJson(
      new URL("./fleet-native-evidence.json", import.meta.url),
      "demo/fleet-native-evidence.json");
    if (fev) {
      fevPresent = true;
      validateFleetNativeEvidence(fev);
    }
  } catch (e) {
    expect("fleet native x402 evidence file usable", false, sanitizeErrorText(e));
    fev = null;
    fevPresent = true;
  }
  const settle = fev ? fleetNativeSettleStep(fev) : null;
  if (!fevPresent) {
    console.log("\nSKIP  no fleet native x402 evidence file (demo/fleet-native-evidence.json)");
  } else if (fev && !settle) {
    expect("fleet native x402 evidence records a successful settle", false,
      "demo/fleet-native-evidence.json is present but no step is a bound "
      + "successful facilitator/direct settle for its vault; regenerate it "
      + "with demo/fleet-native-demo.js or remove the incomplete file");
  } else if (!fev) {
    // Present-but-unusable already FAILed named above; no SKIP line.
  } else if (!fleet.some((f) => f.contractId === fev.vault)) {
    console.log(`\nSKIP  fleet native x402 payer ${fev.vault} is no longer in the fleet registry (historical evidence)`);
  } else {
    console.log(`\nfleet native-x402 vault  ${fev.fleetAgent}  ${explorerContract(fev.vault)}`);
    const rec = await horizonTxRecord(settle.txHash, "fleet native x402 settle tx");
    if (rec) {
      expect(`fleet vault native x402 settle (${settle.facilitator ?? settle.label}) tx SUCCESS on Horizon`,
        rec.successful === true, `ledger ${rec.ledger}`);
    }
  }
}

console.log(failures === 0
  ? "\nAll live checks passed: enforcement is on-chain, verified just now."
  : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
