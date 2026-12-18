//! Tollgate policy-vault: on-chain spending brakes for AI agents.
//!
//! The vault holds the money. The agent never holds a key that can move
//! funds on its own — it may only call `spend` (small amounts, fully
//! automatic) or `request_spend` (large amounts, queued for the owner's
//! on-chain approval), and the contract checks the owner's policy
//! (per-tx cap, approval threshold, rolling window budget, merchant
//! allowlist, velocity, expiry, revocation) before any token moves.
//! Every denial is a typed, machine-readable error so an agent can
//! self-correct instead of guessing.
//!
//! The vault is also a native x402 payer: it implements
//! `CustomAccountInterface`, so when a facilitator settles an x402
//! exact payment as `transfer(from = vault, to = merchant, amount)`
//! on the policy token, the token's `require_auth` lands in
//! `__check_auth`, which verifies the agent's signature and runs the
//! identical policy + accounting as `spend` before the token moves.
//! See docs/NATIVE-X402.md.
//!
//! Amounts are i128 base units (stroops for XLM: 1 XLM = 10^7).
//! The budget window is measured in ledgers (~5s each), not wall clock,
//! so it is verifiable on-chain and survives restarts by construction.

#![no_std]

use soroban_sdk::address_payload::AddressPayload;
use soroban_sdk::auth::{Context, CustomAccountInterface};
use soroban_sdk::crypto::Hash;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, BytesN,
    Env, TryFromVal, Vec,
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
    /// This merchant's own rolling-window sub-budget is exhausted, even
    /// though the global window budget still has room: one merchant
    /// cannot eat the whole window.
    MerchantCapExceeded = 14,
    /// Amount is above the owner's approval threshold: everything else
    /// about the spend is valid, but a human must approve it first.
    /// The agent's fix is `request_spend`, not a smaller retry loop.
    ApprovalRequired = 15,
    /// No pending approval request with this id (never existed, or
    /// already approved/rejected — ids are never reused).
    PendingNotFound = 16,
    /// The pending request outlived its approval window; it can no
    /// longer be approved (the owner may still reject it to clean up,
    /// and the agent may file a fresh request).
    PendingExpired = 17,
    /// The pending-approval queue is full (MAX_PENDING): storage-abuse
    /// bound. Owner must approve/reject some before new requests.
    ApprovalQueueFull = 18,
    /// Native x402 path only: the authorization being requested is not
    /// exactly one `transfer(from = vault, to, amount)` on the policy
    /// token (wrong contract/function/args, or zero/multiple contexts).
    /// Default-deny: the vault authorizes nothing else, ever — no
    /// allowances, no other assets, no contract deployments.
    UnsupportedAuthContext = 19,
    /// Native x402 path only: the agent is not a plain ed25519 account
    /// (G...), so there is no master key to verify the auth-entry
    /// signature against. Contract-account agents keep using `spend`.
    UnsupportedAgentKey = 20,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    /// Max base units per single spend. Must be > 0.
    pub per_tx_cap: i128,
    /// Human-in-the-loop threshold: spends above this need owner
    /// approval via request_spend/approve_spend. 0 = disabled (every
    /// spend inside the per-tx cap is automatic, the pre-approval
    /// behavior). Above per_tx_cap it simply never triggers.
    pub approval_threshold: i128,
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

/// Per-merchant rolling-window bucket: same weighted two-bucket decay
/// as the global window, anchored to the global window's phase when
/// first recorded. Tracked for every merchant on every successful
/// spend, cap or no cap, so setting/lowering a cap mid-window counts
/// what was already spent — spend-first-set-cap-later cannot bypass it.
/// Buckets survive merchant removal / allowlist replacement / agent
/// rotation (only the cap is cleared), so re-adding a merchant cannot
/// launder its spent sub-budget either.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantWindowState {
    pub window_start_ledger: u32,
    pub spent: i128,
    pub prev_spent: i128,
    /// spent + decayed prev_spent at read time. Only meaningful on the
    /// value returned by `merchant_window_state`; stored value ignored.
    pub effective_spent: i128,
}

