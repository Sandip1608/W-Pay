use super::*;
use ml_dsa::{MlDsa65, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Vec,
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
    /// The salt of invoice number `n` in these tests.
    fn salt(&self, n: u64) -> BytesN<32> {
        let mut bytes = [0u8; 32];
        bytes[24..].copy_from_slice(&n.to_be_bytes());
        BytesN::from_array(&self.env, &bytes)
    }
    /// The id of invoice number `n`: the hash of the usual terms and that invoice's salt, as
    /// the contract requires of every new invoice.
    fn id(&self, n: u64) -> u64 {
        self.treasury.id_for(&self.terms(), &self.salt(n))
    }
    /// Records a deposit for invoice number `n`. With a watchtower appointed, the watchtower
    /// notes the same deposit first, as it would after seeing the transfer.
    fn credit(&self, n: u64, amount: i128, reference: u8) -> bool {
        self.credit_earned(n, amount, reference, 0)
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
    let invoice = f.treasury.invoice(&f.id(7)).unwrap();
    assert_eq!(invoice.recipients, f.terms());
    assert_eq!(
        (invoice.credited, invoice.paid_out, invoice.refunded),
        (400, 0, 0)
    );
    assert_eq!(f.treasury.allocated(&f.token.address), 400);
    assert_eq!(f.treasury.paid_by(&f.id(7), &f.payer), 400);
}

#[test]
fn the_same_deposit_cannot_be_credited_twice() {
    let f = setup();
    assert!(f.credit(7, 400, 1));
    assert!(!f.credit(7, 400, 1)); // a retry of the same reference changes nothing
    assert_eq!(f.treasury.invoice(&f.id(7)).unwrap().credited, 400);
    assert_eq!(f.treasury.allocated(&f.token.address), 400);
}

#[test]
fn terms_cannot_be_changed_by_a_later_credit() {
    let f = setup();
    assert!(f.credit(7, 400, 1));
    let thief = Address::generate(&f.env);
    let other = vec![&f.env, (thief.clone(), 10_000_u32)];
    let res = f.treasury.mock_all_auths().try_credit(
        &f.id(7),
        &f.token.address,
        &other,
        &f.payer,
        &100,
        &f.reference(2),
        &0,
        &f.salt(7),
    );
    assert_eq!(res, Err(Ok(Error::TermsMismatch.into())));
    assert_eq!(f.treasury.invoice(&f.id(7)).unwrap().recipients, f.terms());
}

#[test]
fn terms_must_add_up_to_exactly_one_hundred_percent() {
    let f = setup();
    for bad in [
        vec![&f.env, (f.merchant.clone(), 9_999_u32)],
        vec![
            &f.env,
            (f.merchant.clone(), 6_000_u32),
            (f.partner.clone(), 5_000_u32),
        ],
        Vec::new(&f.env),
    ] {
        let res = f.treasury.mock_all_auths().try_credit(
            &f.id(9),
            &f.token.address,
            &bad,
            &f.payer,
            &100,
            &f.reference(3),
            &0,
            &f.salt(9),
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
        &f.id(2),
        &f.token.address,
        &f.terms(),
        &f.payer,
        &200,
        &f.reference(2),
        &0,
        &f.salt(2),
    );
    assert_eq!(res, Err(Ok(Error::InsufficientUnallocated.into())));
}

#[test]
fn settle_pays_the_recorded_recipients_in_their_shares() {
    let f = setup();
    f.credit(7, 1_000, 1);
    f.treasury.mock_all_auths().settle(&f.id(7), &1_000);
    assert_eq!(f.token.balance(&f.merchant), 875);
    assert_eq!(f.token.balance(&f.partner), 100);
    assert_eq!(f.token.balance(&f.platform), 25);
    assert_eq!(f.treasury.balance(&f.token.address), 0);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
    assert_eq!(f.treasury.invoice(&f.id(7)).unwrap().paid_out, 1_000);
}

#[test]
fn rounding_goes_to_the_first_recipient_and_nothing_is_lost() {
    let f = setup();
    f.credit(7, 999, 1);
    f.treasury.mock_all_auths().settle(&f.id(7), &999);
    // partner floor(99.9) = 99, platform floor(24.975) = 24, merchant gets the rest.
    assert_eq!(f.token.balance(&f.partner), 99);
    assert_eq!(f.token.balance(&f.platform), 24);
    assert_eq!(f.token.balance(&f.merchant), 876);
}

#[test]
fn settle_cannot_exceed_what_the_invoice_has_left() {
    let f = setup();
    f.credit(7, 400, 1);
    f.treasury.mock_all_auths().settle(&f.id(7), &300);
    let res = f.treasury.mock_all_auths().try_settle(&f.id(7), &101);
    assert_eq!(res, Err(Ok(Error::ExceedsAvailable.into())));
    // Another invoice's money is out of reach too, and an unknown invoice has none.
    assert_eq!(
        f.treasury.mock_all_auths().try_settle(&f.id(8), &1),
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
        f.treasury
            .mock_all_auths()
            .try_refund(&f.id(7), &stranger, &1),
        Err(Ok(Error::NotRefundable.into()))
    );
    f.treasury.mock_all_auths().refund(&f.id(7), &f.payer, &150);
    assert_eq!(f.token.balance(&f.payer), 150);
    assert_eq!(f.treasury.paid_by(&f.id(7), &f.payer), 250);
    assert_eq!(f.treasury.allocated(&f.token.address), 250);
    assert_eq!(
        f.treasury
            .mock_all_auths()
            .try_refund(&f.id(7), &f.payer, &251),
        Err(Ok(Error::ExceedsAvailable.into()))
    );
    // What was refunded can no longer be paid out.
    assert_eq!(
        f.treasury.mock_all_auths().try_settle(&f.id(7), &251),
        Err(Ok(Error::ExceedsAvailable.into()))
    );
    f.treasury.mock_all_auths().settle(&f.id(7), &250);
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
    assert!(f.treasury.try_settle(&f.id(7), &100).is_err());
    assert!(f.treasury.try_refund(&f.id(7), &f.payer, &100).is_err());
    assert!(f
        .treasury
        .try_withdraw(&f.token.address, &thief, &100)
        .is_err());
    assert!(f
        .treasury
        .try_credit(
            &f.id(8),
            &f.token.address,
            &f.terms(),
            &thief,
            &100,
            &f.reference(9),
            &0,
            &f.salt(8),
        )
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

const DAY_SECONDS: u64 = 24 * 3600;

fn at(f: &Fixture, seconds: u64) {
    use soroban_sdk::testutils::Ledger as _;
    f.env.ledger().with_mut(|l| l.timestamp = seconds);
}

/// Calls `reclaim` signed by `who` alone: no operator, no admin.
fn reclaim_as(f: &Fixture, who: &Address, id: u64) -> Result<i128, Error> {
    let id = f.id(id);
    let result = f
        .treasury
        .mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "reclaim",
                args: (id, who.clone()).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_reclaim(&id, who);
    match result {
        Ok(Ok(amount)) => Ok(amount),
        Err(Ok(error)) => Err([
            Error::NotRefundable,
            Error::OperatorActive,
            Error::UnknownInvoice,
        ]
        .into_iter()
        .find(|known| error == soroban_sdk::Error::from_contract_error(*known as u32))
        .unwrap_or_else(|| panic!("unexpected contract error: {error:?}"))),
        other => panic!("unexpected result: {other:?}"),
    }
}

#[test]
fn a_payer_cannot_reclaim_while_the_operator_is_alive() {
    let f = setup();
    at(&f, 1_000_000);
    assert_eq!(f.treasury.reclaim_after(), 14 * DAY_SECONDS);
    f.credit(7, 100, 1);
    assert_eq!(f.treasury.last_seen(), 1_000_000);
    // One second short of fourteen days of silence.
    at(&f, 1_000_000 + 14 * DAY_SECONDS - 1);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::OperatorActive));
    assert_eq!(f.token.balance(&f.payer), 0);
}

#[test]
fn after_the_silence_a_payer_takes_back_exactly_what_it_paid_with_only_its_own_signature() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit(7, 100, 1);
    at(&f, 1_000_000 + 14 * DAY_SECONDS);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(100));
    assert_eq!(f.token.balance(&f.payer), 100);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
    let invoice = f.treasury.invoice(&f.id(7)).unwrap();
    assert_eq!(
        (invoice.credited, invoice.paid_out, invoice.refunded),
        (100, 0, 100)
    );
    assert_eq!(f.treasury.paid_by(&f.id(7), &f.payer), 0);
    // Nothing is left to take a second time.
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::NotRefundable));
    assert_eq!(f.token.balance(&f.payer), 100);
}

