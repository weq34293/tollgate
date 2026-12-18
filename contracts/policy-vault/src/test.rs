extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, Val, Vec,
};

const XLM: i128 = 10_000_000; // stroops

struct Fixture {
    env: Env,
    vault: PolicyVaultClient<'static>,
    vault_id: Address,
    token: TokenClient<'static>,
    token_id: Address,
    owner: Address,
    agent: Address,
    merchant: Address,
    stranger: Address,
}

/// per_tx_cap 2 XLM, window 5 XLM / 100 ledgers, max 3 txs, no expiry.
fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let token = TokenClient::new(&env, &sac.address());
    StellarAssetClient::new(&env, &sac.address()).mint(&owner, &(100 * XLM));

    let vault_id = env.register(
        PolicyVault,
        (
            owner.clone(),
            agent.clone(),
            sac.address(),
            2 * XLM,
            5 * XLM,
            100u32,
            3u32,
            0u32,
            0i128, // approval threshold disabled: legacy auto-spend
        ),
    );
    let vault = PolicyVaultClient::new(&env, &vault_id);
    vault.deposit(&(20 * XLM));
    vault.add_merchant(&merchant);

    Fixture {
        env,
        vault,
        vault_id,
        token,
        token_id: sac.address(),
        owner,
        agent,
        merchant,
        stranger,
    }
}

#[test]
fn spend_within_policy_moves_money_and_counts_window() {
    let f = setup();
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(f.token.balance(&f.merchant), XLM);
    assert_eq!(f.vault.vault_balance(), 19 * XLM);
    let w = f.vault.window_state();
    assert_eq!(w.spent, XLM);
    assert_eq!(w.tx_count, 1);
}

#[test]
fn exactly_at_cap_and_window_limit_passes_one_stroop_over_fails() {
    let f = setup();
    f.vault.spend(&f.merchant, &(2 * XLM)); // = per_tx_cap
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &XLM); // window total = 5 XLM exactly
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::WindowBudgetExceeded))
    );
}

#[test]
fn over_per_tx_cap_denied() {
    let f = setup();
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(2 * XLM + 1)),
        Err(Ok(Error::PerTxCapExceeded))
    );
    assert_eq!(f.token.balance(&f.merchant), 0);
}

#[test]
fn stranger_merchant_denied() {
    let f = setup();
    assert_eq!(
        f.vault.try_spend(&f.stranger, &XLM),
        Err(Ok(Error::MerchantNotAllowed))
    );
}

#[test]
fn empty_allowlist_denies_everyone() {
    let f = setup();
    f.vault.set_allowlist(&Vec::new(&f.env));
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::AllowlistEmpty))
    );
}

#[test]
fn velocity_limit_denied_after_max_txs() {
    let f = setup();
    for _ in 0..3 {
        f.vault.spend(&f.merchant, &(XLM / 10));
    }
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM / 10)),
        Err(Ok(Error::VelocityExceeded))
    );
}

#[test]
fn window_roll_decays_previous_spend_instead_of_resetting() {
    let f = setup();
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &XLM);
    // One ledger into the next window the full 5 XLM still counts
    // (weighted rolling window): no boundary double-spend.
    f.env.ledger().with_mut(|l| l.sequence_number += 100);
    assert_eq!(f.vault.window_state().effective_spent, 5 * XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::WindowBudgetExceeded))
    );
    // Halfway through, half of the previous window has decayed:
    // effective 2.5 XLM, so 2 XLM passes and 0.6 XLM more does not.
    f.env.ledger().with_mut(|l| l.sequence_number += 50);
    assert_eq!(f.vault.window_state().effective_spent, 5 * XLM / 2);
    f.vault.spend(&f.merchant, &(2 * XLM));
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM * 3 / 5)),
        Err(Ok(Error::WindowBudgetExceeded))
    );
    // Two full windows later everything has decayed.
    f.env.ledger().with_mut(|l| l.sequence_number += 200);
    assert_eq!(f.vault.window_state().effective_spent, 0);
    f.vault.spend(&f.merchant, &(2 * XLM));
}

#[test]
fn velocity_also_decays_across_the_boundary() {
    let f = setup();
    for _ in 0..3 {
        f.vault.spend(&f.merchant, &(XLM / 10));
    }
    f.env.ledger().with_mut(|l| l.sequence_number += 100);
    // Previous window's 3 txs still count in full at the boundary.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM / 10)),
        Err(Ok(Error::VelocityExceeded))
    );
    // At 2/3 through, decayed prev count is ceil(3 * 1/3) = 1 < 3.
    f.env.ledger().with_mut(|l| l.sequence_number += 67);
    f.vault.spend(&f.merchant, &(XLM / 10));
}

#[test]
fn check_spend_mirrors_boundary_denial() {
    let f = setup();
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &XLM);
    f.env.ledger().with_mut(|l| l.sequence_number += 100);
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &1),
        Err(Ok(Error::WindowBudgetExceeded))
    );
}

#[test]
fn sequential_spends_cannot_both_pass_against_stale_total() {
    // On-chain calls serialize; the second spend sees the first one's
    // updated window total. This is the concurrency double-spend fix.
    let f = setup();
    f.vault.spend(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(2 * XLM));
    // A parallel JS check would have approved another 2 XLM (4+2 > 5).
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::WindowBudgetExceeded))
    );
}

#[test]
fn revoke_blocks_spend_forever_but_owner_can_withdraw() {
    let f = setup();
    f.vault.revoke();
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::Revoked))
    );
    let before = f.token.balance(&f.owner);
    f.vault.withdraw(&(20 * XLM));
    assert_eq!(f.token.balance(&f.owner), before + 20 * XLM);
    assert_eq!(f.vault.vault_balance(), 0);
}

#[test]
fn pause_and_unpause() {
    let f = setup();
    f.vault.pause();
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::Paused))
    );
    f.vault.unpause();
    f.vault.spend(&f.merchant, &XLM);
}

#[test]
fn expiry_denied_after_ledger() {
    let f = setup();
    f.vault
        .update_limits(&(2 * XLM), &(5 * XLM), &3, &1_050, &0);
    f.vault.spend(&f.merchant, &XLM);
    f.env.ledger().with_mut(|l| l.sequence_number = 1_051);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::Expired))
    );
}

#[test]
fn non_positive_amount_denied() {
    let f = setup();
    assert_eq!(
        f.vault.try_spend(&f.merchant, &0),
        Err(Ok(Error::NonPositiveAmount))
    );
    assert_eq!(
        f.vault.try_spend(&f.merchant, &-5),
        Err(Ok(Error::NonPositiveAmount))
    );
}

#[test]
fn spend_beyond_vault_balance_denied() {
    let f = setup();
    f.vault.withdraw(&(19 * XLM)); // leave 1 XLM
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::InsufficientVaultBalance))
    );
}

#[test]
fn check_spend_mirrors_spend_denials_without_moving_money() {
    let f = setup();
    assert_eq!(f.vault.check_spend(&f.merchant, &XLM), ());
    assert_eq!(
        f.vault.try_check_spend(&f.stranger, &XLM),
        Err(Ok(Error::MerchantNotAllowed))
    );
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &(3 * XLM)),
        Err(Ok(Error::PerTxCapExceeded))
    );
    assert_eq!(f.token.balance(&f.merchant), 0);
    assert_eq!(f.vault.window_state().spent, 0);
}

#[test]
fn remove_merchant_takes_effect_immediately() {
    let f = setup();
    f.vault.spend(&f.merchant, &XLM);
    f.vault.remove_merchant(&f.merchant);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::AllowlistEmpty))
    );
}

#[test]
fn invalid_policy_rejected_at_construction() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    // window_limit < per_tx_cap must not deploy. register() panics on
    // constructor error in testutils, so assert via catch_unwind.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PolicyVault,
            (owner, agent, sac.address(), 5 * XLM, 2 * XLM, 100u32, 3u32, 0u32, 0i128),
        )
    }));
    assert!(result.is_err());
}

fn merchants(env: &Env, n: u32) -> Vec<Address> {
    let mut list = Vec::new(env);
    for _ in 0..n {
        list.push_back(Address::generate(env));
    }
    list
}

