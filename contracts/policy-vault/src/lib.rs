//! Tollgate policy-vault: on-chain spending brakes for AI agents.
//!
//! The vault holds the money. The agent never holds a key that can move
//! funds on its own — it may only call `spend`, and the contract checks
//! the owner's policy (per-tx cap, rolling window budget, merchant
//! allowlist, velocity, expiry, revocation) before any token moves.
//! Every denial is a typed, machine-readable error so an agent can
//! self-correct instead of guessing.
//!
//! Amounts are i128 base units (stroops for XLM: 1 XLM = 10^7).
//! The budget window is measured in ledgers (~5s each), not wall clock,
//! so it is verifiable on-chain and survives restarts by construction.

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, Vec,
};

/// Typed denial reasons. The numeric code is stable API: agents and
/// dashboards map it to a human sentence, contracts never parse strings.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Revoked = 1,
    Paused = 2,
    Expired = 3,
    NonPositiveAmount = 4,
    PerTxCapExceeded = 5,
    MerchantNotAllowed = 6,
    WindowBudgetExceeded = 7,
    VelocityExceeded = 8,
    InsufficientVaultBalance = 9,
    InvalidPolicy = 10,
    AllowlistEmpty = 11,
    AllowlistTooLarge = 12,
    /// Payee is the agent, owner, vault itself, or token contract:
    /// self-dealing that would cash the agent out past the brakes.
    SelfDealing = 13,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    /// Max base units per single spend. Must be > 0.
    pub per_tx_cap: i128,
    /// Max base units per rolling window. Must be >= per_tx_cap.
    pub window_limit: i128,
    /// Window length in ledgers (a day is ~17_280). Must be > 0.
    pub window_ledgers: u32,
    /// Max successful spends per window; 0 = unlimited.
    pub max_txs_per_window: u32,
    /// Ledger after which spends are denied; 0 = never expires.
    pub expires_ledger: u32,
    pub revoked: bool,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WindowState {
    pub window_start_ledger: u32,
    /// Spent in the current fixed window.
    pub spent: i128,
    /// Spent in the previous fixed window; decays linearly to zero
    /// across the current window (weighted rolling window).
    pub prev_spent: i128,
    pub tx_count: u32,
    pub prev_tx_count: u32,
    /// spent + decayed prev_spent at read time. Only meaningful on the
    /// value returned by `window_state`; stored value is ignored.
    pub effective_spent: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Policy,
    Window,
    Allowlist,
}

/// Hard cap on allowlist size: `spend` scans the list linearly, so an
/// unbounded list would let a fat-fingered (or hostile) owner config blow
/// up every spend's fees and the instance storage footprint.
pub const MAX_MERCHANTS: u32 = 64;

const TTL_THRESHOLD: u32 = 17_280; // ~1 day
const TTL_EXTEND_TO: u32 = 518_400; // ~30 days

fn load_policy(env: &Env) -> Policy {
    env.storage().instance().get(&DataKey::Policy).unwrap()
}

fn save_policy(env: &Env, policy: &Policy) {
    env.storage().instance().set(&DataKey::Policy, policy);
}

fn load_window(env: &Env) -> WindowState {
    env.storage()
        .instance()
        .get(&DataKey::Window)
        .unwrap_or(WindowState {
            window_start_ledger: env.ledger().sequence(),
            spent: 0,
            prev_spent: 0,
            tx_count: 0,
            prev_tx_count: 0,
            effective_spent: 0,
        })
}

fn load_allowlist(env: &Env) -> Vec<Address> {
    env.storage()
        .instance()
        .get(&DataKey::Allowlist)
        .unwrap_or_else(|| Vec::new(env))
}

fn bump_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Normalize the window to the current ledger. The budget is a weighted
/// rolling window (two-bucket): the previous fixed window's spend decays
/// linearly across the current one, so spending the full limit at the end
/// of one window does not restore a full limit one ledger later — the
/// classic fixed-window boundary double-spend. Anchor and totals are
/// on-chain state, so a restart cannot reset the budget either.
fn rolled_window(env: &Env, policy: &Policy, mut window: WindowState) -> WindowState {
    let now = env.ledger().sequence();
    let w = policy.window_ledgers;
    if now >= window.window_start_ledger.saturating_add(w.saturating_mul(2)) {
        window.window_start_ledger = now;
        window.spent = 0;
        window.prev_spent = 0;
        window.tx_count = 0;
        window.prev_tx_count = 0;
    } else if now >= window.window_start_ledger.saturating_add(w) {
        window.window_start_ledger = window.window_start_ledger.saturating_add(w);
        window.prev_spent = window.spent;
        window.prev_tx_count = window.tx_count;
        window.spent = 0;
        window.tx_count = 0;
    }
    window.effective_spent = effective_spent(env, policy, &window);
    window
}