/// One queued large spend awaiting the owner's decision. Filing a
/// request reserves nothing: approve_spend re-runs the full policy
/// validation, so a request filed while budget was free cannot spend
/// budget that has since been eaten or a policy that has tightened.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRequest {
    /// Monotonically increasing, never reused (starts at 1).
    pub id: u64,
    pub to: Address,
    pub amount: i128,
    pub requested_ledger: u32,
    /// Last ledger at which approve_spend may still execute it.
    pub expires_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Policy,
    Window,
    Allowlist,
    /// Per-merchant sub-budget cap (i128); absent = no cap. Persistent
    /// storage: caps/buckets must outlive instance TTL bumps on their
    /// own schedule, so each entry bumps its own TTL when written.
    MerchantCap(Address),
    MerchantWindow(Address),
    /// Vec<PendingRequest>, bounded by MAX_PENDING.
    Pending,
    /// Next request id (u64), monotonic across approve/reject.
    NextRequestId,
}

/// Hard cap on allowlist size: `spend` scans the list linearly, so an
/// unbounded list would let a fat-fingered (or hostile) owner config blow
/// up every spend's fees and the instance storage footprint.
pub const MAX_MERCHANTS: u32 = 64;

/// Hard cap on queued approval requests: an agent spamming requests
/// cannot grow instance storage (or the owner's review queue) without
/// bound. 32 is far above a human's plausible review backlog.
pub const MAX_PENDING: u32 = 32;

/// How long a pending request stays approvable, in ledgers (~5s each):
/// ~1 day. Long enough for a human to notice and decide, short enough
/// that a stale request cannot execute against a changed world —
/// approve re-validates anyway, expiry is the second lock.
pub const APPROVAL_WINDOW_LEDGERS: u32 = 17_280;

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

fn load_pending(env: &Env) -> Vec<PendingRequest> {
    env.storage()
        .instance()
        .get(&DataKey::Pending)
        .unwrap_or_else(|| Vec::new(env))
}

fn save_pending(env: &Env, pending: &Vec<PendingRequest>) {
    env.storage().instance().set(&DataKey::Pending, pending);
}

fn bump_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Decayed share of a previous window's total: linear decay across the
/// current window, rounding up (conservative: never under-counts by a
/// stroop). Exact for every i128 prev_spent (divide before multiply:
/// prev/w*remaining <= prev, and the remainder term is < w^2), so an
/// absurd owner-set limit neither panics on overflow nor saturates
/// into a false denial. Shared by the global window and every
/// per-merchant bucket so the two can never drift apart.
fn decayed_prev(
    env: &Env,
    policy: &Policy,
    window_start_ledger: u32,
    prev_spent: i128,
) -> i128 {
    let w = policy.window_ledgers as i128;
    // saturating_sub: window_start > now is unreachable on a monotonic
    // chain, but decay must stay total (full prev counts) if it ever
    // happened, not underflow-panic.
    let elapsed = env
        .ledger()
        .sequence()
        .saturating_sub(window_start_ledger)
        .min(policy.window_ledgers) as i128;
    let remaining = w - elapsed;
    // ceil(prev_spent * remaining / w), prev_spent >= 0 by construction
    // (only validated positive amounts are ever recorded).
    let whole = prev_spent / w * remaining;
    let rem = prev_spent % w;
    whole + (rem * remaining + w - 1) / w
}

/// Roll one weighted two-bucket window to the current ledger, returning
/// (window_start, spent, prev_spent, effective_spent). The previous
/// fixed window decays linearly across the current one, so spending
/// the full limit at the end of one window does not restore a full
/// limit one ledger later — the classic fixed-window boundary
/// double-spend. Anchor and totals are on-chain state, so a restart
/// cannot reset the budget either.
fn rolled_amounts(
    env: &Env,
    policy: &Policy,
    mut window_start_ledger: u32,
    mut spent: i128,
    mut prev_spent: i128,
) -> (u32, i128, i128, i128) {
    let now = env.ledger().sequence();
    let w = policy.window_ledgers;
    if now >= window_start_ledger.saturating_add(w.saturating_mul(2)) {
        window_start_ledger = now;
        spent = 0;
        prev_spent = 0;
    } else if now >= window_start_ledger.saturating_add(w) {
        window_start_ledger = window_start_ledger.saturating_add(w);
        prev_spent = spent;
        spent = 0;
    }
    let effective =
        spent.saturating_add(decayed_prev(env, policy, window_start_ledger, prev_spent));
    (window_start_ledger, spent, prev_spent, effective)
}

