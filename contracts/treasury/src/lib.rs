//! W-Pay treasury: one C... address receives every invoice deposit, and this contract decides
//! where that money may go.
//!
//! A token transfer to a W... address credits the base C... address and runs no contract code, so
//! the contract cannot see deposits by itself. The operator therefore *attests* each deposit with
//! `credit`, naming the invoice id, the payer and the payout terms. From that moment the contract
//! enforces, for that money:
//!
//!   * it can be paid out only to the recipients, and in the shares, recorded for that invoice
//!     (terms are written once, by the first credit, and can never be changed);
//!   * or refunded only to an address recorded as having paid that invoice, and never more than
//!     that address paid;
//!   * and nothing else: `withdraw` reaches only money that is not credited to any invoice.
//!
//! And if the operator goes silent, payers are not stuck: once no operator call has been seen for
//! `reclaim_after` seconds, anyone who paid an invoice can take back, by themselves, what they paid
//! and the invoice still holds (`reclaim`). An operator that is alive closes that door again just by
//! working, so it cannot be used against a merchant who is being paid normally.
//!
//! What stays trusted: the operator's attestation of *which* deposit belongs to which invoice
//! (anyone can check it against the token's transfer events, which carry `to_muxed_id`), and the
//! admin's `upgrade`, which can replace this code.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, Vec,
};

const DAY: u32 = 17_280; // ledgers, at about 5 s each
const TTL_THRESHOLD: u32 = 30 * DAY;
const TTL_EXTEND_TO: u32 = 90 * DAY;
const BPS: i128 = 10_000;
const MAX_RECIPIENTS: u32 = 6;
/// Silence after which payers may reclaim, unless the admin chose another period.
const RECLAIM_AFTER_DEFAULT: u64 = 14 * 24 * 3600;
const RECLAIM_AFTER_MIN: u64 = 300;
const RECLAIM_AFTER_MAX: u64 = 90 * 24 * 3600;

#[contracttype]
enum DataKey {
    Admin,
    Operator,
    /// Sum, per token, of everything credited and not yet paid out or refunded.
    Allocated(Address),
    Invoice(u64),
    /// How much of an invoice's credited money came from one address and is still refundable to it.
    Payer(u64, Address),
    /// Deposit references already credited, so an attestation can be retried safely.
    Seen(BytesN<32>),
    /// Ledger time of the operator's last sign of life.
    LastSeen,
    /// Seconds of operator silence after which payers may reclaim.
    ReclaimAfter,
}

/// On-chain record of one invoice: who gets paid, and how much has moved.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Invoice {
    pub token: Address,
    /// `(recipient, basis points)`; the shares add up to 10 000. The first recipient also
    /// receives whatever rounding leaves over.
    pub recipients: Vec<(Address, u32)>,
    pub credited: i128,
    pub paid_out: i128,
    pub refunded: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvalidTerms = 2,
    /// The invoice already has terms and these are different.
    TermsMismatch = 3,
    /// The treasury does not hold that much money that is not already credited to an invoice.
    InsufficientUnallocated = 4,
    UnknownInvoice = 5,
    /// More than the invoice has left (credited minus paid out and refunded).
    ExceedsAvailable = 6,
    /// The address did not pay this invoice, or not that much.
    NotRefundable = 7,
    /// The operator has been seen recently: payers cannot reclaim, the operator refunds.
    OperatorActive = 8,
    InvalidPeriod = 9,
}