#[test]
fn allowlist_cap_64_enforced_with_dedup() {
    let f = setup(); // starts with 1 merchant
    // Exactly 64 unique merchants is fine.
    let full = merchants(&f.env, MAX_MERCHANTS);
    f.vault.set_allowlist(&full);
    assert_eq!(f.vault.get_allowlist().len(), MAX_MERCHANTS);
    // A 65th new merchant via add_merchant is rejected...
    let extra = Address::generate(&f.env);
    assert_eq!(
        f.vault.try_add_merchant(&extra),
        Err(Ok(Error::AllowlistTooLarge))
    );
    // ...but re-adding an existing one is a no-op Ok even when full.
    f.vault.add_merchant(&full.get(0).unwrap());
    assert_eq!(f.vault.get_allowlist().len(), MAX_MERCHANTS);
    // set_allowlist with 65 unique is rejected and keeps the old list.
    let mut over = full.clone();
    over.push_back(extra);
    assert_eq!(
        f.vault.try_set_allowlist(&over),
        Err(Ok(Error::AllowlistTooLarge))
    );
    assert_eq!(f.vault.get_allowlist().len(), MAX_MERCHANTS);
    // Duplicates don't count against the cap: 100 copies of one
    // merchant dedupe to 1.
    let mut dupes = Vec::new(&f.env);
    for _ in 0..100 {
        dupes.push_back(f.merchant.clone());
    }
    f.vault.set_allowlist(&dupes);
    assert_eq!(f.vault.get_allowlist().len(), 1);
    // 64 unique + duplicates of them still fits.
    let mut with_dupes = full.clone();
    with_dupes.push_back(full.get(0).unwrap());
    with_dupes.push_back(full.get(1).unwrap());
    f.vault.set_allowlist(&with_dupes);
    assert_eq!(f.vault.get_allowlist().len(), MAX_MERCHANTS);
}

#[test]
fn expires_ledger_in_past_rejected_at_construction_and_update() {
    let f = setup(); // ledger 1_000
    // update_limits: expiry at or before the current ledger is invalid,
    // 0 (never) and future ledgers are fine.
    assert_eq!(
        f.vault.try_update_limits(&(2 * XLM), &(5 * XLM), &3, &1_000, &0),
        Err(Ok(Error::InvalidPolicy))
    );
    assert_eq!(
        f.vault.try_update_limits(&(2 * XLM), &(5 * XLM), &3, &999, &0),
        Err(Ok(Error::InvalidPolicy))
    );
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &1_001, &0);
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &0);
    // Constructor: same rule (register panics on constructor error).
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PolicyVault,
            (
                owner.clone(),
                agent.clone(),
                sac.address(),
                2 * XLM,
                5 * XLM,
                100u32,
                3u32,
                1_000u32, // == current ledger: already dead on arrival
                0i128,
            ),
        )
    }));
    assert!(result.is_err());
    // A future expiry deploys fine.
    env.register(
        PolicyVault,
        (owner, agent, sac.address(), 2 * XLM, 5 * XLM, 100u32, 3u32, 1_001u32, 0i128),
    );
}

/// Assert the last invocation emitted exactly one vault event with the
/// given topics/data (token transfer events are filtered out).
fn assert_vault_event(f: &Fixture, topics: Vec<Val>, data: Val) {
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.vault_id),
        vec![&f.env, (f.vault_id.clone(), topics, data)]
    );
}

#[test]
fn owner_actions_emit_audit_events() {
    let f = setup(); // ledger 1_000, 1 merchant, 20 XLM deposited
    f.vault.deposit(&XLM);
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("deposit").into_val(&f.env)],
        (XLM, 1_000u32).into_val(&f.env),
    );
    f.vault.withdraw(&XLM);
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("withdraw").into_val(&f.env)],
        (XLM, 1_000u32).into_val(&f.env),
    );
    f.vault.pause();
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("paused").into_val(&f.env)],
        1_000u32.into_val(&f.env),
    );
    f.vault.unpause();
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("unpaused").into_val(&f.env)],
        1_000u32.into_val(&f.env),
    );
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &2_000, &0);
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("limits").into_val(&f.env)],
        (2 * XLM, 5 * XLM, 3u32, 2_000u32, 0i128, 1_000u32).into_val(&f.env),
    );
    let second = Address::generate(&f.env);
    f.vault.add_merchant(&second);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("m_added").into_val(&f.env),
            second.clone().into_val(&f.env),
        ],
        (2u32, 1_000u32).into_val(&f.env),
    );
    f.vault.remove_merchant(&second);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("m_removed").into_val(&f.env),
            second.into_val(&f.env),
        ],
        (1u32, 1_000u32).into_val(&f.env),
    );
    let mut list = Vec::new(&f.env);
    list.push_back(f.merchant.clone());
    list.push_back(f.stranger.clone());
    f.vault.set_allowlist(&list);
    assert_vault_event(
        &f,
        vec![&f.env, symbol_short!("allowlist").into_val(&f.env)],
        (2u32, 1_000u32).into_val(&f.env),
    );
}

#[test]
fn constructor_rejects_owner_equal_agent() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    // register() panics on constructor error in testutils.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PolicyVault,
            (
                owner.clone(),
                owner, // agent == owner: spender is policy author
                sac.address(),
                2 * XLM,
                5 * XLM,
                100u32,
                3u32,
                0u32,
                0i128,
            ),
        )
    }));
    assert!(result.is_err());
}

#[test]
fn allowlist_rejects_self_dealing_addresses_and_keeps_old_list() {
    let f = setup(); // allowlist = [merchant]
    for bad in [&f.agent, &f.owner, &f.vault_id, &f.token_id] {
        // set_allowlist: whole list rejected, old list unchanged,
        // even when the bad entry hides among good merchants.
        let mut list = Vec::new(&f.env);
        list.push_back(f.merchant.clone());
        list.push_back(bad.clone());
        assert_eq!(
            f.vault.try_set_allowlist(&list),
            Err(Ok(Error::SelfDealing))
        );
        assert_eq!(f.vault.get_allowlist().len(), 1);
        assert_eq!(f.vault.get_allowlist().get(0).unwrap(), f.merchant);
        // add_merchant: same rejection, list unchanged.
        assert_eq!(
            f.vault.try_add_merchant(bad),
            Err(Ok(Error::SelfDealing))
        );
        assert_eq!(f.vault.get_allowlist().len(), 1);
    }
    // A normal merchant still adds fine afterwards.
    f.vault.add_merchant(&f.stranger);
    assert_eq!(f.vault.get_allowlist().len(), 2);
}

#[test]
fn spend_and_check_spend_to_self_dealing_addresses_denied() {
    let f = setup();
    // The allowlist layer above makes it impossible to list these
    // addresses, so validate() is exercised directly: paying any of
    // them must return SelfDealing (#13), not MerchantNotAllowed
    // (#6) — proving the guard runs before the allowlist check and
    // would hold even against a legacy/fat-fingered allowlist.
    for bad in [&f.agent, &f.owner, &f.vault_id, &f.token_id] {
        assert_eq!(
            f.vault.try_spend(bad, &XLM),
            Err(Ok(Error::SelfDealing))
        );
        assert_eq!(
            f.vault.try_check_spend(bad, &XLM),
            Err(Ok(Error::SelfDealing))
        );
    }
    assert_eq!(f.token.balance(&f.agent), 0);
    assert_eq!(f.vault.vault_balance(), 20 * XLM);
    // Order: over-cap still wins over self-dealing (cap checked first).
    assert_eq!(
        f.vault.try_spend(&f.agent, &(2 * XLM + 1)),
        Err(Ok(Error::PerTxCapExceeded))
    );
    // Normal merchant spend unaffected.
    f.vault.spend(&f.merchant, &XLM);
}

#[test]
fn rotate_agent_new_agent_spends_and_inherits_window_spent() {
    let f = setup(); // ledger 1_000, per-tx 2 XLM, window 5 XLM
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(f.vault.window_state().spent, XLM);
    let new_agent = Address::generate(&f.env);
    f.vault.rotate_agent(&new_agent);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("agent_rot").into_val(&f.env),
            new_agent.clone().into_val(&f.env),
        ],
        (f.agent.clone(), 1_000u32).into_val(&f.env),
    );
    assert_eq!(f.vault.get_policy().agent, new_agent);
    // Rotation does not reset the budget: the old agent's 1 XLM stays
    // counted, so after the new agent spends 1 XLM the window is 2.
    // (mock_all_auths cannot prove the old key is rejected; that is
    // verified on testnet, not faked here.)
    assert_eq!(f.vault.window_state().spent, XLM);
    assert_eq!(f.vault.window_state().tx_count, 1);
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(f.vault.window_state().spent, 2 * XLM);
    assert_eq!(f.vault.window_state().tx_count, 2);
    assert_eq!(f.token.balance(&f.merchant), 2 * XLM);
}

#[test]
fn rotate_agent_to_owner_token_or_vault_rejected_and_revoked_stays_revoked() {
    let f = setup();
    for bad in [&f.owner, &f.token_id, &f.vault_id] {
        assert_eq!(
            f.vault.try_rotate_agent(bad),
            Err(Ok(Error::InvalidPolicy))
        );
        assert_eq!(f.vault.get_policy().agent, f.agent);
    }
    // Paused state is untouched by a successful rotation.
    f.vault.pause();
    let new_agent = Address::generate(&f.env);
    f.vault.rotate_agent(&new_agent);
    assert!(f.vault.get_policy().paused);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::Paused))
    );
    f.vault.unpause();
    // Rotation cannot resurrect a revoked vault.
    f.vault.revoke();
    let another = Address::generate(&f.env);
    assert_eq!(
        f.vault.try_rotate_agent(&another),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(f.vault.get_policy().agent, new_agent);
    assert!(f.vault.get_policy().revoked);
}

