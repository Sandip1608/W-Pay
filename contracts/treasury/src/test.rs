use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Vec,
};

struct Fixture<'a> {
    env: Env,
    admin: Address,
    treasury: TreasuryClient<'a>,
    token: TokenClient<'a>,
    merchant: Address,
    partner: Address,
    platform: Address,
    payer: Address,
}

/// A treasury holding 1,000 units of a freshly issued asset, none of it credited yet.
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
        merchant: Address::generate(&env),
        partner: Address::generate(&env),
        platform: Address::generate(&env),
        payer: Address::generate(&env),
        admin,
        env,
    }
}

impl Fixture<'_> {
    /// Merchant 87.5%, partner 10%, platform 2.5%.
    fn terms(&self) -> Vec<(Address, u32)> {
        vec![
            &self.env,
            (self.merchant.clone(), 8_750_u32),
            (self.partner.clone(), 1_000_u32),
            (self.platform.clone(), 250_u32),
        ]
    }
    fn reference(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }
    fn credit(&self, id: u64, amount: i128, n: u8) -> bool {
        self.treasury.mock_all_auths().credit(
            &id,
            &self.token.address,
            &self.terms(),
            &self.payer,
            &amount,
            &self.reference(n),
        )
    }
}

#[test]
fn constructor_records_admin_and_operator_defaults_to_it() {
    let f = setup();
    assert_eq!(f.treasury.admin(), f.admin);
    assert_eq!(f.treasury.operator(), f.admin);
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
}

#[test]
fn credit_writes_the_terms_and_locks_the_money() {
    let f = setup();
    assert!(f.credit(7, 400, 1));
    let invoice = f.treasury.invoice(&7).unwrap();
    assert_eq!(invoice.recipients, f.terms());
    assert_eq!((invoice.credited, invoice.paid_out, invoice.refunded), (400, 0, 0));
    assert_eq!(f.treasury.allocated(&f.token.address), 400);
    assert_eq!(f.treasury.paid_by(&7, &f.payer), 400);
}

#[test]
fn the_same_deposit_cannot_be_credited_twice() {
    let f = setup();
    assert!(f.credit(7, 400, 1));
    assert!(!f.credit(7, 400, 1)); // a retry of the same reference changes nothing
    assert_eq!(f.treasury.invoice(&7).unwrap().credited, 400);
    assert_eq!(f.treasury.allocated(&f.token.address), 400);
}

#[test]
fn terms_cannot_be_changed_by_a_later_credit() {
    let f = setup();
    assert!(f.credit(7, 400, 1));
    let thief = Address::generate(&f.env);
    let other = vec![&f.env, (thief.clone(), 10_000_u32)];
    let res = f.treasury.mock_all_auths().try_credit(
        &7,
        &f.token.address,
        &other,
        &f.payer,
        &100,
        &f.reference(2),
    );
    assert_eq!(res, Err(Ok(Error::TermsMismatch.into())));
    assert_eq!(f.treasury.invoice(&7).unwrap().recipients, f.terms());
}

#[test]
fn terms_must_add_up_to_exactly_one_hundred_percent() {
    let f = setup();
    for bad in [
        vec![&f.env, (f.merchant.clone(), 9_999_u32)],
        vec![&f.env, (f.merchant.clone(), 6_000_u32), (f.partner.clone(), 5_000_u32)],
        Vec::new(&f.env),
    ] {
        let res = f.treasury.mock_all_auths().try_credit(
            &9,
            &f.token.address,
            &bad,
            &f.payer,
            &100,
            &f.reference(3),
        );
        assert_eq!(res, Err(Ok(Error::InvalidTerms.into())));
    }
}

#[test]
fn money_that_is_not_there_cannot_be_credited() {
    let f = setup();
    assert!(f.credit(1, 900, 1));
    // Only 100 is left unallocated: a second invoice cannot claim 200 of the same pool.
    let res = f.treasury.mock_all_auths().try_credit(
        &2,
        &f.token.address,
        &f.terms(),
        &f.payer,
        &200,
        &f.reference(2),
    );
    assert_eq!(res, Err(Ok(Error::InsufficientUnallocated.into())));
}

#[test]
fn settle_pays_the_recorded_recipients_in_their_shares() {
    let f = setup();
    f.credit(7, 1_000, 1);
    f.treasury.mock_all_auths().settle(&7, &1_000);
    assert_eq!(f.token.balance(&f.merchant), 875);
    assert_eq!(f.token.balance(&f.partner), 100);
    assert_eq!(f.token.balance(&f.platform), 25);
    assert_eq!(f.treasury.balance(&f.token.address), 0);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
    assert_eq!(f.treasury.invoice(&7).unwrap().paid_out, 1_000);
}