#[contractevent]
pub struct Credited {
    #[topic]
    pub id: u64,
    pub from: Address,
    pub amount: i128,
    pub reference: BytesN<32>,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub id: u64,
    pub amount: i128,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub id: u64,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Reclaimed {
    #[topic]
    pub id: u64,
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct Treasury;

fn keep(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn allocated_of(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Allocated(token.clone()))
        .unwrap_or(0)
}

fn set_allocated(env: &Env, token: &Address, value: i128) {
    let key = DataKey::Allocated(token.clone());
    env.storage().persistent().set(&key, &value);
    keep(env, &key);
}

fn held(env: &Env, token: &Address) -> i128 {
    token::Client::new(env, token).balance(&env.current_contract_address())
}

fn load(env: &Env, id: u64) -> Invoice {
    env.storage()
        .persistent()
        .get(&DataKey::Invoice(id))
        .unwrap_or_else(|| panic_with_error!(env, Error::UnknownInvoice))
}

fn store(env: &Env, id: u64, invoice: &Invoice) {
    let key = DataKey::Invoice(id);
    env.storage().persistent().set(&key, invoice);
    keep(env, &key);
}

fn reclaim_after_of(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::ReclaimAfter)
        .unwrap_or(RECLAIM_AFTER_DEFAULT)
}

/// Records that the operator is alive. Called by everything the operator does. To keep ordinary
/// calls cheap it writes only when the last record is getting old, long before payers could act.
fn touch(env: &Env) {
    let now = env.ledger().timestamp();
    let last: Option<u64> = env.storage().instance().get(&DataKey::LastSeen);
    let stale = match last {
        Some(seen) => now.saturating_sub(seen) >= reclaim_after_of(env) / 8,
        None => true,
    };
    if stale {
        env.storage().instance().set(&DataKey::LastSeen, &now);
    }
}

/// Moves `amount` of invoice `id` back to `to`, an address that paid it, and updates every record.
fn pay_back(env: &Env, id: u64, to: &Address, amount: i128, mut invoice: Invoice) {
    let payer = DataKey::Payer(id, to.clone());
    let paid: i128 = env.storage().persistent().get(&payer).unwrap_or(0);
    if amount > paid {
        panic_with_error!(env, Error::NotRefundable);
    }
    env.storage().persistent().set(&payer, &(paid - amount));
    keep(env, &payer);

    invoice.refunded += amount;
    store(env, id, &invoice);
    set_allocated(
        env,
        &invoice.token,
        allocated_of(env, &invoice.token) - amount,
    );
    token::Client::new(env, &invoice.token).transfer(&env.current_contract_address(), to, &amount);
}

fn check_terms(env: &Env, recipients: &Vec<(Address, u32)>) {
    let mut total: u32 = 0;
    for (_, bps) in recipients.iter() {
        if bps == 0 || bps > BPS as u32 {
            panic_with_error!(env, Error::InvalidTerms);
        }
        total += bps;
    }
    if recipients.is_empty() || recipients.len() > MAX_RECIPIENTS || total != BPS as u32 {
        panic_with_error!(env, Error::InvalidTerms);
    }
}

#[contractimpl]
impl Treasury {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// The key that attests deposits and triggers payouts and refunds. Defaults to the admin.
    pub fn operator(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Operator)
            .unwrap_or_else(|| Self::admin(env.clone()))
    }