#[test]
fn rotate_agent_removes_new_agent_from_allowlist() {
    let f = setup(); // allowlist = [merchant]
    let new_agent = Address::generate(&f.env);
    f.vault.add_merchant(&new_agent);
    assert_eq!(f.vault.get_allowlist().len(), 2);
    f.vault.rotate_agent(&new_agent);
    // New agent auto-removed; the real merchant stays.
    assert_eq!(f.vault.get_allowlist().len(), 1);
    assert_eq!(f.vault.get_allowlist().get(0).unwrap(), f.merchant);
    // Paying the (new) agent is self-dealing, not a merchant spend.
    assert_eq!(
        f.vault.try_spend(&new_agent, &XLM),
        Err(Ok(Error::SelfDealing))
    );
    assert_eq!(
        f.vault.try_check_spend(&new_agent, &XLM),
        Err(Ok(Error::SelfDealing))
    );
    // Normal merchant spend unaffected.
    f.vault.spend(&f.merchant, &XLM);
}

#[test]
fn merchant_cap_denies_one_merchant_while_global_budget_has_room() {
    let f = setup(); // per-tx 2, global window 5 XLM, merchant allowlisted
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), 0); // no cap by default
    f.vault.set_merchant_cap(&f.merchant, &XLM);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("m_cap").into_val(&f.env),
            f.merchant.clone().into_val(&f.env),
        ],
        (XLM, 1_000u32).into_val(&f.env),
    );
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), XLM);
    f.vault.spend(&f.merchant, &XLM); // exactly at the sub-budget: passes
    // One stroop more: merchant cap denies (#14) even though the
    // global window (1 XLM of 5) has plenty of room.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    // The sub-budget is per-merchant: another merchant still spends.
    f.vault.add_merchant(&f.stranger);
    f.vault.spend(&f.stranger, &(2 * XLM));
    // Order: once the global window is full, #7 wins over #14.
    f.vault.spend(&f.stranger, &(2 * XLM)); // global total now 5 XLM
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::WindowBudgetExceeded))
    );
}

#[test]
fn merchant_cap_set_mid_window_counts_already_spent() {
    let f = setup();
    // Spend first with no cap at all: the bucket still records it.
    f.vault.spend(&f.merchant, &(3 * XLM / 2));
    assert_eq!(f.vault.merchant_window_state(&f.merchant).effective_spent, 3 * XLM / 2);
    // Setting the cap afterwards cannot be bypassed by the earlier
    // spend: 1.5 already taken of a 2 XLM sub-budget.
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(3 * XLM / 5)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    f.vault.spend(&f.merchant, &(XLM / 2)); // lands exactly on the cap
    // Lowering the cap below what is already spent denies immediately.
    f.vault.set_merchant_cap(&f.merchant, &XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
}

#[test]
fn merchant_cap_zero_clears_the_sub_budget() {
    let f = setup();
    f.vault.set_merchant_cap(&f.merchant, &XLM);
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    f.vault.set_merchant_cap(&f.merchant, &0);
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), 0);
    // Global window still applies, but the merchant cap no longer does.
    f.vault.spend(&f.merchant, &(2 * XLM));
    assert_eq!(f.vault.window_state().spent, 3 * XLM);
}

#[test]
fn remove_and_readd_merchant_clears_cap_but_keeps_spent_bucket() {
    let f = setup();
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(3 * XLM / 2));
    f.vault.remove_merchant(&f.merchant);
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), 0); // cap cleared
    f.vault.add_merchant(&f.merchant);
    // Uncapped spend after re-adding still records into the old bucket.
    f.vault.spend(&f.merchant, &(2 * XLM / 5)); // bucket now 1.9 XLM
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    // Remove/re-add did not launder the 1.9 XLM already taken.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM / 5)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    f.vault.spend(&f.merchant, &(XLM / 10)); // exactly to the cap: passes
}

#[test]
fn set_allowlist_removal_clears_cap_but_keeps_spent_bucket() {
    let f = setup();
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(3 * XLM / 2));
    // Replace the list without the merchant: cap cleared...
    let mut list = Vec::new(&f.env);
    list.push_back(f.stranger.clone());
    f.vault.set_allowlist(&list);
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), 0);
    // ...but the bucket survives, so re-adding + re-capping still
    // counts the 1.5 XLM taken before removal.
    let mut back = Vec::new(&f.env);
    back.push_back(f.merchant.clone());
    f.vault.set_allowlist(&back);
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(3 * XLM / 5)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    f.vault.spend(&f.merchant, &(XLM / 2));
}

#[test]
fn set_merchant_cap_rejects_self_dealing_and_negative() {
    let f = setup();
    for bad in [&f.agent, &f.owner, &f.vault_id, &f.token_id] {
        assert_eq!(
            f.vault.try_set_merchant_cap(bad, &XLM),
            Err(Ok(Error::SelfDealing))
        );
        // Even clearing (cap = 0) a self-dealing address is rejected:
        // such a cap can never legitimately exist.
        assert_eq!(
            f.vault.try_set_merchant_cap(bad, &0),
            Err(Ok(Error::SelfDealing))
        );
        assert_eq!(f.vault.get_merchant_cap(bad), 0);
    }
    assert_eq!(
        f.vault.try_set_merchant_cap(&f.merchant, &-1),
        Err(Ok(Error::InvalidPolicy))
    );
    assert_eq!(f.vault.get_merchant_cap(&f.merchant), 0);
    // A cap may be pre-configured before the merchant is allowlisted.
    f.vault.set_merchant_cap(&f.stranger, &XLM);
    assert_eq!(f.vault.get_merchant_cap(&f.stranger), XLM);
}

#[test]
fn merchant_bucket_decays_with_the_rolling_window() {
    let f = setup(); // window 100 ledgers
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    f.vault.spend(&f.merchant, &(2 * XLM));
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    // At the boundary the previous window still counts in full: no
    // sub-budget reset one ledger later.
    f.env.ledger().with_mut(|l| l.sequence_number += 100);
    assert_eq!(f.vault.merchant_window_state(&f.merchant).effective_spent, 2 * XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    // Halfway through, half has decayed: 1 XLM of quota is back.
    f.env.ledger().with_mut(|l| l.sequence_number += 50);
    assert_eq!(f.vault.merchant_window_state(&f.merchant).effective_spent, XLM);
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &1),
        Err(Ok(Error::MerchantCapExceeded))
    );
    // Two full windows later the bucket has fully decayed.
    f.env.ledger().with_mut(|l| l.sequence_number += 200);
    assert_eq!(f.vault.merchant_window_state(&f.merchant).effective_spent, 0);
    f.vault.spend(&f.merchant, &(2 * XLM));
}

#[test]
fn merchant_cap_checked_before_velocity_and_check_spend_mirrors() {
    let f = setup(); // max 3 txs per window
    for _ in 0..3 {
        f.vault.spend(&f.merchant, &(XLM / 10));
    }
    f.vault.set_merchant_cap(&f.merchant, &(3 * XLM / 10));
    // Both merchant cap and velocity would deny; cap is checked first.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM / 10)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &(XLM / 10)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    // Raising the cap exposes the velocity denial underneath, and a
    // passing check_spend moves no money and records nothing.
    f.vault.set_merchant_cap(&f.merchant, &(2 * XLM));
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &(XLM / 10)),
        Err(Ok(Error::VelocityExceeded))
    );
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &0, &0, &0);
    assert_eq!(f.vault.check_spend(&f.merchant, &XLM), ());
    assert_eq!(f.token.balance(&f.merchant), 3 * XLM / 10);
    assert_eq!(f.vault.merchant_window_state(&f.merchant).spent, 3 * XLM / 10);
}

#[test]
fn rotate_agent_clears_new_agents_merchant_cap_but_keeps_bucket() {
    let f = setup();
    let second = Address::generate(&f.env);
    f.vault.add_merchant(&second);
    f.vault.set_merchant_cap(&second, &(2 * XLM));
    f.vault.spend(&second, &(3 * XLM / 2));
    // Rotating the agent key to a capped merchant clears its cap
    // (and removes it from the allowlist, as before).
    f.vault.rotate_agent(&second);
    assert_eq!(f.vault.get_merchant_cap(&second), 0);
    assert_eq!(f.vault.get_allowlist().len(), 1);
    // Bucket retained: rotate away, re-add as merchant, re-cap —
    // the 1.5 XLM taken before rotation still counts.
    let third = Address::generate(&f.env);
    f.vault.rotate_agent(&third);
    f.vault.add_merchant(&second);
    f.vault.set_merchant_cap(&second, &(2 * XLM));
    assert_eq!(
        f.vault.try_spend(&second, &(3 * XLM / 5)),
        Err(Ok(Error::MerchantCapExceeded))
    );
    f.vault.spend(&second, &(XLM / 2));
}

