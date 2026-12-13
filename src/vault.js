// Tollgate policy-vault client: the enforcement layer lives on-chain.
// The agent's key can only call `spend`; the contract holds the money and
// checks the owner's policy before any token moves. Denials come back as
// typed error codes — machine-readable, so an agent can self-correct.
import * as StellarSdk from "@stellar/stellar-sdk";

export const SOROBAN_RPC = "https://soroban-testnet.stellar.org";
export const rpc = new StellarSdk.rpc.Server(SOROBAN_RPC);

export const DENY_REASONS = {
  1: { code: "REVOKED", message: "policy revoked by owner", fix: "stop spending; ask the owner for a new vault (agent rotation cannot un-revoke)" },
  2: { code: "PAUSED", message: "policy paused by owner", fix: "wait for the owner to unpause" },
  3: { code: "EXPIRED", message: "policy expired", fix: "ask the owner to extend or replace the policy" },
  4: { code: "NON_POSITIVE_AMOUNT", message: "amount must be positive", fix: "send a positive amount" },
  5: { code: "PER_TX_CAP_EXCEEDED", message: "amount exceeds per-transaction cap", fix: "split the payment or lower the amount" },
  6: { code: "MERCHANT_NOT_ALLOWED", message: "merchant not on allowlist", fix: "pay an allowlisted merchant or ask the owner to add this one" },
  7: { code: "WINDOW_BUDGET_EXCEEDED", message: "rolling window budget exceeded", fix: "wait for the window to roll or spend less" },
  8: { code: "VELOCITY_EXCEEDED", message: "too many payments in this window", fix: "slow down until the window rolls" },
  9: { code: "INSUFFICIENT_VAULT_BALANCE", message: "vault balance too low", fix: "ask the owner to top up the vault" },
  10: { code: "INVALID_POLICY", message: "invalid policy parameters", fix: "check policy limits" },
  11: { code: "ALLOWLIST_EMPTY", message: "allowlist is empty (default-deny)", fix: "ask the owner to allowlist a merchant first" },
  12: { code: "ALLOWLIST_TOO_LARGE", message: "allowlist exceeds the 64-merchant cap", fix: "remove merchants or split agents across vaults (max 64 per vault)" },
  13: { code: "SELF_DEALING", message: "payee is the agent, owner, vault, or token contract (self-dealing)", fix: "pay an independent allowlisted merchant; the agent can never pay itself or the owner" },
  14: { code: "MERCHANT_CAP_EXCEEDED", message: "merchant sub-budget for this window exceeded", fix: "pay a different merchant, spend less, or wait for the window to roll" },
};

/** XLM decimal string/number -> stroops BigInt, rejecting >7 decimals. */
export function toStroops(amount) {
  const s = String(amount);
  if (!/^\d+(\.\d{1,7})?$/.test(s)) {
    throw new Error(`amount ${s} is not a valid XLM amount (max 7 decimals)`);
  }
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
}

