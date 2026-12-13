// Tollgate policy engine — pure, deterministic, fully testable.
// A policy is what a human owner grants an AI agent: how much it may
// spend, to whom, how fast, and until when. Every payment is checked
// BEFORE anything is signed; a denial never touches the network.
export function createPolicy({ id, owner, agent, asset = "XLM", dailyBudget, perTxCap, allowlist = [], expiresAt = null, velocityPerHour = null }) {
  if (!id || !owner || !agent) throw new Error("policy needs id, owner, agent");
  if (owner === agent) throw new Error("owner and agent must differ: the spender cannot also be the policy owner (self-dealing)");
  if (!(dailyBudget > 0) || !(perTxCap > 0)) throw new Error("budgets must be positive");
  if (perTxCap > dailyBudget) throw new Error("perTxCap cannot exceed dailyBudget");
  return { id, owner, agent, asset, dailyBudget, perTxCap, allowlist, expiresAt, velocityPerHour, revoked: false, createdAt: new Date().toISOString() };
}
const dayKey = (d) => d.toISOString().slice(0, 10);
// spends: [{policyId, to, amount, at(ISO), txHash?}]
export function evaluate(policy, spends, { to, amount }, now = new Date()) {
  const deny = (reason) => ({ allowed: false, reason });
  if (policy.revoked) return deny("policy revoked by owner");
  if (policy.expiresAt && now > new Date(policy.expiresAt)) return deny("policy expired");
  if (!(amount > 0)) return deny("amount must be positive");
  if (amount > policy.perTxCap) return deny(`amount ${amount} exceeds per-transaction cap ${policy.perTxCap}`);
  // Self-dealing guard (contract error #13): the agent can never pay
  // itself or the owner, even if the allowlist somehow contains them.
  if (to === policy.agent) return deny("self-dealing: agent cannot pay itself");
  if (to === policy.owner) return deny("self-dealing: agent cannot pay the owner");
  // Default-deny, same as the on-chain vault: empty allowlist = nobody.
  if (!policy.allowlist.length) return deny("allowlist is empty (default-deny)");
  if (!policy.allowlist.includes(to)) return deny(`merchant ${to} not on allowlist`);
  const mine = spends.filter((s) => s.policyId === policy.id);
  const today = mine.filter((s) => dayKey(new Date(s.at)) === dayKey(now)).reduce((a, s) => a + s.amount, 0);
  if (today + amount > policy.dailyBudget) return deny(`daily budget exceeded: spent ${today} + ${amount} > ${policy.dailyBudget}`);
  if (policy.velocityPerHour) {
    const hourAgo = now - 3600e3;
    const recent = mine.filter((s) => new Date(s.at) > hourAgo).length;
    if (recent >= policy.velocityPerHour) return deny(`velocity limit: ${recent} payments in the last hour`);
  }
  return { allowed: true, spentToday: today, remainingToday: policy.dailyBudget - today - amount };
}
export function revoke(policy) { return { ...policy, revoked: true }; }