/// Fixture + approval threshold 1 XLM (per-tx cap stays 2, window 5).
fn setup_approval() -> Fixture {
    let f = setup();
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &XLM);
    f
}

#[test]
fn over_threshold_spend_denied_15_at_threshold_auto_and_check_mirrors() {
    let f = setup_approval();
    // Exactly at the threshold: automatic, no human needed.
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(f.token.balance(&f.merchant), XLM);
    // One stroop over: #15, no money moves, nothing recorded, and
    // check_spend mirrors it exactly.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(XLM + 1)),
        Err(Ok(Error::ApprovalRequired))
    );
    assert_eq!(
        f.vault.try_check_spend(&f.merchant, &(XLM + 1)),
        Err(Ok(Error::ApprovalRequired))
    );
    assert_eq!(f.token.balance(&f.merchant), XLM);
    assert_eq!(f.vault.window_state().spent, XLM);
    assert_eq!(f.vault.window_state().tx_count, 1);
    assert_eq!(f.vault.get_pending().len(), 0);
    // #15 is last: a stranger over the threshold is #6, not #15, so
    // the agent never files a request that cannot qualify.
    assert_eq!(
        f.vault.try_spend(&f.stranger, &(2 * XLM)),
        Err(Ok(Error::MerchantNotAllowed))
    );
    // Over the per-tx cap is still #5 even though it is also over
    // the threshold.
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(2 * XLM + 1)),
        Err(Ok(Error::PerTxCapExceeded))
    );
}

#[test]
fn threshold_zero_is_legacy_behavior_and_negative_rejected() {
    let f = setup(); // threshold 0
    f.vault.spend(&f.merchant, &(2 * XLM)); // full per-tx cap, automatic
    assert_eq!(f.vault.get_policy().approval_threshold, 0);
    // Negative threshold via update_limits: #10, policy unchanged.
    assert_eq!(
        f.vault.try_update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &-1),
        Err(Ok(Error::InvalidPolicy))
    );
    assert_eq!(f.vault.get_policy().approval_threshold, 0);
    // Raising then clearing the threshold toggles the queue on/off.
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::ApprovalRequired))
    );
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &0);
    f.vault.spend(&f.merchant, &XLM);
    // Negative threshold at construction does not deploy.
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PolicyVault,
            (owner, agent, sac.address(), 2 * XLM, 5 * XLM, 100u32, 3u32, 0u32, -1i128),
        )
    }));
    assert!(result.is_err());
}

#[test]
fn request_queues_and_approve_executes_with_full_accounting() {
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    assert_eq!(id, 1);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("requested").into_val(&f.env),
            f.merchant.clone().into_val(&f.env),
        ],
        (1u64, 2 * XLM, 1_000u32 + APPROVAL_WINDOW_LEDGERS, 1_000u32).into_val(&f.env),
    );
    // Queued, not spent: no money, no window/velocity accounting yet.
    assert_eq!(f.token.balance(&f.merchant), 0);
    assert_eq!(f.vault.window_state().spent, 0);
    let pending = f.vault.get_pending();
    assert_eq!(pending.len(), 1);
    let req = pending.get(0).unwrap();
    assert_eq!(req.id, 1);
    assert_eq!(req.to, f.merchant);
    assert_eq!(req.amount, 2 * XLM);
    assert_eq!(req.requested_ledger, 1_000);
    assert_eq!(req.expires_ledger, 1_000 + APPROVAL_WINDOW_LEDGERS);
    assert_eq!(f.vault.get_pending_request(&1).unwrap().amount, 2 * XLM);

    f.vault.approve_spend(&id);
    // Both the spend and the human decision are on the audit trail.
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.vault_id),
        vec![
            &f.env,
            (
                f.vault_id.clone(),
                vec![
                    &f.env,
                    symbol_short!("spend").into_val(&f.env),
                    f.merchant.clone().into_val(&f.env),
                ],
                (2 * XLM, 2 * XLM, 1_000u32).into_val(&f.env),
            ),
            (
                f.vault_id.clone(),
                vec![
                    &f.env,
                    symbol_short!("approved").into_val(&f.env),
                    f.merchant.clone().into_val(&f.env),
                ],
                (1u64, 2 * XLM, 1_000u32).into_val(&f.env),
            ),
        ]
    );
    // Approved spend is accounted exactly like an automatic one:
    // transfer, global window, tx count, merchant bucket.
    assert_eq!(f.token.balance(&f.merchant), 2 * XLM);
    assert_eq!(f.vault.vault_balance(), 18 * XLM);
    assert_eq!(f.vault.window_state().spent, 2 * XLM);
    assert_eq!(f.vault.window_state().tx_count, 1);
    assert_eq!(f.vault.merchant_window_state(&f.merchant).spent, 2 * XLM);
    assert_eq!(f.vault.get_pending().len(), 0);
    assert!(f.vault.get_pending_request(&1).is_none());
    // Double-approve: id is gone forever (#16), ids never reused.
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::PendingNotFound))
    );
    assert_eq!(f.vault.request_spend(&f.merchant, &(2 * XLM)), 2);
}

#[test]
fn request_unqualified_denied_on_the_spot_and_never_queued() {
    let f = setup_approval();
    // Stranger, self-dealing, over per-tx cap, non-positive: same
    // typed codes spend would return, queue stays empty.
    assert_eq!(
        f.vault.try_request_spend(&f.stranger, &(2 * XLM)),
        Err(Ok(Error::MerchantNotAllowed))
    );
    assert_eq!(
        f.vault.try_request_spend(&f.agent, &(2 * XLM)),
        Err(Ok(Error::SelfDealing))
    );
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM + 1)),
        Err(Ok(Error::PerTxCapExceeded))
    );
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &0),
        Err(Ok(Error::NonPositiveAmount))
    );
    assert_eq!(f.vault.get_pending().len(), 0);
    // Paused vault takes no requests either.
    f.vault.pause();
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::Paused))
    );
    assert_eq!(f.vault.get_pending().len(), 0);
}

#[test]
fn approve_revalidates_budget_eaten_and_policy_tightened() {
    let f = setup();
    // Threshold 1 XLM, unlimited velocity for this scenario.
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &0, &0, &XLM);
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    // Filing reserved nothing: automatic spends eat the window first.
    for _ in 0..4 {
        f.vault.spend(&f.merchant, &XLM);
    }
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::WindowBudgetExceeded))
    );
    // Denied approval keeps the request queued (retryable), no money.
    assert_eq!(f.vault.get_pending().len(), 1);
    assert_eq!(f.token.balance(&f.merchant), 4 * XLM);
    // Owner loosens the window: the same request now executes.
    f.vault.update_limits(&(2 * XLM), &(6 * XLM), &0, &0, &XLM);
    f.vault.approve_spend(&id);
    assert_eq!(f.token.balance(&f.merchant), 6 * XLM);
    assert_eq!(f.vault.get_pending().len(), 0);

    // Merchant removed after filing: approve denies #6, re-adding
    // the merchant makes the same request executable again.
    let g = setup_approval();
    g.vault.add_merchant(&g.stranger);
    let id2 = g.vault.request_spend(&g.merchant, &(2 * XLM));
    g.vault.remove_merchant(&g.merchant);
    assert_eq!(
        g.vault.try_approve_spend(&id2),
        Err(Ok(Error::MerchantNotAllowed))
    );
    assert_eq!(g.vault.get_pending().len(), 1);
    g.vault.add_merchant(&g.merchant);
    g.vault.approve_spend(&id2);
    assert_eq!(g.token.balance(&g.merchant), 2 * XLM);
}

#[test]
fn reject_removes_request_and_it_can_never_be_approved() {
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    f.vault.reject_spend(&id);
    assert_vault_event(
        &f,
        vec![
            &f.env,
            symbol_short!("rejected").into_val(&f.env),
            f.merchant.clone().into_val(&f.env),
        ],
        (1u64, 2 * XLM, 1_000u32).into_val(&f.env),
    );
    assert_eq!(f.vault.get_pending().len(), 0);
    assert_eq!(f.token.balance(&f.merchant), 0);
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::PendingNotFound))
    );
    assert_eq!(
        f.vault.try_reject_spend(&id),
        Err(Ok(Error::PendingNotFound))
    );
    assert_eq!(
        f.vault.try_approve_spend(&999),
        Err(Ok(Error::PendingNotFound))
    );
}