export function fromStroops(stroops) {
  const v = BigInt(stroops);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function parseContractError(text) {
  const m = String(text).match(/Error\(Contract, #(\d+)\)/);
  if (!m) return null;
  const n = Number(m[1]);
  return DENY_REASONS[n] ? { errorCode: n, ...DENY_REASONS[n] } : { errorCode: n, code: "UNKNOWN", message: text };
}

async function invoke({ contractId, method, args, signer }) {
  const account = await rpc.getAccount(signer.publicKey());
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    const denied = parseContractError(sim.error);
    if (denied) return { ok: false, denied };
    throw new Error(`simulation failed: ${sim.error}`);
  }
  const prepared = StellarSdk.rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    const denied = parseContractError(JSON.stringify(sent.errorResult ?? sent));
    if (denied) return { ok: false, denied };
    throw new Error(`send failed: ${JSON.stringify(sent).slice(0, 400)}`);
  }
  for (let i = 0; i < 30; i++) {
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") {
      return { ok: true, hash: sent.hash, ledger: got.ledger, returnValue: got.returnValue };
    }
    if (got.status === "FAILED") {
      const denied = parseContractError(JSON.stringify(got.resultXdr ?? got));
      if (denied) return { ok: false, denied, hash: sent.hash };
      throw new Error(`tx failed: ${sent.hash}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`tx not confirmed in time: ${sent.hash}`);
}

const addr = (a) => StellarSdk.Address.fromString(a).toScVal();
const i128 = (v) => StellarSdk.nativeToScVal(BigInt(v), { type: "i128" });

/** Owner rotates the agent key (compromised or routine rotation)
 *  without redeploying or resetting the window budget: the new agent
 *  inherits the old agent's spent/tx counts, and a revoked vault
 *  cannot be resurrected by rotating (#1 REVOKED). Rotating to the
 *  owner, token, or vault is #10 INVALID_POLICY. Returns the same
 *  shape as spend: {ok:true,hash,ledger} or {ok:false,denied:{...}}. */
export async function rotateAgent({ contractId, ownerKeypair, newAgent }) {
  return invoke({
    contractId,
    method: "rotate_agent",
    args: [addr(newAgent)],
    signer: ownerKeypair,
  });
}

/** Owner sets (or clears, capXlm "0") one merchant's rolling-window
 *  sub-budget inside the global window budget: no single merchant can
 *  eat the whole window. Spends already made this window count
 *  against a newly set/lowered cap. Cap on the agent/owner/vault/
 *  token is #13 SELF_DEALING. Same return shape as rotateAgent. */
export async function setMerchantCap({ contractId, ownerKeypair, merchant, capXlm }) {
  return invoke({
    contractId,
    method: "set_merchant_cap",
    args: [addr(merchant), i128(toStroops(capXlm))],
    signer: ownerKeypair,
  });
}

/** Read a merchant's sub-budget cap via simulation (no signing):
 *  {ok:true, capStroops: BigInt, capXlm: string}; 0 = no cap.
 *  Throws on vaults deployed before merchant caps existed (no such
 *  method) — callers indexing old vaults should catch and treat as
 *  no caps. sourceAccount is any funded public key for the sim tx. */
export async function getMerchantCap({ contractId, merchant, sourceAccount }) {
  const account = await rpc.getAccount(sourceAccount);
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(contract.call("get_merchant_cap", addr(merchant)))
    .setTimeout(60)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation failed: ${sim.error}`);
  }
  const capStroops = BigInt(StellarSdk.scValToNative(sim.result.retval));
  return { ok: true, capStroops, capXlm: fromStroops(capStroops) };
}

export class VaultClient {
  constructor({ contractId, agentKeypair }) {
    this.contractId = contractId;
    this.agentKeypair = agentKeypair;
  }

  /** Spend from the vault. Returns {ok:true,hash,ledger} or
   *  {ok:false,denied:{errorCode,code,message,fix}}. Never throws on a
   *  policy denial — denial is a normal, structured answer. */
  async spend({ to, amountXlm }) {
    return invoke({
      contractId: this.contractId,
      method: "spend",
      args: [addr(to), i128(toStroops(amountXlm))],
      signer: this.agentKeypair,
    });
  }

  /** Dry-run via check_spend simulation: same denial shape, no money moves. */
  async checkSpend({ to, amountXlm }) {
    const account = await rpc.getAccount(this.agentKeypair.publicKey());
    const contract = new StellarSdk.Contract(this.contractId);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    })
      .addOperation(contract.call("check_spend", addr(to), i128(toStroops(amountXlm))))
      .setTimeout(60)
      .build();
    const sim = await rpc.simulateTransaction(tx);
    if (StellarSdk.rpc.Api.isSimulationError(sim)) {
      const denied = parseContractError(sim.error);
      if (denied) return { ok: false, denied };
      throw new Error(`simulation failed: ${sim.error}`);
    }
    return { ok: true };
  }
}

export const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const explorerContract = (id) =>
  `https://stellar.expert/explorer/testnet/contract/${id}`;
