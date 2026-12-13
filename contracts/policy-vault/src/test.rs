extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Vec,
};

const XLM: i128 = 10_000_000; // stroops

struct Fixture {
    env: Env,
    vault: PolicyVaultClient<'static>,
    token: TokenClient<'static>,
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
        ),
    );
    let vault = PolicyVaultClient::new(&env, &vault_id);
    vault.deposit(&(20 * XLM));
    vault.add_merchant(&merchant);

    Fixture {
        env,
        vault,
        token,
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
        .update_limits(&(2 * XLM), &(5 * XLM), &3, &1_050);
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
            (owner, agent, sac.address(), 5 * XLM, 2 * XLM, 100u32, 3u32, 0u32),
        )
    }));
    assert!(result.is_err());
}