#[test]
fn reclaim_reaches_only_the_callers_own_payment_and_only_what_the_invoice_still_holds() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit(7, 100, 1);
    f.treasury.mock_all_auths().settle(&f.id(7), &60);
    at(&f, 1_000_000 + 30 * DAY_SECONDS);
    // Someone who never paid this invoice gets nothing, even though it still holds 40.
    let stranger = Address::generate(&f.env);
    assert_eq!(reclaim_as(&f, &stranger, 7), Err(Error::NotRefundable));
    assert_eq!(reclaim_as(&f, &stranger, 999), Err(Error::UnknownInvoice));
    // The payer paid 100, but 60 already went to the recipients: 40 comes back.
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(40));
    assert_eq!(f.token.balance(&f.payer), 40);
    assert_eq!(f.token.balance(&f.treasury.address), 1_000 - 60 - 40);
}

#[test]
fn reclaim_needs_the_payers_signature() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit(7, 100, 1);
    at(&f, 1_000_000 + 30 * DAY_SECONDS);
    // A stranger asks for the payer's money to be sent to the payer: still refused without the payer.
    let stranger = Address::generate(&f.env);
    let forged = f
        .treasury
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "reclaim",
                args: (7_u64, f.payer.clone()).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_reclaim(&f.id(7), &f.payer);
    assert!(forged.is_err());
    assert_eq!(f.token.balance(&f.payer), 0);
}

#[test]
fn any_operator_activity_or_a_heartbeat_closes_the_door_again() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit(7, 100, 1);
    // Thirteen days later the operator credits another invoice: the clock starts again.
    at(&f, 1_000_000 + 13 * DAY_SECONDS);
    f.credit(8, 50, 2);
    assert_eq!(f.treasury.last_seen(), 1_000_000 + 13 * DAY_SECONDS);
    at(&f, 1_000_000 + 20 * DAY_SECONDS);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::OperatorActive));
    // A heartbeat alone does the same, with nothing else to do.
    at(&f, 1_000_000 + 26 * DAY_SECONDS);
    f.treasury.mock_all_auths().heartbeat();
    at(&f, 1_000_000 + 39 * DAY_SECONDS);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::OperatorActive));
    at(&f, 1_000_000 + 40 * DAY_SECONDS);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(100));
}

#[test]
fn a_busy_operator_is_never_counted_as_silent() {
    let f = setup();
    f.treasury.mock_all_auths().set_reclaim_after(&800);
    at(&f, 1_000_000);
    f.credit(7, 100, 1);
    // A call every 90 seconds for an hour: the record is refreshed often enough (every 100 s at
    // most) that 800 seconds of "silence" never builds up.
    for step in 1..=40_u64 {
        at(&f, 1_000_000 + step * 90);
        f.credit(100 + step, 1, (step + 10) as u8);
        assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::OperatorActive));
        assert!(1_000_000 + step * 90 - f.treasury.last_seen() < 100 + 90);
    }
}

#[test]
fn a_treasury_whose_operator_was_never_recorded_is_not_treated_as_abandoned() {
    let f = setup();
    at(&f, 500 * DAY_SECONDS);
    assert_eq!(f.treasury.last_seen(), 0);
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::OperatorActive));
}

#[test]
fn only_the_admin_sets_the_period_and_only_within_bounds() {
    let f = setup();
    f.treasury.mock_all_auths().set_reclaim_after(&3_600);
    assert_eq!(f.treasury.reclaim_after(), 3_600);
    assert!(f
        .treasury
        .mock_all_auths()
        .try_set_reclaim_after(&299)
        .is_err());
    assert!(f
        .treasury
        .mock_all_auths()
        .try_set_reclaim_after(&(90 * DAY_SECONDS + 1))
        .is_err());
    let stranger = Address::generate(&f.env);
    let forged = f
        .treasury
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "set_reclaim_after",
                args: (300_u64,).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_set_reclaim_after(&300);
    assert!(forged.is_err());
    assert_eq!(f.treasury.reclaim_after(), 3_600);
}