#[test]
fn expired_request_cannot_be_approved_but_can_be_rejected() {
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    // Last approvable ledger still works for a second request...
    let id2 = f.vault.request_spend(&f.merchant, &(2 * XLM));
    f.env.ledger().with_mut(|l| {
        l.sequence_number = 1_000 + APPROVAL_WINDOW_LEDGERS
    });
    f.vault.approve_spend(&id2);
    assert_eq!(f.token.balance(&f.merchant), 2 * XLM);
    // ...one ledger past expiry, approval is #17 and moves nothing.
    f.env.ledger().with_mut(|l| l.sequence_number += 1);
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::PendingExpired))
    );
    assert_eq!(f.token.balance(&f.merchant), 2 * XLM);
    assert_eq!(f.vault.get_pending().len(), 1);
    // Reject still cleans it up; the agent may file a fresh request.
    f.vault.reject_spend(&id);
    assert_eq!(f.vault.get_pending().len(), 0);
    assert_eq!(f.vault.request_spend(&f.merchant, &(2 * XLM)), 3);
}

#[test]
fn revoked_and_paused_block_request_and_approve_reject_still_cleans_up() {
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    // Paused: approve denies #2 and keeps the request; unpause frees it.
    f.vault.pause();
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::Paused))
    );
    assert_eq!(f.vault.get_pending().len(), 1);
    f.vault.unpause();
    // Revoked: request and approve both deny #1 — revocation cannot
    // be bypassed through the approval queue, and rotation neither
    // resurrects the vault nor clears the queue into execution.
    f.vault.revoke();
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(f.token.balance(&f.merchant), 0);
    // Reject is cleanup only (moves no money): still available.
    f.vault.reject_spend(&id);
    assert_eq!(f.vault.get_pending().len(), 0);
}

#[test]
fn pending_queue_capped_at_32_and_ids_stay_monotonic() {
    let f = setup_approval();
    for expected in 1..=MAX_PENDING as u64 {
        assert_eq!(f.vault.request_spend(&f.merchant, &(2 * XLM)), expected);
    }
    assert_eq!(f.vault.get_pending().len(), MAX_PENDING);
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::ApprovalQueueFull))
    );
    // Freeing one slot admits exactly one more, with a fresh id.
    f.vault.reject_spend(&1);
    assert_eq!(
        f.vault.request_spend(&f.merchant, &(2 * XLM)),
        MAX_PENDING as u64 + 1
    );
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::ApprovalQueueFull))
    );
}

#[test]
fn approve_and_reject_require_owner_request_requires_agent() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    // Only the agent's auth is mocked: owner-only approve/reject must
    // fail authorization (host error, not a typed denial).
    f.env.mock_auths(&[MockAuth {
        address: &f.agent,
        invoke: &MockAuthInvoke {
            contract: &f.vault_id,
            fn_name: "approve_spend",
            args: vec![&f.env, id.into_val(&f.env)],
            sub_invokes: &[],
        },
    }]);
    assert!(f.vault.try_approve_spend(&id).is_err());
    f.env.mock_auths(&[MockAuth {
        address: &f.agent,
        invoke: &MockAuthInvoke {
            contract: &f.vault_id,
            fn_name: "reject_spend",
            args: vec![&f.env, id.into_val(&f.env)],
            sub_invokes: &[],
        },
    }]);
    assert!(f.vault.try_reject_spend(&id).is_err());
    // Only the owner's auth mocked: agent-only request must fail too.
    f.env.mock_auths(&[MockAuth {
        address: &f.owner,
        invoke: &MockAuthInvoke {
            contract: &f.vault_id,
            fn_name: "request_spend",
            args: vec![
                &f.env,
                f.merchant.clone().into_val(&f.env),
                (2 * XLM).into_val(&f.env),
            ],
            sub_invokes: &[],
        },
    }]);
    assert!(f.vault.try_request_spend(&f.merchant, &(2 * XLM)).is_err());
    // Nothing moved and the request is still queued for the real owner.
    f.env.mock_all_auths();
    assert_eq!(f.vault.get_pending().len(), 1);
    assert_eq!(f.token.balance(&f.merchant), 0);
    f.vault.approve_spend(&id);
    assert_eq!(f.token.balance(&f.merchant), 2 * XLM);
}

#[test]
fn expired_pending_requests_are_pruned_not_wedging_the_queue() {
    let f = setup_approval();
    for _ in 1..=MAX_PENDING {
        f.vault.request_spend(&f.merchant, &(2 * XLM));
    }
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::ApprovalQueueFull))
    );
    // Jump past the approval window: all 32 expire. The next request
    // prunes them instead of staying wedged at #18 forever.
    f.env.ledger().with_mut(|l| {
        l.sequence_number += APPROVAL_WINDOW_LEDGERS + 1;
    });
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    assert_eq!(id, MAX_PENDING as u64 + 1);
    assert_eq!(f.vault.get_pending().len(), 1);
}

#[test]
#[should_panic]
fn constructor_rejects_agent_equals_token() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    let owner = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    // agent == token: InvalidPolicy at construction (host panic here).
    env.register(
        PolicyVault,
        (owner, sac.address(), sac.address(),
         2 * XLM, 5 * XLM, 100u32, 3u32, 0u32, 0i128),
    );
}

// ---- Audit additions (2026-12-18): overflow / auth / state machine ----

#[test]
fn decayed_prev_exact_for_absurd_limits_no_panic_no_false_deny() {
    // Owner-set absurd limits must deny-or-pass exactly, never panic
    // (overflow-checks = true in release) and never saturate-deny a
    // spend that is inside the decayed budget.
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let huge = i128::MAX / 2;
    StellarAssetClient::new(&env, &sac.address()).mint(&owner, &(huge + 100));
    let vault_id = env.register(
        PolicyVault,
        (owner.clone(), agent, sac.address(), huge, huge, 100u32, 0u32, 0u32, 0i128),
    );
    let vault = PolicyVaultClient::new(&env, &vault_id);
    vault.deposit(&(huge + 100));
    vault.add_merchant(&merchant);
    vault.spend(&merchant, &huge); // whole window in one spend
    // Halfway through the next window: decayed prev is exactly
    // ceil(huge / 2). The old checked_mul(huge, 50) overflowed and
    // saturated to i128::MAX, false-denying everything.
    env.ledger().with_mut(|l| l.sequence_number = 1_150);
    assert_eq!(vault.window_state().effective_spent, (huge + 1) / 2);
    assert_eq!(
        vault.merchant_window_state(&merchant).effective_spent,
        (huge + 1) / 2
    );
    assert_eq!(vault.check_spend(&merchant, &1), ());
    // One ledger before the window ends (remaining = 1): the old
    // (prev * 1 + w - 1) / w overflowed i128 and panicked.
    env.ledger().with_mut(|l| l.sequence_number = 1_199);
    assert_eq!(vault.window_state().effective_spent, (huge + 99) / 100);
    vault.spend(&merchant, &1);
}

#[test]
fn constructor_requires_owner_auth() {
    // A vault asserting `owner` must not deploy without the owner's
    // authorization: otherwise anyone can create a vault naming a
    // victim as owner (agent = attacker) and phish a deposit into it.
    // Deploy scripts already source the tx from the owner account, so
    // this costs the legitimate flow nothing.
    let env = Env::default();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let args = (
        owner.clone(),
        agent.clone(),
        sac.address(),
        2 * XLM,
        5 * XLM,
        100u32,
        3u32,
        0u32,
        0i128,
    );
    let vault_id = env.register(PolicyVault, args);
    // testutils `register` mocks constructor auth (SDK docs), so it
    // cannot prove enforcement; what it does record is which
    // authorizations the constructor demanded. On-chain, the deploy
    // host function enforces exactly these entries, so demanding the
    // owner's here is what makes an unauthorized deploy fail there.
    use soroban_sdk::{testutils::AuthorizedFunction, Symbol};
    let demanded_owner = env.auths().iter().any(|(addr, invocation)| {
        *addr == owner
            && matches!(
                &invocation.function,
                AuthorizedFunction::Contract((contract, name, _))
                    if *contract == vault_id
                        && *name == Symbol::new(&env, "__constructor")
            )
    });
    assert!(demanded_owner, "constructor must require owner auth");
}

#[test]
fn window_reads_do_not_panic_if_ledger_before_window_start() {
    // Unreachable on a monotonic chain; defensive: decay arithmetic
    // must stay total (conservative full-prev) instead of underflowing
    // the u32 ledger subtraction.
    let f = setup();
    f.vault.spend(&f.merchant, &XLM);
    f.env.ledger().with_mut(|l| l.sequence_number = 900);
    assert_eq!(f.vault.window_state().effective_spent, XLM);
    assert_eq!(f.vault.check_spend(&f.merchant, &XLM), ());
}