/// Normalize the global window to the current ledger.
fn rolled_window(env: &Env, policy: &Policy, mut window: WindowState) -> WindowState {
    let now = env.ledger().sequence();
    let w = policy.window_ledgers;
    if now >= window.window_start_ledger.saturating_add(w.saturating_mul(2)) {
        window.tx_count = 0;
        window.prev_tx_count = 0;
    } else if now >= window.window_start_ledger.saturating_add(w) {
        window.prev_tx_count = window.tx_count;
        window.tx_count = 0;
    }
    let (start, spent, prev_spent, effective) = rolled_amounts(
        env,
        policy,
        window.window_start_ledger,
        window.spent,
        window.prev_spent,
    );
    window.window_start_ledger = start;
    window.spent = spent;
    window.prev_spent = prev_spent;
    window.effective_spent = effective;
    window
}

fn load_merchant_cap(env: &Env, merchant: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::MerchantCap(merchant.clone()))
        .unwrap_or(0)
}

/// Clear a merchant's cap (bucket deliberately retained). No-op when
/// no cap was set.
fn clear_merchant_cap(env: &Env, merchant: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::MerchantCap(merchant.clone()));
}

fn bump_persistent_ttl(env: &Env, key: &DataKey) {
    // Persistent entries have their own TTL, separate from the
    // instance: bump the entry itself (only called when it exists).
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// This merchant's bucket rolled to now. A merchant with no bucket yet
/// anchors to the global window's phase, so all buckets decay in step.
fn rolled_merchant_window(
    env: &Env,
    policy: &Policy,
    merchant: &Address,
    global_window_start: u32,
) -> MerchantWindowState {
    let stored = env
        .storage()
        .persistent()
        .get::<_, MerchantWindowState>(&DataKey::MerchantWindow(merchant.clone()))
        .unwrap_or(MerchantWindowState {
            window_start_ledger: global_window_start,
            spent: 0,
            prev_spent: 0,
            effective_spent: 0,
        });
    let (start, spent, prev_spent, effective) = rolled_amounts(
        env,
        policy,
        stored.window_start_ledger,
        stored.spent,
        stored.prev_spent,
    );
    MerchantWindowState {
        window_start_ledger: start,
        spent,
        prev_spent,
        effective_spent: effective,
    }
}

fn effective_tx_count(env: &Env, policy: &Policy, window: &WindowState) -> u32 {
    let w = policy.window_ledgers as u64;
    let elapsed = env
        .ledger()
        .sequence()
        .saturating_sub(window.window_start_ledger)
        .min(policy.window_ledgers) as u64;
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
/// never drift from enforcement. Returns the normalized global window
/// and this merchant's rolled bucket on success (spend records into
/// both; check_spend discards them).
fn validate(
    env: &Env,
    policy: &Policy,
    to: &Address,
    amount: i128,
    enforce_approval: bool,
    check_balance: bool,
) -> Result<(WindowState, MerchantWindowState), Error> {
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
    // Per-merchant sub-budget, after the global window and before
    // velocity: one merchant cannot eat the whole window budget. The
    // bucket counts every successful spend to this merchant, including
    // spends made before the cap was set or lowered.
    let merchant_window =
        rolled_merchant_window(env, policy, to, window.window_start_ledger);
    let merchant_cap = load_merchant_cap(env, to);
    if merchant_cap > 0 {
        match merchant_window.effective_spent.checked_add(amount) {
            Some(total) if total <= merchant_cap => {}
            _ => return Err(Error::MerchantCapExceeded),
        }
    }
    if policy.max_txs_per_window != 0
        && effective_tx_count(env, policy, &window) >= policy.max_txs_per_window
    {
        return Err(Error::VelocityExceeded);
    }
    // Balance check last-but-one. Skipped only on the __check_auth
    // path (check_balance = false): there the token contract is
    // already on the call stack, so calling balance() would be
    // forbidden contract re-entry — and it is unnecessary, because
    // the token's own transfer enforces the balance atomically and
    // rolls the auth-path recording back if it cannot pay. The
    // native path therefore never returns #9; check_spend still does.
    if check_balance
        && token::Client::new(env, &policy.token).balance(&env.current_contract_address()) < amount
    {
        return Err(Error::InsufficientVaultBalance);
    }
    // Approval threshold LAST, on purpose: #15 must mean "this spend is
    // valid in every other respect, a human just has to say yes" — so
    // the agent files request_spend instead of discovering a stranger
    // merchant / eaten budget only after the owner approves. The
    // request/approve paths pass enforce_approval = false (they ARE
    // the approval path) but run every other check identically.
    if enforce_approval && policy.approval_threshold > 0 && amount > policy.approval_threshold {
        return Err(Error::ApprovalRequired);
    }
    Ok((window, merchant_window))
}

/// Record a validated spend into both windows (no token movement).
/// Shared by `spend`, `approve_spend`, and the native x402
/// `__check_auth` path — where the token contract itself moves the
/// money after auth returns — so every path is accounted identically:
/// window, merchant bucket, and velocity all count it. If anything
/// later in the transaction fails, the whole transaction (including
/// this recording) rolls back atomically.
fn record_spend(
    env: &Env,
    to: &Address,
    amount: i128,
    mut window: WindowState,
    mut merchant_window: MerchantWindowState,
    emit_spend_event: bool,
) {
    window.spent += amount;
    // Saturating: tx_count is not bounded by a validated limit when
    // max_txs_per_window = 0; panic after u32::MAX spends would brick
    // spending until the window rolls (velocity checks still deny
    // correctly against the saturated count when a cap is set).
    window.tx_count = window.tx_count.saturating_add(1);
    env.storage().instance().set(&DataKey::Window, &window);
    // Record into the merchant bucket whether or not a cap is set
    // right now: a cap set/lowered later this window must count
    // this spend, not start from zero.
    merchant_window.spent += amount;
    let bucket_key = DataKey::MerchantWindow(to.clone());
    env.storage()
        .persistent()
        .set(&bucket_key, &merchant_window);
    bump_persistent_ttl(env, &bucket_key);
    let cap_key = DataKey::MerchantCap(to.clone());
    if env.storage().persistent().has(&cap_key) {
        bump_persistent_ttl(env, &cap_key);
    }
    // The native x402 `__check_auth` path must NOT emit this event:
    // the exact scheme allows only the token's `transfer` event in
    // the simulation, and both hosted facilitators tested
    // (Coinbase, OpenZeppelin; 2026-12-18) reject any other contract
    // event with `invalid_exact_stellar_payload_event_not_transfer`.
    // Indexers recover native-x402 spends from the transfer event
    // itself (see src/indexer.js); direct `spend`/`approve_spend`
    // keep the richer event.
    if emit_spend_event {
        env.events().publish(
            (symbol_short!("spend"), to.clone()),
            (amount, window.spent, env.ledger().sequence()),
        );
    }
}

/// Record, then move the token. State updates before the transfer;
/// the chain serializes calls.
fn execute_spend(
    env: &Env,
    policy: &Policy,
    to: &Address,
    amount: i128,
    window: WindowState,
    merchant_window: MerchantWindowState,
) {
    record_spend(env, to, amount, window, merchant_window, true);
    token::Client::new(env, &policy.token).transfer(
        &env.current_contract_address(),
        to,
        &amount,
    );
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
        approval_threshold: i128,
    ) -> Result<(), Error> {
        // The named owner must authorize the vault's creation: without
        // this anyone could deploy a vault naming a victim as owner
        // (agent = attacker) and phish a deposit into it, and indexers
        // could not trust that a vault's owner ever consented to it.
        // The legitimate flow is unaffected (deployer == owner, whose
        // source-account auth is implicit; a third-party deployer needs
        // the owner's co-signature, which is the point).
        owner.require_auth();
        if per_tx_cap <= 0
            || window_limit < per_tx_cap
            || window_ledgers == 0
            || approval_threshold < 0
        {
            return Err(Error::InvalidPolicy);
        }
        // Identity collapse breaks the model: owner == agent makes the
        // spender its own policy author; owner/agent == token or ==
        // this vault bricks auth semantics and the self-dealing guard's
        // assumptions. All four must be distinct (same rule rotate_agent
        // already applies to the incoming agent).
        let vault = env.current_contract_address();
        if owner == agent || owner == token || agent == token
            || owner == vault || agent == vault || token == vault
        {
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
            approval_threshold,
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
        save_pending(&env, &Vec::new(&env));
        env.storage().instance().set(&DataKey::NextRequestId, &1u64);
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
        // Merchants dropped by the replacement lose their cap (a stale
        // cap must not silently re-apply if they are re-added later);
        // their spent bucket is retained, so re-adding + re-capping
        // still counts what they already took this window.
        for m in load_allowlist(&env).iter() {
            if !deduped.contains(&m) {
                clear_merchant_cap(&env, &m);
            }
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

    /// Remove a merchant and clear its sub-budget cap. The spent
    /// bucket is deliberately retained: remove + re-add + re-cap must
    /// not launder what the merchant already took this window.
    pub fn remove_merchant(env: Env, merchant: Address) {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        clear_merchant_cap(&env, &merchant);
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
        approval_threshold: i128,
    ) -> Result<(), Error> {
        let mut policy = load_policy(&env);
        policy.owner.require_auth();
        if per_tx_cap <= 0 || window_limit < per_tx_cap || approval_threshold < 0 {
            return Err(Error::InvalidPolicy);
        }
        if expires_ledger != 0 && expires_ledger <= env.ledger().sequence() {
            return Err(Error::InvalidPolicy);
        }
        policy.per_tx_cap = per_tx_cap;
        policy.window_limit = window_limit;
        policy.max_txs_per_window = max_txs_per_window;
        policy.expires_ledger = expires_ledger;
        policy.approval_threshold = approval_threshold;
        save_policy(&env, &policy);
        env.events().publish(
            (symbol_short!("limits"),),
            (
                per_tx_cap,
                window_limit,
                max_txs_per_window,
                expires_ledger,
                approval_threshold,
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
    /// vault stays revoked: rotation is not an un-revoke. Pending
    /// approval requests survive rotation (the owner still decides;
    /// approve re-validates, so a request paying the new agent is
    /// caught as self-dealing at execution time).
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
        // A cap set while the new agent was a merchant must not linger
        // on the agent address (bucket retained, as with removal).
        clear_merchant_cap(&env, &new_agent);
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
        let (window, merchant_window) = validate(&env, &policy, &to, amount, true, true)?;
        execute_spend(&env, &policy, &to, amount, window, merchant_window);
        bump_ttl(&env);
        Ok(())
    }

    /// File a large spend for owner approval. Agent only. Runs the
    /// full validation except the approval threshold itself, so an
    /// unqualified request (stranger, self-dealing, over per-tx cap,
    /// window/merchant-cap/velocity/balance, paused/revoked/expired)
    /// is denied on the spot with the same typed code `spend` would
    /// return and never enters the queue. A qualified request is
    /// queued (id returned, `requested` event) but reserves nothing:
    /// approve_spend re-validates against the world at decision time.
    /// Amounts at/below the threshold may also be requested (owner
    /// review on demand); the queue is capped at MAX_PENDING (#18).
    pub fn request_spend(env: Env, to: Address, amount: i128) -> Result<u64, Error> {
        let policy = load_policy(&env);
        policy.agent.require_auth();
        validate(&env, &policy, &to, amount, false, true)?;
        // Prune expired requests first: without this, 32 stale entries
        // would wedge the queue forever (#18) until the owner rejects
        // each one by hand — a compromised agent could DoS approvals.
        let now0 = env.ledger().sequence();
        let mut pending = Vec::new(&env);
        for r in load_pending(&env).iter() {
            if r.expires_ledger >= now0 {
                pending.push_back(r);
            }
        }
        if pending.len() >= MAX_PENDING {
            return Err(Error::ApprovalQueueFull);
        }
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextRequestId)
            .unwrap_or(1);
        env.storage()
            .instance()
            .set(&DataKey::NextRequestId, &(id + 1));
        let now = env.ledger().sequence();
        let expires_ledger = now.saturating_add(APPROVAL_WINDOW_LEDGERS);
        pending.push_back(PendingRequest {
            id,
            to: to.clone(),
            amount,
            requested_ledger: now,
            expires_ledger,
        });
        save_pending(&env, &pending);
        env.events().publish(
            (symbol_short!("requested"), to),
            (id, amount, expires_ledger, now),
        );
        bump_ttl(&env);
        Ok(id)
    }

    /// Owner approves a pending request: re-runs the FULL validation
    /// (except the threshold — this is the approval) against current
    /// policy/budget, so tightening limits, removing the merchant,
    /// pausing, revoking, rotating the agent onto the payee, or other
    /// spends eating the window/merchant budget after the request was
    /// filed all deny execution with the usual typed code. On any
    /// denial the request stays queued (retryable until it expires;
    /// a failed tx could not delete it anyway). On success the spend
    /// executes and is accounted exactly like an automatic spend
    /// (`spend` event), the request is removed, and an `approved`
    /// event records the human decision. Expired requests deny #17,
    /// unknown ids #16, a revoked vault #1 before anything else.
    pub fn approve_spend(env: Env, id: u64) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        if policy.revoked {
            return Err(Error::Revoked);
        }
        let pending = load_pending(&env);
        let req = pending
            .iter()
            .find(|r| r.id == id)
            .ok_or(Error::PendingNotFound)?;
        let now = env.ledger().sequence();
        if now > req.expires_ledger {
            return Err(Error::PendingExpired);
        }
        let (window, merchant_window) =
            validate(&env, &policy, &req.to, req.amount, false, true)?;
        let mut next = Vec::new(&env);
        for r in pending.iter() {
            if r.id != id {
                next.push_back(r);
            }
        }
        save_pending(&env, &next);
        execute_spend(&env, &policy, &req.to, req.amount, window, merchant_window);
        env.events().publish(
            (symbol_short!("approved"), req.to.clone()),
            (id, req.amount, now),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// Owner rejects a pending request: removed, `rejected` event, no
    /// money moves. Allowed while paused/revoked/expired — rejecting
    /// is cleanup and can never move funds, so it stays available
    /// exactly when the queue most needs clearing. Unknown id: #16.
    pub fn reject_spend(env: Env, id: u64) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        let pending = load_pending(&env);
        let req = pending
            .iter()
            .find(|r| r.id == id)
            .ok_or(Error::PendingNotFound)?;
        let mut next = Vec::new(&env);
        for r in pending.iter() {
            if r.id != id {
                next.push_back(r);
            }
        }
        save_pending(&env, &next);
        env.events().publish(
            (symbol_short!("rejected"), req.to.clone()),
            (id, req.amount, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// The owner's review queue, oldest first.
    pub fn get_pending(env: Env) -> Vec<PendingRequest> {
        load_pending(&env)
    }

    /// One pending request by id, if it is still queued.
    pub fn get_pending_request(env: Env, id: u64) -> Option<PendingRequest> {
        load_pending(&env).iter().find(|r| r.id == id)
    }

    /// Set (or clear, cap = 0) one merchant's rolling-window
    /// sub-budget: the most that single merchant may take per window,
    /// inside the global window budget. Spends already made this
    /// window count against a newly set/lowered cap. Setting a cap on
    /// the agent, owner, vault, or token is SelfDealing; a negative
    /// cap is InvalidPolicy. The merchant need not be allowlisted yet
    /// (pre-configuring a cap before adding them is fine).
    pub fn set_merchant_cap(env: Env, merchant: Address, cap: i128) -> Result<(), Error> {
        let policy = load_policy(&env);
        policy.owner.require_auth();
        if is_self_dealing(&env, &policy, &merchant) {
            return Err(Error::SelfDealing);
        }
        if cap < 0 {
            return Err(Error::InvalidPolicy);
        }
        if cap == 0 {
            clear_merchant_cap(&env, &merchant);
        } else {
            let key = DataKey::MerchantCap(merchant.clone());
            env.storage().persistent().set(&key, &cap);
            bump_persistent_ttl(&env, &key);
        }
        env.events().publish(
            (symbol_short!("m_cap"), merchant),
            (cap, env.ledger().sequence()),
        );
        bump_ttl(&env);
        Ok(())
    }

    /// The merchant's sub-budget cap; 0 = no cap (global window only).
    pub fn get_merchant_cap(env: Env, merchant: Address) -> i128 {
        load_merchant_cap(&env, &merchant)
    }

    /// The merchant's bucket rolled to now, for dashboards/agents:
    /// effective_spent is what counts against the cap right now.
    pub fn merchant_window_state(env: Env, merchant: Address) -> MerchantWindowState {
        let policy = load_policy(&env);
        let global = rolled_window(&env, &policy, load_window(&env));
        rolled_merchant_window(&env, &policy, &merchant, global.window_start_ledger)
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
        validate(&env, &policy, &to, amount, true, true).map(|_| ())
    }
}

/// Native x402 payer: the vault as a Soroban custom account.
///
/// An x402 exact payment on Stellar is a Soroban authorization entry
/// for one SEP-41 `transfer(from = payer, to = payTo, amount)`. With
/// `from = vault`, settlement (by any facilitator, or the merchant
/// itself) calls the token contract, whose `require_auth(vault)`
/// lands here. This is the same policy gate as `spend`, enforced in
/// the authorization layer: there is no way to settle a transfer out
/// of the vault that skips it, and no backend executor is involved.
///
/// Signature: the agent's ed25519 signature (BytesN<64>) over the
/// host-computed signature payload, verified against the agent
/// account's master key. That assumes the agent is a plain G account
/// whose master key is its signer (true for Tollgate-generated agent
/// keys); a contract-account agent denies #20 and keeps using
/// `spend`. A bad signature panics in `ed25519_verify` — the standard
/// custom-account auth failure, not a typed denial.
///
/// Contexts: exactly one, a `transfer` on the policy token out of
/// this vault. Every other shape denies #19 (default-deny; checking
/// `len() == 1` first means no extra context can slip past
/// unexamined). Policy validation is `validate` with the approval
/// threshold enforced, identical to `spend` except the balance check
/// (see `validate`: token re-entry is forbidden from auth, and the
/// transfer itself enforces balance atomically). A native payment
/// above the threshold denies #15 and must queue via `request_spend`
/// instead — an auth entry cannot wait for a human.
///
/// Accounting: the spend is recorded here, before the token moves.
/// Simulation (facilitator `/verify`) discards the recording;
/// settlement executes it for real, and a later failure anywhere in
/// the transaction rolls the recording back with everything else.
/// Replay is the host's nonce/expiration on the auth entry.
#[contractimpl]
impl CustomAccountInterface for PolicyVault {
    type Signature = BytesN<64>;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: BytesN<64>,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        let policy = load_policy(&env);
        if auth_contexts.len() != 1 {
            return Err(Error::UnsupportedAuthContext);
        }
        let context = match auth_contexts.get(0).unwrap() {
            Context::Contract(c) => c,
            _ => return Err(Error::UnsupportedAuthContext),
        };
        if context.contract != policy.token
            || context.fn_name != symbol_short!("transfer")
            || context.args.len() != 3
        {
            return Err(Error::UnsupportedAuthContext);
        }
        let from = Address::try_from_val(&env, &context.args.get(0).unwrap())
            .map_err(|_| Error::UnsupportedAuthContext)?;
        let to = Address::try_from_val(&env, &context.args.get(1).unwrap())
            .map_err(|_| Error::UnsupportedAuthContext)?;
        let amount = i128::try_from_val(&env, &context.args.get(2).unwrap())
            .map_err(|_| Error::UnsupportedAuthContext)?;
        if from != env.current_contract_address() {
            return Err(Error::UnsupportedAuthContext);
        }
        let agent_pubkey = match policy.agent.to_payload() {
            Some(AddressPayload::AccountIdPublicKeyEd25519(key)) => key,
            _ => return Err(Error::UnsupportedAgentKey),
        };
        env.crypto()
            .ed25519_verify(&agent_pubkey, &signature_payload.into(), &signature);
        let (window, merchant_window) = validate(&env, &policy, &to, amount, true, false)?;
        // No `spend` event here: facilitators reject non-transfer
        // events under the exact scheme (see record_spend).
        record_spend(&env, &to, amount, window, merchant_window, false);
        bump_ttl(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;