#[test]
fn rounding_goes_to_the_first_recipient_and_nothing_is_lost() {
    let f = setup();
    f.credit(7, 999, 1);
    f.treasury.mock_all_auths().settle(&7, &999);
    // partner floor(99.9) = 99, platform floor(24.975) = 24, merchant gets the rest.
    assert_eq!(f.token.balance(&f.partner), 99);
    assert_eq!(f.token.balance(&f.platform), 24);
    assert_eq!(f.token.balance(&f.merchant), 876);
}

#[test]
fn settle_cannot_exceed_what_the_invoice_has_left() {
    let f = setup();
    f.credit(7, 400, 1);
    f.treasury.mock_all_auths().settle(&7, &300);
    let res = f.treasury.mock_all_auths().try_settle(&7, &101);
    assert_eq!(res, Err(Ok(Error::ExceedsAvailable.into())));
    // Another invoice's money is out of reach too, and an unknown invoice has none.
    assert_eq!(
        f.treasury.mock_all_auths().try_settle(&8, &1),
        Err(Ok(Error::UnknownInvoice.into()))
    );
    assert_eq!(f.treasury.balance(&f.token.address), 700);
}

#[test]
fn refund_goes_only_to_an_address_that_paid_and_never_more_than_it_paid() {
    let f = setup();
    f.credit(7, 400, 1);
    let stranger = Address::generate(&f.env);
    assert_eq!(
        f.treasury.mock_all_auths().try_refund(&7, &stranger, &1),
        Err(Ok(Error::NotRefundable.into()))
    );
    f.treasury.mock_all_auths().refund(&7, &f.payer, &150);
    assert_eq!(f.token.balance(&f.payer), 150);
    assert_eq!(f.treasury.paid_by(&7, &f.payer), 250);
    assert_eq!(f.treasury.allocated(&f.token.address), 250);
    assert_eq!(
        f.treasury.mock_all_auths().try_refund(&7, &f.payer, &251),
        Err(Ok(Error::ExceedsAvailable.into()))
    );
    // What was refunded can no longer be paid out.
    assert_eq!(
        f.treasury.mock_all_auths().try_settle(&7, &251),
        Err(Ok(Error::ExceedsAvailable.into()))
    );
    f.treasury.mock_all_auths().settle(&7, &250);
    assert_eq!(f.treasury.balance(&f.token.address), 600);
}

#[test]
fn withdraw_reaches_only_money_that_is_not_credited() {
    let f = setup();
    f.credit(7, 700, 1);
    let to = Address::generate(&f.env);
    assert_eq!(
        f.treasury
            .mock_all_auths()
            .try_withdraw(&f.token.address, &to, &301),
        Err(Ok(Error::InsufficientUnallocated.into()))
    );
    f.treasury
        .mock_all_auths()
        .withdraw(&f.token.address, &to, &300);
    assert_eq!(f.token.balance(&to), 300);
    assert_eq!(f.treasury.balance(&f.token.address), 700);
}

#[test]
fn nothing_moves_without_the_operator() {
    let f = setup();
    f.credit(7, 400, 1);
    let thief = Address::generate(&f.env);
    // No signature at all.
    assert!(f.treasury.try_settle(&7, &100).is_err());
    assert!(f.treasury.try_refund(&7, &f.payer, &100).is_err());
    assert!(f.treasury.try_withdraw(&f.token.address, &thief, &100).is_err());
    assert!(f
        .treasury
        .try_credit(&8, &f.token.address, &f.terms(), &thief, &100, &f.reference(9))
        .is_err());
    // Someone else's signature.
    let args = (f.token.address.clone(), thief.clone(), 100_i128).into_val(&f.env);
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
        .try_withdraw(&f.token.address, &thief, &100);
    assert!(stolen.is_err());
    assert_eq!(f.token.balance(&thief), 0);
    assert_eq!(f.treasury.balance(&f.token.address), 1_000);
}

#[test]
fn the_admin_can_hand_operation_to_another_key() {
    let f = setup();
    let hot = Address::generate(&f.env);
    assert!(f.treasury.try_set_operator(&hot).is_err()); // not signed by the admin
    f.treasury.mock_all_auths().set_operator(&hot);
    assert_eq!(f.treasury.operator(), hot);
    assert_eq!(f.treasury.admin(), f.admin);
}

#[test]
fn upgrade_requires_admin() {
    let f = setup();
    let hash = BytesN::from_array(&f.env, &[7; 32]);
    assert!(f.treasury.try_upgrade(&hash).is_err());
}