impl Fixture<'_> {
    /// A credit that also reports how much of the invoice is owed to its recipients.
    fn credit_earned(&self, n: u64, amount: i128, reference: u8, earned: i128) -> bool {
        let all = self.treasury.mock_all_auths();
        if self.treasury.watchtower().is_some() {
            all.note(
                &self.id(n),
                &self.token.address,
                &self.payer,
                &amount,
                &self.reference(reference),
            );
        }
        all.credit(
            &self.id(n),
            &self.token.address,
            &self.terms(),
            &self.payer,
            &amount,
            &self.reference(reference),
            &earned,
            &self.salt(n),
        )
    }
}

const SILENT: u64 = 1_000_000 + 14 * DAY_SECONDS;

#[test]
fn after_the_silence_recipients_collect_what_was_earned_and_the_payer_only_the_rest() {
    let f = setup();
    at(&f, 1_000_000);
    // The customer paid 120 for a 100 invoice: 100 is the recipients', 20 is still the payer's.
    f.credit_earned(7, 120, 1, 100);
    assert_eq!(f.treasury.invoice(&f.id(7)).unwrap().earned, 100);
    let all = f.treasury.mock_all_auths();
    // Neither side can act while the operator is alive.
    assert_eq!(
        all.try_collect(&f.id(7), &f.merchant),
        Err(Ok(Error::OperatorActive.into()))
    );
    at(&f, SILENT);
    // Someone who is not a recipient cannot trigger a payout.
    let stranger = Address::generate(&f.env);
    assert_eq!(
        all.try_collect(&f.id(7), &stranger),
        Err(Ok(Error::NotRefundable.into()))
    );
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(20));
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::NotRefundable));
    // Any one recipient triggers the payout for all of them, in the recorded shares.
    assert_eq!(all.collect(&f.id(7), &f.partner), 100);
    assert_eq!(f.token.balance(&f.merchant), 87 + 1);
    assert_eq!(f.token.balance(&f.partner), 10);
    assert_eq!(f.token.balance(&f.platform), 2);
    assert_eq!(f.token.balance(&f.payer), 20);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
    assert_eq!(
        all.try_collect(&f.id(7), &f.merchant),
        Err(Ok(Error::ExceedsAvailable.into()))
    );
}

#[test]
fn it_makes_no_difference_which_side_goes_first() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit_earned(7, 120, 1, 100);
    at(&f, SILENT);
    assert_eq!(
        f.treasury.mock_all_auths().collect(&f.id(7), &f.merchant),
        100
    );
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(20));
    assert_eq!(f.token.balance(&f.treasury.address), 1_000 - 120);
}

#[test]
fn what_was_already_paid_out_or_refunded_is_not_owed_twice() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit_earned(7, 100, 1, 100);
    let all = f.treasury.mock_all_auths();
    all.settle(&f.id(7), &60);
    f.credit_earned(8, 100, 2, 100);
    all.refund(&f.id(8), &f.payer, &30);
    at(&f, SILENT);
    // Invoice 7: 100 earned, 60 already paid: 40 left for the recipients, nothing for the payer.
    assert_eq!(reclaim_as(&f, &f.payer, 7), Err(Error::NotRefundable));
    assert_eq!(all.collect(&f.id(7), &f.merchant), 40);
    // Invoice 8: 30 went back to the payer, so it holds 70 and cannot owe more than that.
    assert_eq!(all.collect(&f.id(8), &f.merchant), 70);
    assert_eq!(reclaim_as(&f, &f.payer, 8), Err(Error::NotRefundable));
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
}

#[test]
fn the_operator_can_report_earnings_without_a_deposit() {
    let f = setup();
    at(&f, 1_000_000);
    // A prepaid tab: 100 put in, nothing spent yet.
    f.credit_earned(7, 100, 1, 0);
    f.treasury.mock_all_auths().confirm(&f.id(7), &30);
    assert!(f.treasury.try_confirm(&f.id(7), &50).is_err());
    at(&f, SILENT);
    assert_eq!(
        f.treasury.mock_all_auths().collect(&f.id(7), &f.merchant),
        30
    );
    assert_eq!(reclaim_as(&f, &f.payer, 7), Ok(70));
}

#[test]
fn collect_needs_the_recipients_signature() {
    let f = setup();
    at(&f, 1_000_000);
    f.credit_earned(7, 100, 1, 100);
    at(&f, SILENT);
    assert!(f.treasury.try_collect(&f.id(7), &f.merchant).is_err());
    assert_eq!(f.token.balance(&f.merchant), 0);
}

#[test]
fn records_written_before_earned_existed_still_work() {
    let f = setup();
    at(&f, 1_000_000);
    let id = f.id(7);
    f.env.as_contract(&f.treasury.address, || {
        f.env.storage().persistent().set(
            &DataKey::Invoice(id),
            &InvoiceV1 {
                token: f.token.address.clone(),
                recipients: f.terms(),
                credited: 100,
                paid_out: 0,
                refunded: 0,
            },
        );
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Allocated(f.token.address.clone()), &100_i128);
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Payer(id, f.payer.clone()), &100_i128);
    });
    let old = f.treasury.invoice(&f.id(7)).unwrap();
    assert_eq!((old.credited, old.earned), (100, 0));
    // A new credit, a payout and a refund all work on it and move it to the current shape.
    f.credit_earned(7, 50, 1, 120);
    let all = f.treasury.mock_all_auths();
    all.settle(&f.id(7), &100);
    all.refund(&f.id(7), &f.payer, &30);
    let now = f.treasury.invoice(&f.id(7)).unwrap();
    assert_eq!(
        (now.credited, now.paid_out, now.refunded, now.earned),
        (150, 100, 30, 120)
    );
    assert_eq!(f.treasury.allocated(&f.token.address), 20);
}

fn appoint_watchtower(f: &Fixture) -> Address {
    let watchtower = Address::generate(&f.env);
    f.treasury.mock_all_auths().set_watchtower(&watchtower);
    watchtower
}