#[test]
fn tx_count_saturates_instead_of_panicking() {
    // tx_count is the one execute_spend accumulator not bounded by a
    // validated limit (max_txs = 0 means unlimited). Saturate rather
    // than panic after u32::MAX spends in one window.
    let f = setup();
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &0, &0, &0);
    f.env.as_contract(&f.vault_id, || {
        f.env.storage().instance().set(
            &DataKey::Window,
            &WindowState {
                window_start_ledger: 1_000,
                spent: 0,
                prev_spent: 0,
                tx_count: u32::MAX,
                prev_tx_count: 0,
                effective_spent: 0,
            },
        );
    });
    f.vault.spend(&f.merchant, &XLM);
    assert_eq!(f.vault.window_state().tx_count, u32::MAX);
    assert_eq!(f.token.balance(&f.merchant), XLM);
}

#[test]
fn auth_matrix_owner_entries_reject_agent_and_vice_versa() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let f = setup();
    let new_agent = Address::generate(&f.env);
    // Agent auth only: every owner entry must fail authorization.
    let owner_calls: [(&str, Vec<Val>); 5] = [
        ("withdraw", vec![&f.env, XLM.into_val(&f.env)]),
        ("deposit", vec![&f.env, XLM.into_val(&f.env)]),
        ("revoke", vec![&f.env]),
        (
            "rotate_agent",
            vec![&f.env, new_agent.clone().into_val(&f.env)],
        ),
        (
            "update_limits",
            vec![
                &f.env,
                (2 * XLM).into_val(&f.env),
                (5 * XLM).into_val(&f.env),
                3u32.into_val(&f.env),
                0u32.into_val(&f.env),
                0i128.into_val(&f.env),
            ],
        ),
    ];
    for (fn_name, args) in owner_calls.iter() {
        f.env.mock_auths(&[MockAuth {
            address: &f.agent,
            invoke: &MockAuthInvoke {
                contract: &f.vault_id,
                fn_name,
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        let denied = match *fn_name {
            "withdraw" => f.vault.try_withdraw(&XLM).is_err(),
            "deposit" => f.vault.try_deposit(&XLM).is_err(),
            "revoke" => f.vault.try_revoke().is_err(),
            "rotate_agent" => f.vault.try_rotate_agent(&new_agent).is_err(),
            _ => f
                .vault
                .try_update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &0)
                .is_err(),
        };
        assert!(denied, "{fn_name} must reject agent-only auth");
    }
    // Owner auth only: agent entries must fail authorization.
    f.env.mock_auths(&[MockAuth {
        address: &f.owner,
        invoke: &MockAuthInvoke {
            contract: &f.vault_id,
            fn_name: "spend",
            args: vec![
                &f.env,
                f.merchant.clone().into_val(&f.env),
                XLM.into_val(&f.env),
            ],
            sub_invokes: &[],
        },
    }]);
    assert!(f.vault.try_spend(&f.merchant, &XLM).is_err());
    // Nothing changed; the real parties still work.
    f.env.mock_all_auths();
    assert!(!f.vault.get_policy().revoked);
    assert_eq!(f.vault.get_policy().agent, f.agent);
    assert_eq!(f.vault.vault_balance(), 20 * XLM);
    f.vault.spend(&f.merchant, &XLM);
}

#[test]
fn expired_vault_blocks_queue_but_owner_cleanup_and_revival_work() {
    let f = setup_approval();
    let id = f.vault.request_spend(&f.merchant, &(2 * XLM));
    f.vault
        .update_limits(&(2 * XLM), &(5 * XLM), &3, &1_050, &XLM);
    f.env.ledger().with_mut(|l| l.sequence_number = 1_051);
    // Expired: approve and fresh requests deny #3, request stays queued.
    assert_eq!(
        f.vault.try_approve_spend(&id),
        Err(Ok(Error::Expired))
    );
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &(2 * XLM)),
        Err(Ok(Error::Expired))
    );
    assert_eq!(f.vault.get_pending().len(), 1);
    // Owner cleanup (reject, withdraw) still works while expired.
    f.vault.reject_spend(&id);
    f.vault.withdraw(&XLM);
    // Owner extending expiry revives spending (expiry is not revoke).
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &XLM);
    f.vault.spend(&f.merchant, &XLM);
}

#[test]
fn revoked_vault_owner_ops_cannot_resurrect_spending() {
    let f = setup();
    f.vault.revoke();
    // Every owner knob still turns, none un-revokes.
    f.vault.unpause();
    f.vault.update_limits(&(2 * XLM), &(5 * XLM), &3, &0, &0);
    f.vault.add_merchant(&f.stranger);
    f.vault.set_merchant_cap(&f.merchant, &XLM);
    f.vault.deposit(&XLM);
    assert_eq!(
        f.vault.try_spend(&f.merchant, &XLM),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(
        f.vault.try_request_spend(&f.merchant, &XLM),
        Err(Ok(Error::Revoked))
    );
    // Owner can still take everything back.
    f.vault.withdraw(&(21 * XLM));
    assert_eq!(f.vault.vault_balance(), 0);
}

// ---- Native x402: vault as payer via __check_auth ----
//
// The x402 exact scheme on Stellar authorizes one SEP-41
// `transfer(from, to, amount)` via a Soroban authorization entry. With
// the vault as `from`, the token contract's require_auth lands in the
// vault's __check_auth, which must (a) verify the agent's ed25519
// signature over the host's signature payload, (b) accept exactly one
// context: a transfer of the policy token out of the vault, and
// (c) run the full spend policy and record the spend, so window /
// merchant / velocity accounting is identical to spend().

use ed25519_dalek::{Signer as _, SigningKey};
use soroban_sdk::auth::{Context, ContractContext};
use soroban_sdk::xdr::{
    Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization,
    HashIdPreimageSorobanAuthorizationWithAddress, Int128Parts, InvokeContractArgs, Limited,
    Limits, ScAddress, ScMap, ScMapEntry, ScSymbol, ScVal, SorobanAddressCredentials,
    SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
    SorobanCredentials, StringM, VecM, WriteXdr,
};
use soroban_sdk::address_payload::AddressPayload;
use soroban_sdk::{Bytes, BytesN, InvokeError, Symbol};

struct X402Fixture {
    f: Fixture,
    owner_key: SigningKey,
    agent_key: SigningKey,
}

fn address_of(env: &Env, key: &SigningKey) -> Address {
    Address::from_payload(
        env,
        AddressPayload::AccountIdPublicKeyEd25519(BytesN::from_array(
            env,
            &key.verifying_key().to_bytes(),
        )),
    )
}

/// Like setup(), but owner/agent are real ed25519 accounts (G...) whose
/// keys the test holds, as on testnet. Same limits: per-tx 2, window
/// 5/100 ledgers, velocity 3; approval threshold is a parameter.
fn setup_x402(approval_threshold: i128) -> X402Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.sequence_number = 1_000);
    let owner_key = SigningKey::from_bytes(&[11; 32]);
    let agent_key = SigningKey::from_bytes(&[42; 32]);
    let owner = address_of(&env, &owner_key);
    let agent = address_of(&env, &agent_key);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let token = TokenClient::new(&env, &sac.address());
    // A G account needs an account entry + trustline before the SAC
    // will mint to it (contract addresses need neither).
    create_account_and_trustline(&env, &owner, &sac.asset());
    create_account_and_trustline(&env, &agent, &sac.asset());
    StellarAssetClient::new(&env, &sac.address()).mint(&owner, &(100 * XLM));
    let vault_id = env.register(
        PolicyVault,
        (
            owner.clone(),
            agent.clone(),
            sac.address(),
            2 * XLM,
            5 * XLM,
            100u32,
            3u32,
            0u32,
            approval_threshold,
        ),
    );
    let vault = PolicyVaultClient::new(&env, &vault_id);
    vault.deposit(&(20 * XLM));
    vault.add_merchant(&merchant);
    X402Fixture {
        f: Fixture {
            env,
            vault,
            vault_id,
            token,
            token_id: sac.address(),
            owner,
            agent,
            merchant,
            stranger,
        },
        owner_key,
        agent_key,
    }
}