/// Current-window spend plus the not-yet-decayed share of the previous
/// window. The previous share rounds up (conservative: never under-counts
/// by a stroop). Overflow saturates to i128::MAX, which denies.
fn effective_spent(env: &Env, policy: &Policy, window: &WindowState) -> i128 {
    let w = policy.window_ledgers as i128;
    let elapsed = (env.ledger().sequence() - window.window_start_ledger).min(policy.window_ledgers) as i128;
    let remaining = w - elapsed;
    let decayed_prev = match window.prev_spent.checked_mul(remaining) {
        Some(n) => (n + w - 1) / w,
        None => i128::MAX,
    };
    window.spent.saturating_add(decayed_prev)
}

fn effective_tx_count(env: &Env, policy: &Policy, window: &WindowState) -> u32 {
    let w = policy.window_ledgers as u64;
    let elapsed = (env.ledger().sequence() - window.window_start_ledger).min(policy.window_ledgers) as u64;
    let remaining = w - elapsed;
    let decayed_prev = (window.prev_tx_count as u64 * remaining + w - 1) / w;
    window.tx_count.saturating_add(decayed_prev as u32)
}

/// Addresses a spend may never pay: the agent (cash-out to itself),
/// the owner (agent draining back / collusion loop), the vault itself
/// (funds vanish into its own balance accounting), and the token
/// contract. Checked in `validate` and at allowlist-write time, so the
/// guard holds even if the owner fat-fingers the allowlist.
fn is_self_dealing(env: &Env, policy: &Policy, to: &Address) -> bool {
    *to == policy.agent
        || *to == policy.owner
        || *to == policy.token
        || *to == env.current_contract_address()
}

/// Shared policy check for `spend` and `check_spend`, so the dry-run can
/// never drift from enforcement. Returns the normalized window on success.
fn validate(env: &Env, policy: &Policy, to: &Address, amount: i128) -> Result<WindowState, Error> {
    if policy.revoked {
        return Err(Error::Revoked);
    }
    if policy.paused {
        return Err(Error::Paused);
    }
    let now = env.ledger().sequence();
    if policy.expires_ledger != 0 && now > policy.expires_ledger {
        return Err(Error::Expired);
    }
    if amount <= 0 {
        return Err(Error::NonPositiveAmount);
    }
    if amount > policy.per_tx_cap {
        return Err(Error::PerTxCapExceeded);
    }
    // Self-dealing before the allowlist check: even a (legacy or
    // fat-fingered) allowlist containing the agent cannot cash it out.
    if is_self_dealing(env, policy, to) {
        return Err(Error::SelfDealing);
    }
    let allowlist = load_allowlist(env);
    if allowlist.is_empty() {
        return Err(Error::AllowlistEmpty);
    }
    if !allowlist.contains(to) {
        return Err(Error::MerchantNotAllowed);
    }
    let window = rolled_window(env, policy, load_window(env));
    // checked: an absurd owner-set limit must deny, never wrap or panic.
    match window.effective_spent.checked_add(amount) {
        Some(total) if total <= policy.window_limit => {}
        _ => return Err(Error::WindowBudgetExceeded),
    }
    if policy.max_txs_per_window != 0
        && effective_tx_count(env, policy, &window) >= policy.max_txs_per_window
    {
        return Err(Error::VelocityExceeded);
    }
    if token::Client::new(env, &policy.token).balance(&env.current_contract_address()) < amount {
        return Err(Error::InsufficientVaultBalance);
    }
    Ok(window)
}

#[contract]
pub struct PolicyVault;