#[test]
fn a_deposit_the_operator_never_recorded_goes_back_to_its_sender_through_a_note() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    all.heartbeat();
    // Without a watchtower nobody can note anything.
    assert_eq!(
        all.try_note(&f.id(9), &f.token.address, &f.payer, &50, &f.reference(1)),
        Err(Ok(Error::UnknownNote.into()))
    );
    appoint_watchtower(&f);
    // The operator stops; a deposit of 50 arrives afterwards and the watchtower notes it.
    at(&f, 1_000_000 + 3_600);
    assert!(all.note(&f.id(9), &f.token.address, &f.payer, &50, &f.reference(1)));
    assert!(!all.note(&f.id(9), &f.token.address, &f.payer, &50, &f.reference(1)));
    assert_eq!(f.treasury.noted(&f.reference(1)).unwrap().amount, 50);
    // A note moves nothing and credits no invoice; it only marks the money as its sender's.
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
    assert_eq!(f.treasury.pending(&f.token.address), 50);
    assert_eq!(
        all.try_reclaim_noted(&f.reference(1)),
        Err(Ok(Error::OperatorActive.into()))
    );
    at(&f, SILENT);
    assert_eq!(all.reclaim_noted(&f.reference(1)), 50);
    assert_eq!(f.token.balance(&f.payer), 50);
    assert_eq!(
        all.try_reclaim_noted(&f.reference(1)),
        Err(Ok(Error::UnknownNote.into()))
    );
    assert_eq!(f.token.balance(&f.payer), 50);
}

#[test]
fn only_the_watchtower_notes_and_only_the_sender_takes_the_deposit_back() {
    let f = setup();
    at(&f, 1_000_000);
    f.treasury.mock_all_auths().heartbeat();
    let watchtower = appoint_watchtower(&f);
    let sign = |who: &Address| {
        f.treasury
            .mock_auths(&[MockAuth {
                address: who,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury.address,
                    fn_name: "note",
                    args: (
                        f.id(9),
                        f.token.address.clone(),
                        f.payer.clone(),
                        50_i128,
                        f.reference(1),
                    )
                        .into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_note(&f.id(9), &f.token.address, &f.payer, &50, &f.reference(1))
    };
    // Not the payer, not even the admin (who is the operator here): only the watchtower.
    assert!(sign(&f.payer).is_err());
    assert!(sign(&f.admin).is_err());
    assert_eq!(sign(&watchtower), Ok(Ok(true)));
    at(&f, SILENT);
    // Without the sender's signature the note pays nobody.
    assert!(f.treasury.try_reclaim_noted(&f.reference(1)).is_err());
    assert_eq!(f.token.balance(&f.payer), 0);
}

#[test]
fn a_note_is_void_once_the_operator_has_dealt_with_the_deposit() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    appoint_watchtower(&f);
    all.heartbeat();
    all.note(&f.id(7), &f.token.address, &f.payer, &50, &f.reference(1));
    all.note(&f.id(8), &f.token.address, &f.payer, &40, &f.reference(2));
    // The operator was only slow: it credits the first deposit and returns the second.
    f.credit_earned(7, 50, 1, 50);
    all.give_back(&f.token.address, &f.payer, &40, &f.reference(2));
    assert!(f.treasury.handled(&f.reference(1)) && f.treasury.handled(&f.reference(2)));
    assert_eq!(f.token.balance(&f.payer), 40);
    // And a deposit already dealt with cannot be noted at all.
    assert!(!all.note(&f.id(7), &f.token.address, &f.payer, &50, &f.reference(1)));
    at(&f, SILENT);
    assert_eq!(
        all.try_reclaim_noted(&f.reference(1)),
        Err(Ok(Error::AlreadyHandled.into()))
    );
    assert_eq!(
        all.try_reclaim_noted(&f.reference(2)),
        Err(Ok(Error::AlreadyHandled.into()))
    );
    assert_eq!(f.token.balance(&f.payer), 40);
}

#[test]
fn a_note_can_never_reach_money_credited_to_invoices() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    appoint_watchtower(&f);
    // Everything the treasury holds is credited to an invoice.
    f.credit_earned(7, 1_000, 1, 1_000);
    // A dishonest watchtower notes a deposit that never happened, for its own friend.
    let friend = Address::generate(&f.env);
    all.note(&f.id(9), &f.token.address, &friend, &50, &f.reference(2));
    at(&f, SILENT);
    assert_eq!(
        all.try_reclaim_noted(&f.reference(2)),
        Err(Ok(Error::InsufficientUnallocated.into()))
    );
    assert_eq!(f.token.balance(&friend), 0);
    assert_eq!(all.collect(&f.id(7), &f.merchant), 1_000);
}

#[test]
fn an_operator_that_comes_back_cannot_return_a_deposit_its_sender_already_took_back() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    appoint_watchtower(&f);
    all.heartbeat();
    all.note(&f.id(9), &f.token.address, &f.payer, &50, &f.reference(1));
    at(&f, SILENT);
    assert_eq!(all.reclaim_noted(&f.reference(1)), 50);
    // The operator returns and, not knowing, tries to refund or credit the same deposit.
    assert_eq!(
        all.try_give_back(&f.token.address, &f.payer, &50, &f.reference(1)),
        Err(Ok(Error::AlreadyHandled.into()))
    );
    assert!(!f.credit_earned(9, 50, 1, 50));
    assert_eq!(f.token.balance(&f.payer), 50);
    assert_eq!(f.treasury.allocated(&f.token.address), 0);
}

/// An ML-DSA-65 key pair made from a seed, standing in for the guardian's offline key.
struct Guardian(u8);

impl Guardian {
    fn key(&self, env: &Env) -> BytesN<1952> {
        let signing = SigningKey::<MlDsa65>::from_seed(&[self.0; 32].into());
        let encoded = signing.expanded_key().verifying_key().encode();
        BytesN::from_array(env, &encoded.as_slice().try_into().unwrap())
    }
    fn sign_with(&self, env: &Env, message: &Bytes, context: &[u8]) -> BytesN<3309> {
        let mut bytes = [0u8; 256];
        let bytes = &mut bytes[..message.len() as usize];
        message.copy_into_slice(bytes);
        let signing = SigningKey::<MlDsa65>::from_seed(&[self.0; 32].into());
        let signature = signing
            .expanded_key()
            .sign_deterministic(bytes, context)
            .unwrap();
        BytesN::from_array(env, &signature.encode().as_slice().try_into().unwrap())
    }
    fn sign(&self, env: &Env, message: &Bytes) -> BytesN<3309> {
        self.sign_with(env, message, GUARDIAN_CONTEXT)
    }
    /// The guardian's approval of the next `action` on `subject`, as the contract words it.
    fn approve(&self, f: &Fixture, action: u8, subject: &BytesN<32>) -> BytesN<3309> {
        let message = f.treasury.guardian_message(&(action as u32), subject);
        self.sign(&f.env, &message)
    }
}