fn create_account_and_trustline(env: &Env, address: &Address, asset: &soroban_sdk::xdr::Asset) {
    use soroban_sdk::xdr;
    let account_id = match sc_address(address) {
        ScAddress::Account(id) => id,
        other => panic!("not an account address: {other:?}"),
    };
    let add = |key: xdr::LedgerKey, data: xdr::LedgerEntryData| {
        env.host()
            .add_ledger_entry(
                &std::rc::Rc::new(key),
                &std::rc::Rc::new(xdr::LedgerEntry {
                    data,
                    last_modified_ledger_seq: 0,
                    ext: xdr::LedgerEntryExt::V0,
                }),
                None,
            )
            .unwrap();
    };
    add(
        xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
            account_id: account_id.clone(),
        }),
        xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id: account_id.clone(),
            balance: 0,
            flags: 0,
            home_domain: Default::default(),
            inflation_dest: None,
            num_sub_entries: 0,
            seq_num: xdr::SequenceNumber(0),
            thresholds: xdr::Thresholds([1; 4]),
            signers: xdr::VecM::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
    );
    let asset = match asset.clone() {
        xdr::Asset::Native => xdr::TrustLineAsset::Native,
        xdr::Asset::CreditAlphanum4(a) => xdr::TrustLineAsset::CreditAlphanum4(a),
        xdr::Asset::CreditAlphanum12(a) => xdr::TrustLineAsset::CreditAlphanum12(a),
    };
    add(
        xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
            account_id: account_id.clone(),
            asset: asset.clone(),
        }),
        xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
            account_id,
            asset,
            balance: 0,
            limit: i64::MAX,
            flags: xdr::TrustLineFlags::AuthorizedFlag as u32,
            ext: xdr::TrustLineEntryExt::V0,
        }),
    );
}

fn transfer_context(
    env: &Env,
    token_id: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) -> Context {
    Context::Contract(ContractContext {
        contract: token_id.clone(),
        fn_name: Symbol::new(env, "transfer"),
        args: vec![
            env,
            from.clone().into_val(env),
            to.clone().into_val(env),
            amount.into_val(env),
        ],
    })
}

/// Invoke __check_auth directly with a fixed payload signed by `key`.
fn check_auth(
    x: &X402Fixture,
    key: &SigningKey,
    contexts: Vec<Context>,
) -> Result<(), Result<Error, InvokeError>> {
    let payload = BytesN::from_array(&x.f.env, &[7; 32]);
    let signature = BytesN::from_array(&x.f.env, &key.sign(&[7; 32]).to_bytes());
    x.f.env.try_invoke_contract_check_auth::<Error>(
        &x.f.vault_id,
        &payload,
        signature.into_val(&x.f.env),
        &contexts,
    )
}

#[test]
fn check_auth_valid_transfer_records_spend_without_moving_token() {
    let x = setup_x402(0);
    let ctx = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    assert_eq!(check_auth(&x, &x.agent_key, vec![&x.f.env, ctx]), Ok(()));
    // __check_auth records; the token contract moves the money after
    // auth returns (proven end-to-end below), so no balance changed yet.
    assert_eq!(x.f.token.balance(&x.f.merchant), 0);
    let w = x.f.vault.window_state();
    assert_eq!(w.spent, XLM);
    assert_eq!(w.tx_count, 1);
    assert_eq!(
        x.f.vault.merchant_window_state(&x.f.merchant).effective_spent,
        XLM
    );
}

#[test]
fn check_auth_emits_no_vault_event_for_facilitator_exact_scheme() {
    // Hosted x402 facilitators (Coinbase, OpenZeppelin) reject a
    // simulation containing any non-transfer contract event with
    // `invalid_exact_stellar_payload_event_not_transfer`, so the
    // auth path must emit nothing; the token's transfer event is
    // the only event and indexers recover the spend from it.
    let x = setup_x402(0);
    let ctx = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    assert_eq!(check_auth(&x, &x.agent_key, vec![&x.f.env, ctx]), Ok(()));
    assert_eq!(
        x.f.env.events().all().filter_by_contract(&x.f.vault_id),
        vec![&x.f.env]
    );
    // Direct spend() keeps the richer spend event for indexers.
    x.f.env.mock_all_auths();
    x.f.vault.spend(&x.f.merchant, &XLM);
    assert_vault_event(
        &x.f,
        vec![
            &x.f.env,
            symbol_short!("spend").into_val(&x.f.env),
            x.f.merchant.clone().into_val(&x.f.env),
        ],
        (XLM, 2 * XLM, 1_000u32).into_val(&x.f.env),
    );
}

#[test]
fn check_auth_policy_denials_are_typed_and_record_nothing() {
    let x = setup_x402(0);
    let cases = [
        // Over per-tx cap.
        (x.f.merchant.clone(), 2 * XLM + 1, Error::PerTxCapExceeded),
        // Stranger merchant.
        (x.f.stranger.clone(), XLM, Error::MerchantNotAllowed),
        // Self-dealing: pay the agent / owner / vault itself.
        (x.f.agent.clone(), XLM, Error::SelfDealing),
        (x.f.owner.clone(), XLM, Error::SelfDealing),
        (x.f.vault_id.clone(), XLM, Error::SelfDealing),
        // Non-positive.
        (x.f.merchant.clone(), 0, Error::NonPositiveAmount),
    ];
    for (to, amount, err) in cases {
        let ctx = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &to, amount);
        assert_eq!(
            check_auth(&x, &x.agent_key, vec![&x.f.env, ctx]),
            Err(Ok(err))
        );
    }
    assert_eq!(x.f.vault.window_state().spent, 0);
    assert_eq!(x.f.vault.window_state().tx_count, 0);
}

#[test]
fn check_auth_rejects_every_non_exact_transfer_context() {
    let x = setup_x402(0);
    let good = || transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    let wrong_token = transfer_context(&x.f.env, &x.f.stranger, &x.f.vault_id, &x.f.merchant, XLM);
    let wrong_from = transfer_context(&x.f.env, &x.f.token_id, &x.f.agent, &x.f.merchant, XLM);
    let approve_fn = Context::Contract(ContractContext {
        contract: x.f.token_id.clone(),
        fn_name: Symbol::new(&x.f.env, "approve"),
        args: vec![
            &x.f.env,
            x.f.vault_id.clone().into_val(&x.f.env),
            x.f.merchant.clone().into_val(&x.f.env),
            XLM.into_val(&x.f.env),
            2_000u32.into_val(&x.f.env),
        ],
    });
    let short_args = Context::Contract(ContractContext {
        contract: x.f.token_id.clone(),
        fn_name: Symbol::new(&x.f.env, "transfer"),
        args: vec![
            &x.f.env,
            x.f.vault_id.clone().into_val(&x.f.env),
            x.f.merchant.clone().into_val(&x.f.env),
        ],
    });
    for contexts in [
        vec![&x.f.env],                       // zero contexts
        vec![&x.f.env, good(), good()],       // two transfers: not exact
        vec![&x.f.env, wrong_token],          // other asset
        vec![&x.f.env, wrong_from],           // not out of the vault
        vec![&x.f.env, approve_fn],           // allowance grant, not transfer
        vec![&x.f.env, short_args],           // malformed args
    ] {
        assert_eq!(
            check_auth(&x, &x.agent_key, contexts),
            Err(Ok(Error::UnsupportedAuthContext))
        );
    }
    assert_eq!(x.f.vault.window_state().spent, 0);
}

#[test]
fn check_auth_bad_signature_is_rejected_and_records_nothing() {
    let x = setup_x402(0);
    let ctx = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    // Signed by the owner key, not the agent: ed25519_verify panics in
    // the host (standard custom-account auth failure), never Ok.
    let res = check_auth(&x, &x.owner_key, vec![&x.f.env, ctx]);
    assert!(res.is_err() && res != Err(Ok(Error::UnsupportedAuthContext)));
    assert_eq!(x.f.vault.window_state().spent, 0);
}

#[test]
fn check_auth_window_budget_is_cumulative_across_payments() {
    let x = setup_x402(0);
    for _ in 0..2 {
        let ctx =
            transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, 2 * XLM);
        assert_eq!(check_auth(&x, &x.agent_key, vec![&x.f.env, ctx]), Ok(()));
    }
    // 4 of 5 XLM recorded via auth alone; the next 2 XLM must deny #7
    // even though no token has moved in this direct-invocation test.
    let ctx = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, 2 * XLM);
    assert_eq!(
        check_auth(&x, &x.agent_key, vec![&x.f.env, ctx]),
        Err(Ok(Error::WindowBudgetExceeded))
    );
}

#[test]
fn check_auth_approval_threshold_denies_large_native_payment() {
    // Threshold 0.5 XLM: a 1 XLM native x402 payment denies #15 — the
    // agent must queue it via request_spend; auth entries cannot wait
    // for a human. A 0.5 XLM payment still passes.
    let x = setup_x402(XLM / 2);
    let big = transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    assert_eq!(
        check_auth(&x, &x.agent_key, vec![&x.f.env, big]),
        Err(Ok(Error::ApprovalRequired))
    );
    let small =
        transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM / 2);
    assert_eq!(check_auth(&x, &x.agent_key, vec![&x.f.env, small]), Ok(()));
}