#[contractimpl]
impl PolicyVault {
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_tx_cap: i128,
        window_limit: i128,
        window_ledgers: u32,
        max_txs_per_window: u32,
        expires_ledger: u32,
    ) -> Result<(), Error> {
        if per_tx_cap <= 0 || window_limit < per_tx_cap || window_ledgers == 0 {
            return Err(Error::InvalidPolicy);
        }
        // Owner == agent collapses the whole model: the spender would
        // also be the policy author / withdrawer.
        if owner == agent {
            return Err(Error::InvalidPolicy);
        }
        // Deploying an already-expired vault is a config error: reject it
        // at construction instead of silently bricking every spend.
        if expires_ledger != 0 && expires_ledger <= env.ledger().sequence() {
            return Err(Error::InvalidPolicy);
        }
        let policy = Policy {
            owner,
            agent,
            token,
            per_tx_cap,
            window_limit,
            window_ledgers,
            max_txs_per_window,
            expires_ledger,
            revoked: false,
            paused: false,
        };
        save_policy(&env, &policy);
        env.storage().instance().set(
            &DataKey::Window,
            &WindowState {
                window_start_ledger: env.ledger().sequence(),
                spent: 0,
                prev_spent: 0,
                tx_count: 0,
                prev_tx_count: 0,
                effective_spent: 0,
            },
        );
        // Default-deny: an empty allowlist allows nobody. The owner must
        // explicitly add merchants before the agent can spend anything.
        env.storage()
            .instance()
            .set(&DataKey::Allowlist, &Vec::<Address>::new(&env));
        bump_ttl(&env);
        Ok(())
    }

    /// Owner funds the vault. The agent cannot deposit or withdraw.
    pub fn deposit(env: Env, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        if amount <= 0 {
            return Err(Error::NonPositiveAmount);
        }
        token::Client::new(&env, &policy.token).transfer(
            &policy.owner,
            &env.current_contract_address(),
            &amount,
        );
        env.events().publish(
            (symbol_short!("deposit"),),
            (amount, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// Owner takes money back at any time, revoked or not.
    pub fn withdraw(env: Env, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        if amount <= 0 {
            return Err(Error::NonPositiveAmount);
        }
        let client = token::Client::new(&env, &policy.token);
        if client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientVaultBalance);
        }
        client.transfer(&env.current_contract_address(), &policy.owner, &amount);
        env.events().publish(
            (symbol_short!("withdraw"),),
            (amount, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// Replace the allowlist. Duplicates are dropped; more than
    /// MAX_MERCHANTS unique merchants is rejected (AllowlistTooLarge)
    /// and the previous list stays in place. Listing the agent, owner,
    /// vault, or token is rejected (SelfDealing), list unchanged.
    pub fn set_allowlist(env: Env, merchants: Vec<Address>) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        let mut deduped = Vec::new(&env);
        for m in merchants.iter() {
            // Whole-list rejection: a self-dealing entry anywhere
            // leaves the previous allowlist untouched.
            if is_self_dealing(&env, &policy, &m) {
                return Err(Error::SelfDealing);
            }
            if !deduped.contains(&m) {
                deduped.push_back(m);
            }
        }
        if deduped.len() > MAX_MERCHANTS {
            return Err(Error::AllowlistTooLarge);
        }
        let count = deduped.len();
        env.storage().instance().set(&DataKey::Allowlist, &deduped);
        env.events().publish(
            (symbol_short!("allowlist"),),
            (count, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// Add one merchant. Re-adding an existing merchant is a no-op Ok
    /// even when full; a new merchant past MAX_MERCHANTS is rejected.
    pub fn add_merchant(env: Env, merchant: Address) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        if is_self_dealing(&env, &policy, &merchant) {
            return Err(Error::SelfDealing);
        }
        let mut list = load_allowlist(&env);
        if !list.contains(&merchant) {
            if list.len() >= MAX_MERCHANTS {
                return Err(Error::AllowlistTooLarge);
            }
            list.push_back(merchant.clone());
            env.storage().instance().set(&DataKey::Allowlist, &list);
        }
        env.events().publish(
            (symbol_short!("m_added"), merchant),
            (list.len(), env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    pub fn remove_merchant(env: Env, merchant: Address) {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        let list = load_allowlist(&env);
        let mut next = Vec::new(&env);
        for m in list.iter() {
            if m != merchant {
                next.push_back(m);
            }
        }
        let count = next.len();
        env.storage().instance().set(&DataKey::Allowlist, &next);
        env.events().publish(
            (symbol_short!("m_removed"), merchant),
            (count, env.ledger().sequence()),
        );
        bump_ttl(&env);
    }

    /// Tighten (or loosen) limits without redeploying. Owner only.
    pub fn update_limits(
        env: Env,
        per_tx_cap: i128,
        window_limit: i128,
        max_txs_per_window: u32,
        expires_ledger: u32,
    ) -> Result<(), Error> {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        if per_tx_cap <= 0 || window_limit < per_tx_cap {
            return Err(Error::InvalidPolicy);
        }
        if expires_ledger != 0 && expires_ledger <= env.ledger().sequence() {
            return Err(Error::InvalidPolicy);
        }
        policy.per_tx_cap = per_tx_cap;
        policy.window_limit = window_limit;
        policy.max_txs_per_window = max_txs_per_window;
        policy.expires_ledger = expires_ledger;
        save_policy(&env, &policy);
        env.events().publish(
            (symbol_short!("limits"),),
            (
                per_tx_cap,
                window_limit,
                max_txs_per_window,
                expires_ledger,
                env.ledger().sequence(),
            ),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// Rotate the agent key: owner can replace a compromised (or
    /// routinely rotated) agent without redeploying the vault or
    /// resetting the budget. The window state (spent / tx_count /
    /// prev buckets) and the paused flag are deliberately untouched —
    /// rotation must not launder the old agent's spent budget, so the
    /// new agent inherits exactly what the old one left. If the new
    /// agent was allowlisted as a merchant it is removed, preserving
    /// the invariant that the allowlist never contains the agent.
    /// Rotating to the owner, token, or vault itself is InvalidPolicy
    /// (same code as owner == agent at construction), and a revoked
    /// vault stays revoked: rotation is not an un-revoke.
    pub fn rotate_agent(env: Env, new_agent: Address) -> Result<(), Error> {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        if policy.revoked {
            return Err(Error::Revoked);
        }
        if new_agent == policy.owner
            || new_agent == policy.token
            || new_agent == env.current_contract_address()
        {
            return Err(Error::InvalidPolicy);
        }
        let old_agent = policy.agent.clone();
        policy.agent = new_agent.clone();
        save_policy(&env, &policy);
        // Keep "allowlist never contains the agent" after rotation.
        let list = load_allowlist(&env);
        if list.contains(&new_agent) {
            let mut next = Vec::new(&env);
            for m in list.iter() {
                if m != new_agent {
                    next.push_back(m);
                }
            }
            env.storage().instance().set(&DataKey::Allowlist, &next);
        }
        env.events().publish(
            (symbol_short!("agent_rot"), new_agent),
            (old_agent, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// One-way kill switch. There is deliberately no un-revoke, and
    /// rotate_agent cannot resurrect a revoked vault either: rotate a
    /// compromised agent key before revoking, or deploy a fresh vault.
    pub fn revoke(env: Env) {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        policy.revoked = true;
        save_policy(&env, &policy);
        env.events()
            .publish((symbol_short!("revoked"),), env.ledger().sequence());
        bump_ttl(&env);
    }

    pub fn pause(env: Env) {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        policy.paused = true;
        save_policy(&env, &policy);
        env.events()
            .publish((symbol_short!("paused"),), env.ledger().sequence());
        bump_ttl(&env);
    }

    pub fn unpause(env: Env) {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        policy.paused = false;
        save_policy(&env, &policy);
        env.events()
            .publish((symbol_short!("unpaused"),), env.ledger().sequence());
        bump_ttl(&env);
    }

    /// The only way money leaves the vault to a merchant. Checks run in a
    /// fixed order and the first failure is the returned denial reason.
    /// State is updated before the transfer, and the chain serializes
    /// calls, so parallel spends cannot both pass against stale totals.
    pub fn spend(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.agent.require_auth();
        let mut window = validate(&env, &policy, &to, amount)?;

        window.spent += amount;
        window.tx_count += 1;
        env.storage().instance().set(&DataKey::Window, &window);

        token::Client::new(&env, &policy.token).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        env.events().publish(
            (symbol_short!("spend"), to.clone()),
            (amount, window.spent, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    pub fn get_policy(env: Env) -> Policy {
        load_policy(&env)
    }

    pub fn get_allowlist(env: Env) -> Vec<Address> {
        load_allowlist(&env)
    }

    /// Current window after applying a roll, for dashboards/agents.
    pub fn window_state(env: Env) -> WindowState {
        let policy = load_policy(&env);
        rolled_window(&env, &policy, load_window(&env))
    }

    pub fn vault_balance(env: Env) -> i128 {
        let policy = load_policy(&env);
        token::Client::new(&env, &policy.token).balance(&env.current_contract_address())
    }

    /// Dry-run a spend without moving money: Ok(()) means it would pass.
    /// Agents call this (simulation) to get the exact denial reason first.
    pub fn check_spend(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        validate(&env, &policy, &to, amount).map(|_| ())
    }
}

#[cfg(test)]
mod test;