fn key_hash(env: &Env, key: &BytesN<1952>) -> BytesN<32> {
    env.crypto().sha256(&key.clone().into()).into()
}

/// The smallest contract the network accepts: an empty WebAssembly module with the one section
/// a contract must carry, saying it was built for protocol 30.
const OTHER_CODE: &[u8] = b"\0asm\x01\0\0\0\x00\x1e\x11contractenvmetav0\0\0\0\0\0\0\0\x1e\0\0\0\0";

/// Uploads it, so there is real code to upgrade to.
fn other_code(env: &Env) -> BytesN<32> {
    env.deployer().upload_contract_wasm(OTHER_CODE)
}

#[test]
fn only_the_admin_sets_a_guardian_and_only_once() {
    let f = setup();
    let guardian = Guardian(1);
    assert_eq!(f.treasury.guardian(), None);
    assert!(f.treasury.try_set_guardian(&guardian.key(&f.env)).is_err()); // not signed by the admin
    let all = f.treasury.mock_all_auths();
    all.set_guardian(&guardian.key(&f.env));
    assert_eq!(
        f.treasury.guardian(),
        Some(key_hash(&f.env, &guardian.key(&f.env)))
    );
    // The admin cannot swap the guardian for a key of its own choosing.
    assert_eq!(
        all.try_set_guardian(&Guardian(2).key(&f.env)),
        Err(Ok(Error::GuardianRequired.into()))
    );
}

#[test]
fn with_a_guardian_the_admin_alone_can_no_longer_change_the_code() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let code = other_code(&f.env);
    all.set_guardian(&Guardian(1).key(&f.env));
    assert_eq!(
        all.try_upgrade(&code),
        Err(Ok(Error::GuardianRequired.into()))
    );
}

#[test]
fn the_code_changes_with_the_admin_and_the_guardians_signature_on_that_exact_code() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let guardian = Guardian(1);
    let key = guardian.key(&f.env);
    let code = other_code(&f.env);
    all.set_guardian(&key);
    let signature = guardian.approve(&f, APPROVE_UPGRADE, &code);

    // The guardian's signature without the admin's is not enough.
    assert!(f
        .treasury
        .try_upgrade_signed(&code, &key, &signature)
        .is_err());
    // Nor is it an approval of any other code.
    let another = BytesN::from_array(&f.env, &[9; 32]);
    assert!(all.try_upgrade_signed(&another, &key, &signature).is_err());
    assert_eq!(f.treasury.guardian_nonce(), 0);

    all.upgrade_signed(&code, &key, &signature);
}

#[test]
fn a_key_that_is_not_the_guardians_approves_nothing() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let code = other_code(&f.env);
    let thief = Guardian(2);
    // No guardian set: there is nothing to sign for.
    let signature = thief.approve(&f, APPROVE_UPGRADE, &code);
    assert_eq!(
        all.try_upgrade_signed(&code, &thief.key(&f.env), &signature),
        Err(Ok(Error::NotGuardian.into()))
    );
    all.set_guardian(&Guardian(1).key(&f.env));
    // The thief's own key, validly signing the right message.
    assert_eq!(
        all.try_upgrade_signed(&code, &thief.key(&f.env), &signature),
        Err(Ok(Error::NotGuardian.into()))
    );
    // The guardian's key with the thief's signature.
    assert!(all
        .try_upgrade_signed(&code, &Guardian(1).key(&f.env), &signature)
        .is_err());
}

#[test]
fn a_guardian_signature_is_for_one_use_one_purpose_and_this_treasury_only() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let guardian = Guardian(1);
    let key = guardian.key(&f.env);
    let code = other_code(&f.env);
    all.set_guardian(&key);

    // Signed with another context string, as a signature made for something else would be.
    let message = f
        .treasury
        .guardian_message(&(APPROVE_UPGRADE as u32), &code);
    let elsewhere = guardian.sign_with(&f.env, &message, b"another application");
    assert!(all.try_upgrade_signed(&code, &key, &elsewhere).is_err());

    // An approval of a new guardian is not an approval of new code, even for the same 32 bytes.
    let as_guardian = guardian.approve(&f, APPROVE_GUARDIAN, &code);
    assert!(all.try_upgrade_signed(&code, &key, &as_guardian).is_err());

    // An approval made for another treasury with the same guardian does not work here.
    let twin = TreasuryClient::new(&f.env, &f.env.register(Treasury, (f.admin.clone(),)));
    twin.mock_all_auths().set_guardian(&key);
    let for_twin = guardian.sign(
        &f.env,
        &twin.guardian_message(&(APPROVE_UPGRADE as u32), &code),
    );
    assert!(all.try_upgrade_signed(&code, &key, &for_twin).is_err());

    // And each approval is used up: the same signature does not rotate the guardian twice.
    let next = Guardian(3);
    let subject = key_hash(&f.env, &next.key(&f.env));
    let rotation = guardian.approve(&f, APPROVE_GUARDIAN, &subject);
    all.rotate_guardian(&key, &rotation, &next.key(&f.env));
    assert_eq!(f.treasury.guardian_nonce(), 1);
    assert_eq!(f.treasury.guardian(), Some(subject));
    assert!(all
        .try_rotate_guardian(&key, &rotation, &next.key(&f.env))
        .is_err());
}

#[test]
fn the_guardian_is_replaced_only_with_its_own_signature_and_the_old_key_then_stops_working() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let old = Guardian(1);
    let new = Guardian(2);
    let code = other_code(&f.env);
    all.set_guardian(&old.key(&f.env));
    let subject = key_hash(&f.env, &new.key(&f.env));

    // The new key cannot appoint itself, and the guardian's approval needs the admin as well.
    let by_new = new.approve(&f, APPROVE_GUARDIAN, &subject);
    assert_eq!(
        all.try_rotate_guardian(&new.key(&f.env), &by_new, &new.key(&f.env)),
        Err(Ok(Error::NotGuardian.into()))
    );
    let by_old = old.approve(&f, APPROVE_GUARDIAN, &subject);
    assert!(f
        .treasury
        .try_rotate_guardian(&old.key(&f.env), &by_old, &new.key(&f.env))
        .is_err());

    all.rotate_guardian(&old.key(&f.env), &by_old, &new.key(&f.env));
    let stale = old.approve(&f, APPROVE_UPGRADE, &code);
    assert_eq!(
        all.try_upgrade_signed(&code, &old.key(&f.env), &stale),
        Err(Ok(Error::NotGuardian.into()))
    );
    let fresh = new.approve(&f, APPROVE_UPGRADE, &code);
    all.upgrade_signed(&code, &new.key(&f.env), &fresh);
}

