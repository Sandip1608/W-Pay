use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal,
};

struct Fixture<'a> {
    env: Env,
    admin: Address,
    treasury: TreasuryClient<'a>,
    token: TokenClient<'a>,
}

/// A treasury holding 1,000 units of a freshly issued asset.
fn setup<'a>() -> Fixture<'a> {
    let env = Env::default();
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(issuer);
    let treasury_id = env.register(Treasury, (admin.clone(),));
    StellarAssetClient::new(&env, &asset.address())
        .mock_all_auths()
        .mint(&treasury_id, &1_000);
    Fixture {
        treasury: TreasuryClient::new(&env, &treasury_id),
        token: TokenClient::new(&env, &asset.address()),
        admin,
        env,
    }
}

#[test]
fn constructor_records_admin_and_balance_reads_the_token() {
    let f = setup();
    assert_eq!(f.treasury.admin(), f.admin);
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
}

#[test]
fn admin_can_withdraw() {
    let f = setup();
    let to = Address::generate(&f.env);
    f.treasury
        .mock_all_auths()
        .withdraw(&f.token.address, &to, &400);
    assert_eq!(f.token.balance(&to), 400);
    assert_eq!(f.treasury.balance(&f.token.address), 600);
}

#[test]
fn withdraw_without_admin_auth_is_rejected() {
    let f = setup();
    let to = Address::generate(&f.env);
    assert!(f.treasury.try_withdraw(&f.token.address, &to, &400).is_err());
    assert_eq!(f.token.balance(&to), 0);
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
}

#[test]
fn someone_else_signing_cannot_withdraw_or_pay_out() {
    let f = setup();
    let thief = Address::generate(&f.env);
    let args = (f.token.address.clone(), thief.clone(), 400_i128).into_val(&f.env);
    let stolen = f
        .treasury
        .mock_auths(&[MockAuth {
            address: &thief,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "withdraw",
                args,
                sub_invokes: &[],
            },
        }])
        .try_withdraw(&f.token.address, &thief, &400);
    assert!(stolen.is_err());
    assert_eq!(f.token.balance(&thief), 0);

    let payments = vec![&f.env, (thief.clone(), 400_i128)];
    assert!(f.treasury.try_payout(&f.token.address, &payments).is_err());
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
}

#[test]
fn payout_pays_every_recipient() {
    let f = setup();
    let merchant = Address::generate(&f.env);
    let partner = Address::generate(&f.env);
    let platform = Address::generate(&f.env);
    let payments = vec![
        &f.env,
        (merchant.clone(), 875_i128),
        (partner.clone(), 100_i128),
        (platform.clone(), 25_i128),
    ];
    f.treasury
        .mock_all_auths()
        .payout(&f.token.address, &payments);
    assert_eq!(f.token.balance(&merchant), 875);
    assert_eq!(f.token.balance(&partner), 100);
    assert_eq!(f.token.balance(&platform), 25);
    assert_eq!(f.treasury.balance(&f.token.address), 0);
}

#[test]
fn payout_is_all_or_nothing() {
    let f = setup();
    let merchant = Address::generate(&f.env);
    let partner = Address::generate(&f.env);
    // The second line cannot be covered: the first must not go through either.
    let payments = vec![
        &f.env,
        (merchant.clone(), 900_i128),
        (partner.clone(), 200_i128),
    ];
    let res = f
        .treasury
        .mock_all_auths()
        .try_payout(&f.token.address, &payments);
    assert!(res.is_err());
    assert_eq!(f.token.balance(&merchant), 0);
    assert_eq!(f.token.balance(&partner), 0);
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
}

#[test]
fn upgrade_requires_admin() {
    let f = setup();
    let hash = soroban_sdk::BytesN::from_array(&f.env, &[7; 32]);
    assert!(f.treasury.try_upgrade(&hash).is_err());
}
