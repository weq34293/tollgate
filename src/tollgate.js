import { evaluate } from "./policy.js";
import { payXLM, explorerTx } from "./stellar.js";
// The guard: policy check first, signature only if allowed.
export class Tollgate {
  constructor({ policy, agentKeypair, spends = [] }) {
    this.policy = policy; this.agentKeypair = agentKeypair; this.spends = spends;
  }
  async pay({ to, amount, note = "" }) {
    const verdict = evaluate(this.policy, this.spends, { to, amount });
    if (!verdict.allowed) return { ok: false, denied: verdict.reason };
    const { hash, ledger } = await payXLM({ fromKeypair: this.agentKeypair, to, amount, memo: `tollgate:${this.policy.id}` });
    const spend = { policyId: this.policy.id, to, amount, note, at: new Date().toISOString(), txHash: hash, ledger };
    this.spends.push(spend);
    return { ok: true, spend, explorer: explorerTx(hash), remainingToday: verdict.remainingToday };
  }
}