#[test]
fn the_signed_bytes_name_the_network_the_treasury_the_nonce_the_action_and_the_subject() {
    let f = setup();
    let subject = BytesN::from_array(&f.env, &[5; 32]);
    let message = f.treasury.guardian_message(&1, &subject);
    let mut expected = Bytes::from_array(&f.env, &f.env.ledger().network_id().to_array());
    expected.append(&f.treasury.address.clone().to_xdr(&f.env));
    expected.extend_from_array(&0u64.to_be_bytes());
    expected.push_back(1);
    expected.extend_from_array(&[5; 32]);
    assert_eq!(message, expected);
    assert_eq!(message.len(), 113);
}

#[test]
fn a_treasury_without_a_guardian_upgrades_as_before() {
    let f = setup();
    let code = other_code(&f.env);
    f.treasury.mock_all_auths().upgrade(&code);
}

/// Another invoice's terms: everything to one address.
fn all_to(env: &Env, who: &Address) -> Vec<(Address, u32)> {
    vec![env, (who.clone(), 10_000_u32)]
}

#[test]
fn an_invoice_id_is_the_hash_of_its_terms_so_nobody_can_record_other_recipients_for_it() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let thief = Address::generate(&f.env);
    let mine = all_to(&f.env, &thief);
    // The address a buyer paid carries f.id(7). Recording that deposit with other recipients,
    // whatever salt is offered, is refused: those terms hash to another id.
    for salt in [
        f.salt(7),
        f.salt(8),
        BytesN::from_array(&f.env, &[0xAB; 32]),
    ] {
        assert_eq!(
            all.try_credit(
                &f.id(7),
                &f.token.address,
                &mine,
                &f.payer,
                &100,
                &f.reference(1),
                &0,
                &salt
            ),
            Err(Ok(Error::IdNotBound.into()))
        );
    }
    // The same recipients in other shares, or in another order, are other terms too.
    let reshuffled = vec![
        &f.env,
        (f.partner.clone(), 1_000_u32),
        (f.merchant.clone(), 8_750_u32),
        (f.platform.clone(), 250_u32),
    ];
    assert_eq!(
        all.try_credit(
            &f.id(7),
            &f.token.address,
            &reshuffled,
            &f.payer,
            &100,
            &f.reference(1),
            &0,
            &f.salt(7)
        ),
        Err(Ok(Error::IdNotBound.into()))
    );
    // The right terms with the wrong salt do not make this id either.
    assert_eq!(
        all.try_credit(
            &f.id(7),
            &f.token.address,
            &f.terms(),
            &f.payer,
            &100,
            &f.reference(1),
            &0,
            &f.salt(8)
        ),
        Err(Ok(Error::IdNotBound.into()))
    );
    assert!(f.credit(7, 100, 1));
    assert_eq!(f.treasury.invoice(&f.id(7)).unwrap().recipients, f.terms());
    assert_eq!(f.token.balance(&thief), 0);
}

#[test]
fn the_id_changes_with_the_terms_and_with_the_salt_and_is_the_same_for_anyone_who_asks() {
    let f = setup();
    let thief = Address::generate(&f.env);
    assert_eq!(f.id(7), f.treasury.id_for(&f.terms(), &f.salt(7)));
    assert_ne!(f.id(7), f.id(8));
    assert_ne!(
        f.id(7),
        f.treasury.id_for(&all_to(&f.env, &thief), &f.salt(7))
    );
    // Written out: the first eight bytes of SHA-256(domain, terms as XDR, salt).
    let mut bytes = Bytes::from_slice(&f.env, b"w-pay invoice id v1");
    bytes.append(&f.terms().to_xdr(&f.env));
    bytes.extend_from_array(&f.salt(7).to_array());
    let digest = f.env.crypto().sha256(&bytes).to_array();
    assert_eq!(f.id(7), u64::from_be_bytes(digest[..8].try_into().unwrap()));
}

#[test]
fn with_a_watchtower_the_operator_cannot_record_a_deposit_the_watchtower_has_not_noted() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    appoint_watchtower(&f);
    let record = |n: u64, from: &Address, amount: i128| {
        all.try_credit(
            &f.id(n),
            &f.token.address,
            &f.terms(),
            from,
            &amount,
            &f.reference(1),
            &0,
            &f.salt(n),
        )
    };
    assert_eq!(record(7, &f.payer, 100), Err(Ok(Error::NotAttested.into())));
    // The watchtower saw 100 arrive from the payer for invoice 7.
    all.note(&f.id(7), &f.token.address, &f.payer, &100, &f.reference(1));
    let thief = Address::generate(&f.env);
    // The operator cannot say it was for another invoice,
    assert_eq!(record(8, &f.payer, 100), Err(Ok(Error::NotAttested.into())));
    // nor that someone else sent it, which would make that someone refundable,
    assert_eq!(record(7, &thief, 100), Err(Ok(Error::NotAttested.into())));
    // nor that it was more or less,
    assert_eq!(record(7, &f.payer, 101), Err(Ok(Error::NotAttested.into())));
    assert_eq!(record(7, &f.payer, 99), Err(Ok(Error::NotAttested.into())));
    // nor that it came in another asset.
    let other = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    assert_eq!(
        all.try_credit(
            &f.id(7),
            &other.address(),
            &f.terms(),
            &f.payer,
            &100,
            &f.reference(1),
            &0,
            &f.salt(7)
        ),
        Err(Ok(Error::NotAttested.into()))
    );
    // What both say is recorded.
    assert_eq!(record(7, &f.payer, 100), Ok(Ok(true)));
    assert_eq!(f.treasury.paid_by(&f.id(7), &f.payer), 100);
    assert_eq!(f.treasury.paid_by(&f.id(7), &thief), 0);
}

