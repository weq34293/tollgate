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
    pub spent: i128,
    pub tx_count: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Policy,
    Window,
    Allowlist,
}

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
            tx_count: 0,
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

/// Roll the window forward if it has fully elapsed. Fixed windows anchored
/// at the first spend after a roll: simple, predictable, and the anchor is
/// on-chain state, so a restart cannot reset the budget.
fn rolled_window(env: &Env, policy: &Policy, mut window: WindowState) -> WindowState {
    let now = env.ledger().sequence();
    if now >= window.window_start_ledger.saturating_add(policy.window_ledgers) {
        window.window_start_ledger = now;
        window.spent = 0;
        window.tx_count = 0;
    }
    window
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
                tx_count: 0,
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
        bump_ttl(&env);
        Ok(())
    }

    pub fn set_allowlist(env: Env, merchants: Vec<Address>) {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        env.storage().instance().set(&DataKey::Allowlist, &merchants);
        bump_ttl(&env);
    }

    pub fn add_merchant(env: Env, merchant: Address) {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        let mut list = load_allowlist(&env);
        if !list.contains(&merchant) {
            list.push_back(merchant);
            env.storage().instance().set(&DataKey::Allowlist, &list);
        }
        bump_ttl(&env);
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
        env.storage().instance().set(&DataKey::Allowlist, &next);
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
        policy.per_tx_cap = per_tx_cap;
        policy.window_limit = window_limit;
        policy.max_txs_per_window = max_txs_per_window;
        policy.expires_ledger = expires_ledger;
        save_policy(&env, &policy);
        bump_ttl(&env);
        Ok(())
    }

    /// One-way kill switch. There is deliberately no un-revoke: a
    /// compromised agent gets a fresh vault, not a second chance.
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
        bump_ttl(&env);
    }

    pub fn unpause(env: Env) {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        policy.paused = false;
        save_policy(&env, &policy);
        bump_ttl(&env);
    }

    /// The only way money leaves the vault to a merchant. Checks run in a
    /// fixed order and the first failure is the returned denial reason.
    /// State is updated before the transfer, and the chain serializes
    /// calls, so parallel spends cannot both pass against stale totals.
    pub fn spend(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.agent.require_auth();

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
        let allowlist = load_allowlist(&env);
        if allowlist.is_empty() {
            return Err(Error::AllowlistEmpty);
        }
        if !allowlist.contains(&to) {
            return Err(Error::MerchantNotAllowed);
        }

        let mut window = rolled_window(&env, &policy, load_window(&env));
        if window.spent + amount > policy.window_limit {
            return Err(Error::WindowBudgetExceeded);
        }
        if policy.max_txs_per_window != 0 && window.tx_count >= policy.max_txs_per_window {
            return Err(Error::VelocityExceeded);
        }

        let client = token::Client::new(&env, &policy.token);
        if client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientVaultBalance);
        }

        window.spent += amount;
        window.tx_count += 1;
        env.storage().instance().set(&DataKey::Window, &window);

        client.transfer(&env.current_contract_address(), &to, &amount);
        env.events().publish(
            (symbol_short!("spend"), to.clone()),
            (amount, window.spent, now),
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
        let allowlist = load_allowlist(&env);
        if allowlist.is_empty() {
            return Err(Error::AllowlistEmpty);
        }
        if !allowlist.contains(&to) {
            return Err(Error::MerchantNotAllowed);
        }
        let window = rolled_window(&env, &policy, load_window(&env));
        if window.spent + amount > policy.window_limit {
            return Err(Error::WindowBudgetExceeded);
        }
        if policy.max_txs_per_window != 0 && window.tx_count >= policy.max_txs_per_window {
            return Err(Error::VelocityExceeded);
        }
        if token::Client::new(&env, &policy.token).balance(&env.current_contract_address()) < amount
        {
            return Err(Error::InsufficientVaultBalance);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test;