    /// Admin-only: hand day-to-day operation to another (hot) key. The admin keeps `upgrade`.
    pub fn set_operator(env: Env, operator: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Operator, &operator);
    }

    /// Pooled balance of `token` held by this treasury.
    pub fn balance(env: Env, token: Address) -> i128 {
        held(&env, &token)
    }

    /// Part of the balance that is credited to invoices and can only leave under their terms.
    pub fn allocated(env: Env, token: Address) -> i128 {
        allocated_of(&env, &token)
    }

    pub fn invoice(env: Env, id: u64) -> Option<Invoice> {
        env.storage().persistent().get(&DataKey::Invoice(id))
    }

    /// How much `payer` could still be refunded from invoice `id`.
    pub fn paid_by(env: Env, id: u64, payer: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Payer(id, payer))
            .unwrap_or(0)
    }

    /// Operator attests that `from` deposited `amount` of `token` for invoice `id`.
    ///
    /// The first credit of an invoice writes its payout terms; later credits must repeat them.
    /// The money must really be here and not already credited elsewhere. `reference` identifies
    /// the deposit (a hash of its transfer event id): crediting the same reference again does
    /// nothing and returns `false`, so a retry after an unknown outcome is safe.
    pub fn credit(
        env: Env,
        id: u64,
        token: Address,
        recipients: Vec<(Address, u32)>,
        from: Address,
        amount: i128,
        reference: BytesN<32>,
    ) -> bool {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let seen = DataKey::Seen(reference.clone());
        if env.storage().persistent().has(&seen) {
            return false;
        }

        let mut invoice = match Self::invoice(env.clone(), id) {
            Some(existing) => {
                if existing.token != token || existing.recipients != recipients {
                    panic_with_error!(&env, Error::TermsMismatch);
                }
                existing
            }
            None => {
                check_terms(&env, &recipients);
                Invoice {
                    token: token.clone(),
                    recipients,
                    credited: 0,
                    paid_out: 0,
                    refunded: 0,
                }
            }
        };

        let allocated = allocated_of(&env, &token);
        if held(&env, &token) - allocated < amount {
            panic_with_error!(&env, Error::InsufficientUnallocated);
        }
        set_allocated(&env, &token, allocated + amount);

        invoice.credited += amount;
        store(&env, id, &invoice);

        let payer = DataKey::Payer(id, from.clone());
        let paid: i128 = env.storage().persistent().get(&payer).unwrap_or(0);
        env.storage().persistent().set(&payer, &(paid + amount));
        keep(&env, &payer);

        env.storage().persistent().set(&seen, &true);
        keep(&env, &seen);

        Credited {
            id,
            from,
            amount,
            reference,
        }
        .publish(&env);
        true
    }

    /// Operator pays `amount` of an invoice's money to its recorded recipients, in its recorded
    /// shares, in one transaction. There is no way to name a different destination.
    pub fn settle(env: Env, id: u64, amount: i128) {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        let mut invoice = load(&env, id);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if amount > invoice.credited - invoice.paid_out - invoice.refunded {
            panic_with_error!(&env, Error::ExceedsAvailable);
        }
        invoice.paid_out += amount;
        store(&env, id, &invoice);
        set_allocated(
            &env,
            &invoice.token,
            allocated_of(&env, &invoice.token) - amount,
        );

        let client = token::Client::new(&env, &invoice.token);
        let here = env.current_contract_address();
        let mut rest = amount;
        for (index, (to, bps)) in invoice.recipients.iter().enumerate() {
            if index == 0 {
                continue;
            }
            let share = amount * bps as i128 / BPS;
            if share > 0 {
                client.transfer(&here, &to, &share);
                rest -= share;
            }
        }
        if rest > 0 {
            let (first, _) = invoice.recipients.get_unchecked(0);
            client.transfer(&here, &first, &rest);
        }
        Settled { id, amount }.publish(&env);
    }

    /// Operator sends `amount` of an invoice's money back to `to`, which must be an address that
    /// paid this invoice; it can never get back more than it paid.
    pub fn refund(env: Env, id: u64, to: Address, amount: i128) {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        let invoice = load(&env, id);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if amount > invoice.credited - invoice.paid_out - invoice.refunded {
            panic_with_error!(&env, Error::ExceedsAvailable);
        }
        pay_back(&env, id, &to, amount, invoice);
        Refunded { id, to, amount }.publish(&env);
    }

    /// The operator's sign of life, for times when there is nothing else to do.
    pub fn heartbeat(env: Env) {
        Self::operator(env.clone()).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::LastSeen, &env.ledger().timestamp());
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Ledger time of the operator's last recorded sign of life; 0 if there has been none.
    pub fn last_seen(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::LastSeen).unwrap_or(0)
    }

    /// Seconds of operator silence after which payers may reclaim.
    pub fn reclaim_after(env: Env) -> u64 {
        reclaim_after_of(&env)
    }

    /// Admin-only: change that period, between five minutes and ninety days.
    pub fn set_reclaim_after(env: Env, seconds: u64) {
        Self::admin(env.clone()).require_auth();
        if !(RECLAIM_AFTER_MIN..=RECLAIM_AFTER_MAX).contains(&seconds) {
            panic_with_error!(&env, Error::InvalidPeriod);
        }
        env.storage().instance().set(&DataKey::ReclaimAfter, &seconds);
    }

    /// A payer takes back what it paid into invoice `id` and the invoice still holds. Needs no
    /// operator and no admin, only the payer's own signature, and works only once the operator
    /// has shown no sign of life for `reclaim_after` seconds. Returns the amount sent back.
    pub fn reclaim(env: Env, id: u64, payer: Address) -> i128 {
        payer.require_auth();
        let last: Option<u64> = env.storage().instance().get(&DataKey::LastSeen);
        let silent_for = match last {
            Some(seen) => env.ledger().timestamp().saturating_sub(seen),
            // No record at all means the operator has not been watched yet, not that it is gone.
            None => 0,
        };
        if silent_for < reclaim_after_of(&env) {
            panic_with_error!(&env, Error::OperatorActive);
        }
        let invoice = load(&env, id);
        let available = invoice.credited - invoice.paid_out - invoice.refunded;
        let paid: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Payer(id, payer.clone()))
            .unwrap_or(0);
        let amount = if paid < available { paid } else { available };
        if amount <= 0 {
            panic_with_error!(&env, Error::NotRefundable);
        }
        pay_back(&env, id, &payer, amount, invoice);
        Reclaimed {
            id,
            to: payer,
            amount,
        }
        .publish(&env);
        amount
    }

    /// Operator moves money that is NOT credited to any invoice: deposits to an unknown id, in
    /// the wrong asset or after expiry are returned this way. Credited money is out of reach.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if held(&env, &token) - allocated_of(&env, &token) < amount {
            panic_with_error!(&env, Error::InsufficientUnallocated);
        }
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }

    /// Admin-only code upgrade, so the treasury address never has to change.
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        Self::admin(env.clone()).require_auth();
        // The older name is kept on purpose: it is the call the deployed versions were tested with.
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(wasm_hash);
    }
}

#[cfg(test)]
mod test;