#[test]
fn a_deposit_nobody_recorded_is_out_of_the_operators_reach() {
    let f = setup();
    appoint_watchtower(&f);
    let hot = Address::generate(&f.env);
    f.treasury.mock_all_auths().set_operator(&hot);
    let thief = Address::generate(&f.env);
    // 1,000 sits in the treasury, credited to no invoice: deposits not recorded yet.
    // Withdrawing it is the admin's call, not the operator's.
    let withdrawn = f
        .treasury
        .mock_auths(&[MockAuth {
            address: &hot,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "withdraw",
                args: (f.token.address.clone(), thief.clone(), 100_i128).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_withdraw(&f.token.address, &thief, &100);
    assert!(withdrawn.is_err());
    // "Returning" a deposit the watchtower has not noted is refused,
    let returned = f
        .treasury
        .mock_auths(&[MockAuth {
            address: &hot,
            invoke: &MockAuthInvoke {
                contract: &f.treasury.address,
                fn_name: "give_back",
                args: (
                    f.token.address.clone(),
                    thief.clone(),
                    100_i128,
                    f.reference(1),
                )
                    .into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .try_give_back(&f.token.address, &thief, &100, &f.reference(1));
    assert_eq!(returned, Err(Ok(Error::NotAttested.into())));
    // and one it has noted goes back only to the sender it noted, never more than it sent.
    let all = f.treasury.mock_all_auths();
    all.note(&0, &f.token.address, &f.payer, &100, &f.reference(1));
    assert_eq!(
        all.try_give_back(&f.token.address, &thief, &100, &f.reference(1)),
        Err(Ok(Error::NotAttested.into()))
    );
    assert_eq!(
        all.try_give_back(&f.token.address, &f.payer, &101, &f.reference(1)),
        Err(Ok(Error::NotAttested.into()))
    );
    // Recording it for an invoice that pays the thief fails too: the note names no such invoice.
    let mine = all_to(&f.env, &thief);
    let salt = f.salt(1);
    assert_eq!(
        all.try_credit(
            &f.treasury.id_for(&mine, &salt),
            &f.token.address,
            &mine,
            &f.payer,
            &100,
            &f.reference(1),
            &0,
            &salt
        ),
        Err(Ok(Error::NotAttested.into()))
    );
    assert_eq!(f.token.balance(&thief), 0);
    all.give_back(&f.token.address, &f.payer, &100, &f.reference(1));
    assert_eq!(f.token.balance(&f.payer), 100);
    // Once returned it cannot be returned, recorded or taken back again.
    assert_eq!(
        all.try_give_back(&f.token.address, &f.payer, &100, &f.reference(1)),
        Err(Ok(Error::AlreadyHandled.into()))
    );
}

#[test]
fn without_a_watchtower_the_operator_attests_alone_as_before_but_ids_are_still_bound() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    assert!(f.credit(7, 100, 1));
    all.give_back(&f.token.address, &f.payer, &50, &f.reference(2));
    assert_eq!(f.token.balance(&f.payer), 50);
    let thief = Address::generate(&f.env);
    assert_eq!(
        all.try_credit(
            &f.id(9),
            &f.token.address,
            &all_to(&f.env, &thief),
            &f.payer,
            &100,
            &f.reference(3),
            &0,
            &f.salt(9)
        ),
        Err(Ok(Error::IdNotBound.into()))
    );
}

#[test]
fn only_the_admin_withdraws_what_is_credited_to_no_invoice() {
    let f = setup();
    let hot = Address::generate(&f.env);
    f.treasury.mock_all_auths().set_operator(&hot);
    f.credit(7, 400, 1);
    let to = Address::generate(&f.env);
    let signed_by = |who: &Address| {
        f.treasury
            .mock_auths(&[MockAuth {
                address: who,
                invoke: &MockAuthInvoke {
                    contract: &f.treasury.address,
                    fn_name: "withdraw",
                    args: (f.token.address.clone(), to.clone(), 600_i128).into_val(&f.env),
                    sub_invokes: &[],
                },
            }])
            .try_withdraw(&f.token.address, &to, &600)
    };
    assert!(signed_by(&hot).is_err());
    assert!(signed_by(&f.admin).is_ok());
    assert_eq!(f.token.balance(&to), 600);
    // The 400 credited to the invoice stays out of the admin's reach as well.
    assert_eq!(
        f.treasury
            .mock_all_auths()
            .try_withdraw(&f.token.address, &to, &1),
        Err(Ok(Error::InsufficientUnallocated.into()))
    );
}

fn solvency(f: &Fixture) -> (i128, i128, i128) {
    let s = f.treasury.solvency(&f.token.address);
    (s.held, s.allocated, s.pending)
}

#[test]
fn solvency_shows_what_is_held_next_to_what_is_owed_through_every_step() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    appoint_watchtower(&f);
    assert_eq!(solvency(&f), (1_000, 0, 0));
    // Two deposits noted: 300 for invoice 7, 50 to no invoice.
    all.note(&f.id(7), &f.token.address, &f.payer, &300, &f.reference(1));
    all.note(&0, &f.token.address, &f.payer, &50, &f.reference(2));
    assert_eq!(solvency(&f), (1_000, 0, 350));
    // Credited: owed to invoice 7 now, not to the sender as a note.
    f.credit_earned(7, 300, 1, 300);
    assert_eq!(solvency(&f), (1_000, 300, 50));
    // Returned: nothing owed for it any more, and the money is gone.
    all.give_back(&f.token.address, &f.payer, &50, &f.reference(2));
    assert_eq!(solvency(&f), (950, 300, 0));
    // Paid out: nothing owed, nothing held for it.
    all.settle(&f.id(7), &300);
    assert_eq!(solvency(&f), (650, 0, 0));
}

#[test]
fn the_admin_cannot_withdraw_a_deposit_the_watchtower_noted() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    all.heartbeat();
    appoint_watchtower(&f);
    let to = Address::generate(&f.env);
    // 1,000 held, none of it credited; the watchtower notes that 400 of it is the payer's deposit.
    all.note(&0, &f.token.address, &f.payer, &400, &f.reference(1));
    assert_eq!(
        all.try_withdraw(&f.token.address, &to, &601),
        Err(Ok(Error::InsufficientUnallocated.into()))
    );
    all.withdraw(&f.token.address, &to, &600);
    assert_eq!(solvency(&f), (400, 0, 400));
    // The payer's 400 is still there for them once the operator goes silent.
    at(&f, SILENT);
    assert_eq!(all.reclaim_noted(&f.reference(1)), 400);
    assert_eq!(f.token.balance(&f.payer), 400);
    assert_eq!(solvency(&f), (0, 0, 0));
}

#[test]
fn with_a_guardian_the_admin_alone_can_no_longer_change_any_rule() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let other = Address::generate(&f.env);
    all.set_guardian(&Guardian(1).key(&f.env));
    assert_eq!(
        all.try_set_operator(&other),
        Err(Ok(Error::GuardianRequired.into()))
    );
    assert_eq!(
        all.try_set_watchtower(&other),
        Err(Ok(Error::GuardianRequired.into()))
    );
    assert_eq!(
        all.try_set_reclaim_after(&3_600),
        Err(Ok(Error::GuardianRequired.into()))
    );
    assert_eq!(f.treasury.operator(), f.admin);
    assert_eq!(f.treasury.watchtower(), None);
    assert_eq!(f.treasury.reclaim_after(), 14 * 24 * 3600);
}

#[test]
fn the_guardian_approves_exactly_one_operator_watchtower_or_period() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    let guardian = Guardian(1);
    let key = guardian.key(&f.env);
    all.set_guardian(&key);
    let hot = Address::generate(&f.env);
    let tower = Address::generate(&f.env);
    let thief = Address::generate(&f.env);

    // An approval of one address appoints that address only, and only to that role.
    let for_tower = guardian.approve(&f, APPROVE_WATCHTOWER, &f.treasury.address_subject(&tower));
    assert!(all.try_set_watchtower_signed(&thief, &key, &for_tower).is_err());
    assert!(all.try_set_operator_signed(&tower, &key, &for_tower).is_err());
    // Not without the admin either.
    assert!(f
        .treasury
        .try_set_watchtower_signed(&tower, &key, &for_tower)
        .is_err());
    all.set_watchtower_signed(&tower, &key, &for_tower);
    assert_eq!(f.treasury.watchtower(), Some(tower.clone()));
    // Used up: the same signature does not appoint it again.
    assert!(all.try_set_watchtower_signed(&tower, &key, &for_tower).is_err());

    let for_hot = guardian.approve(&f, APPROVE_OPERATOR, &f.treasury.address_subject(&hot));
    all.set_operator_signed(&hot, &key, &for_hot);
    assert_eq!(f.treasury.operator(), hot);

    // A period: these seconds and no others, and still within bounds.
    let mut subject = [0u8; 32];
    subject[24..].copy_from_slice(&3_600u64.to_be_bytes());
    let for_hour = guardian.approve(&f, APPROVE_RECLAIM_AFTER, &BytesN::from_array(&f.env, &subject));
    assert!(all.try_set_reclaim_after_signed(&7_200, &key, &for_hour).is_err());
    all.set_reclaim_after_signed(&3_600, &key, &for_hour);
    assert_eq!(f.treasury.reclaim_after(), 3_600);
    let mut tiny = [0u8; 32];
    tiny[24..].copy_from_slice(&10u64.to_be_bytes());
    let for_tiny = guardian.approve(&f, APPROVE_RECLAIM_AFTER, &BytesN::from_array(&f.env, &tiny));
    assert_eq!(
        all.try_set_reclaim_after_signed(&10, &key, &for_tiny),
        Err(Ok(Error::InvalidPeriod.into()))
    );

    // Another key, even signing the right bytes, approves nothing.
    let impostor = Guardian(2);
    let forged = impostor.approve(&f, APPROVE_OPERATOR, &f.treasury.address_subject(&thief));
    assert_eq!(
        all.try_set_operator_signed(&thief, &impostor.key(&f.env), &forged),
        Err(Ok(Error::NotGuardian.into()))
    );
    assert_eq!(f.treasury.operator(), hot);
    assert_eq!(f.treasury.guardian_nonce(), 3);
}

#[test]
fn a_stolen_admin_key_with_a_guardian_set_can_move_no_owed_money() {
    // The whole point: the server's key is the admin and the operator, and it is stolen.
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    let tower = appoint_watchtower(&f);
    all.set_guardian(&Guardian(1).key(&f.env));
    all.note(&f.id(7), &f.token.address, &f.payer, &600, &f.reference(1));
    f.credit_earned(7, 600, 1, 0);
    all.note(&0, &f.token.address, &f.payer, &300, &f.reference(2));
    let thief = Address::generate(&f.env);
    // It cannot appoint itself watchtower, change the code, or shorten the waiting period,
    assert!(all.try_set_watchtower(&thief).is_err());
    assert!(all.try_upgrade(&other_code(&f.env)).is_err());
    assert!(all.try_set_reclaim_after(&300).is_err());
    assert_eq!(f.treasury.watchtower(), Some(tower));
    // and it can withdraw only what nobody is owed: 100 of the 1,000.
    assert!(all.try_withdraw(&f.token.address, &thief, &101).is_err());
    all.withdraw(&f.token.address, &thief, &100);
    assert_eq!(solvency(&f), (900, 600, 300));
    // Invoice 7 can still only pay its recipients or its payer.
    assert!(all.try_refund(&f.id(7), &thief, &1).is_err());
}

#[test]
fn a_note_from_before_pending_existed_takes_nothing_off_newer_notes() {
    let f = setup();
    let all = f.treasury.mock_all_auths();
    at(&f, 1_000_000);
    appoint_watchtower(&f);
    // A note as the previous code wrote it: stored, but never counted as pending.
    let old = Note {
        id: f.id(7),
        token: f.token.address.clone(),
        from: f.payer.clone(),
        amount: 300,
    };
    f.env.as_contract(&f.treasury.address, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::Note(f.reference(1)), &old);
    });
    // A note made on this code.
    all.note(&0, &f.token.address, &f.payer, &50, &f.reference(2));
    assert_eq!(f.treasury.pending(&f.token.address), 50);
    // Dealing with the old deposit leaves the new one counted in full.
    f.credit_earned(7, 300, 1, 0);
    assert_eq!(solvency(&f), (1_000, 300, 50));
    all.give_back(&f.token.address, &f.payer, &50, &f.reference(2));
    assert_eq!(solvency(&f), (950, 300, 0));
}