#[test]
fn check_auth_paused_and_revoked_deny() {
    let x = setup_x402(0);
    let ctx = || transfer_context(&x.f.env, &x.f.token_id, &x.f.vault_id, &x.f.merchant, XLM);
    x.f.vault.pause();
    assert_eq!(
        check_auth(&x, &x.agent_key, vec![&x.f.env, ctx()]),
        Err(Ok(Error::Paused))
    );
    x.f.vault.unpause();
    x.f.vault.revoke();
    assert_eq!(
        check_auth(&x, &x.agent_key, vec![&x.f.env, ctx()]),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(x.f.vault.window_state().spent, 0);
}

#[test]
fn check_auth_contract_agent_has_no_ed25519_key_to_verify() {
    // Default fixture agent is a contract (C...) address: no master
    // ed25519 key exists, so the native path denies #20 typed instead
    // of panicking; spend() remains available to such agents.
    let f = setup();
    let payload = BytesN::from_array(&f.env, &[7; 32]);
    let key = SigningKey::from_bytes(&[42; 32]);
    let signature = BytesN::from_array(&f.env, &key.sign(&[7; 32]).to_bytes());
    let ctx = transfer_context(&f.env, &f.token_id, &f.vault_id, &f.merchant, XLM);
    assert_eq!(
        f.env.try_invoke_contract_check_auth::<Error>(
            &f.vault_id,
            &payload,
            signature.into_val(&f.env),
            &vec![&f.env, ctx],
        ),
        Err(Ok(Error::UnsupportedAgentKey))
    );
}

// ---- End-to-end through the host: real authorization entries ----

fn sc_address(a: &Address) -> ScAddress {
    a.clone().try_into().unwrap()
}

fn sc_i128(amount: i128) -> ScVal {
    ScVal::I128(Int128Parts {
        hi: (amount >> 64) as i64,
        lo: amount as u64,
    })
}

fn invocation(contract: &Address, fn_name: &str, args: std::vec::Vec<ScVal>) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: sc_address(contract),
            function_name: ScSymbol(StringM::try_from(fn_name).unwrap()),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

/// Build a signed SorobanAuthorizationEntry exactly as a wallet /
/// facilitator client would: payload = sha256(HashIdPreimage), signed
/// by `key`; `signature` maps the payload signature to the ScVal the
/// credentials carry (BytesN<64> for the vault, the standard
/// {public_key, signature} map for a G account). `v2` selects
/// AddressV2 credentials (address-bound preimage) over legacy Address.
fn signed_entry(
    env: &Env,
    credentials_address: &Address,
    key: &SigningKey,
    inv: SorobanAuthorizedInvocation,
    nonce: i64,
    v2: bool,
    signature: impl Fn(&[u8; 64]) -> ScVal,
) -> SorobanAuthorizationEntry {
    let expiry = 2_000u32;
    let network_id = XdrHash(env.ledger().network_id().to_array());
    let preimage = if v2 {
        HashIdPreimage::SorobanAuthorizationWithAddress(
            HashIdPreimageSorobanAuthorizationWithAddress {
                network_id,
                nonce,
                signature_expiration_ledger: expiry,
                address: sc_address(credentials_address),
                invocation: inv.clone(),
            },
        )
    } else {
        HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id,
            nonce,
            signature_expiration_ledger: expiry,
            invocation: inv.clone(),
        })
    };
    let mut buf = std::vec::Vec::new();
    preimage
        .write_xdr(&mut Limited::new(&mut buf, Limits::none()))
        .unwrap();
    let payload = env
        .crypto()
        .sha256(&Bytes::from_slice(env, &buf))
        .to_array();
    let sig = key.sign(&payload).to_bytes();
    let creds = SorobanAddressCredentials {
        address: sc_address(credentials_address),
        nonce,
        signature_expiration_ledger: expiry,
        signature: signature(&sig),
    };
    SorobanAuthorizationEntry {
        credentials: if v2 {
            SorobanCredentials::AddressV2(creds)
        } else {
            SorobanCredentials::Address(creds)
        },
        root_invocation: inv,
    }
}

fn vault_signature(sig: &[u8; 64]) -> ScVal {
    ScVal::Bytes(sig.to_vec().try_into().unwrap())
}

fn account_signature(key: &SigningKey) -> impl Fn(&[u8; 64]) -> ScVal {
    let public_key = key.verifying_key().to_bytes();
    move |sig: &[u8; 64]| {
        ScVal::Vec(Some(
            std::vec![ScVal::Map(Some(ScMap(
                std::vec![
                    ScMapEntry {
                        key: ScVal::Symbol(ScSymbol(StringM::try_from("public_key").unwrap())),
                        val: ScVal::Bytes(public_key.to_vec().try_into().unwrap()),
                    },
                    ScMapEntry {
                        key: ScVal::Symbol(ScSymbol(StringM::try_from("signature").unwrap())),
                        val: ScVal::Bytes(sig.to_vec().try_into().unwrap()),
                    },
                ]
                .try_into()
                .unwrap(),
            )))]
            .try_into()
            .unwrap(),
        ))
    }
}

#[test]
fn native_x402_transfer_settles_through_host_auth_and_records_once() {
    // Both credential generations: legacy Address (what stock x402
    // clients produce today) and AddressV2 (address-bound payload).
    for v2 in [false, true] {
        let x = setup_x402(0);
        let inv = invocation(
            &x.f.token_id,
            "transfer",
            std::vec![
                ScVal::Address(sc_address(&x.f.vault_id)),
                ScVal::Address(sc_address(&x.f.merchant)),
                sc_i128(XLM),
            ],
        );
        let entry = signed_entry(
            &x.f.env,
            &x.f.vault_id,
            &x.agent_key,
            inv,
            1,
            v2,
            vault_signature,
        );
        // set_auths disables mocking: the host itself calls the
        // vault's __check_auth with the agent signature.
        x.f.env.set_auths(&[entry]);
        x.f.token.transfer(&x.f.vault_id, &x.f.merchant, &XLM);
        assert_eq!(x.f.token.balance(&x.f.merchant), XLM);
        assert_eq!(x.f.vault.vault_balance(), 19 * XLM);
        let w = x.f.vault.window_state();
        assert_eq!(w.spent, XLM);
        assert_eq!(w.tx_count, 1);
    }
}

#[test]
fn native_x402_over_cap_transfer_is_denied_by_host_auth() {
    let x = setup_x402(0);
    let inv = invocation(
        &x.f.token_id,
        "transfer",
        std::vec![
            ScVal::Address(sc_address(&x.f.vault_id)),
            ScVal::Address(sc_address(&x.f.merchant)),
            sc_i128(2 * XLM + 1),
        ],
    );
    let entry = signed_entry(
        &x.f.env,
        &x.f.vault_id,
        &x.agent_key,
        inv,
        1,
        false,
        vault_signature,
    );
    x.f.env.set_auths(&[entry]);
    assert!(x
        .f
        .token
        .try_transfer(&x.f.vault_id, &x.f.merchant, &(2 * XLM + 1))
        .is_err());
    assert_eq!(x.f.token.balance(&x.f.merchant), 0);
    assert_eq!(x.f.vault.window_state().spent, 0);
}

#[test]
fn spend_and_withdraw_do_not_double_count_through_check_auth() {
    // Regression guard for the invoker path: spend()/withdraw() move
    // tokens out of the vault from inside the vault, so the token's
    // require_auth(vault) must be satisfied by invoker auth, NOT by
    // __check_auth — otherwise every spend would record twice (or
    // demand an agent signature it does not have).
    let x = setup_x402(0);
    let spend_inv = invocation(
        &x.f.vault_id,
        "spend",
        std::vec![ScVal::Address(sc_address(&x.f.merchant)), sc_i128(XLM)],
    );
    let entry = signed_entry(
        &x.f.env,
        &x.f.agent,
        &x.agent_key,
        spend_inv,
        1,
        false,
        account_signature(&x.agent_key),
    );
    x.f.env.set_auths(&[entry]);
    x.f.vault.spend(&x.f.merchant, &XLM);
    assert_eq!(x.f.token.balance(&x.f.merchant), XLM);
    assert_eq!(x.f.vault.window_state().spent, XLM);
    assert_eq!(x.f.vault.window_state().tx_count, 1);

    // Owner withdraw (payee = owner, would be self-dealing on the
    // native path) still works under real owner auth.
    let withdraw_inv = invocation(&x.f.vault_id, "withdraw", std::vec![sc_i128(5 * XLM)]);
    let entry = signed_entry(
        &x.f.env,
        &x.f.owner,
        &x.owner_key,
        withdraw_inv,
        2,
        false,
        account_signature(&x.owner_key),
    );
    x.f.env.set_auths(&[entry]);
    let before = x.f.token.balance(&x.f.owner);
    x.f.vault.withdraw(&(5 * XLM));
    assert_eq!(x.f.token.balance(&x.f.owner), before + 5 * XLM);
    assert_eq!(x.f.vault.window_state().spent, XLM);
}
