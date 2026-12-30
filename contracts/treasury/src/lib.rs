//! W-Pay treasury: one C... address receives every invoice deposit, and this contract decides
//! where that money may go.
//!
//! A token transfer to a W... address credits the base C... address and runs no contract code, so
//! the contract cannot see deposits by itself. Two keys held apart therefore *attest* each deposit:
//! the watchtower notes what the token's public transfer event says (invoice id, sender, amount),
//! and the operator's `credit` is accepted only if it says the same. Neither can decide who an
//! invoice pays: an invoice id is a hash of its payout terms, so the W... address a buyer pays
//! already fixes the recipients and their shares. From the credit on the contract enforces, for
//! that money:
//!
//!   * it can be paid out only to the recipients, and in the shares, recorded for that invoice
//!     (terms are written once, by the first credit, and can never be changed);
//!   * or refunded only to an address recorded as having paid that invoice, and never more than
//!     that address paid;
//!   * and nothing else. Money not credited to any invoice goes back only to the sender the
//!     watchtower noted (`give_back`); `withdraw` is the admin's alone.
//!
//! And if the operator goes silent, payers are not stuck: once no operator call has been seen for
//! `reclaim_after` seconds, anyone who paid an invoice can take back, by themselves, what they paid
//! and the invoice still holds (`reclaim`). An operator that is alive closes that door again just by
//! working, so it cannot be used against a merchant who is being paid normally.
//!
//! Solvency is a rule here, not a report: `allocated` (money credited to invoices) and `pending`
//! (deposits the watchtower noted that nobody has dealt with yet) are kept by the contract itself,
//! and no call can send money out that those two are owed. `solvency` shows both next to what the
//! treasury holds, so anyone can check `held >= allocated + pending` straight from the ledger.
//!
//! What stays trusted: the operator and the watchtower not lying *together* about a deposit
//! (anyone can check both against the token's transfer events, which carry `to_muxed_id`); a
//! treasury with no watchtower appointed, where the operator attests alone; and the admin, who
//! can replace this code and appoint the keys. The admin can put all of that behind a second,
//! post-quantum key (the *guardian*, ML-DSA-65, verified by the network since Protocol 30,
//! CAP-87): from then on the code, the operator, the watchtower and the waiting period change only
//! with the admin's signature *and* the guardian's, so a stolen admin key changes no rule.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    xdr::ToXdr, Address, Bytes, BytesN, Env, Vec,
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
/// The FIPS 204 context string of every guardian signature, so a signature made for anything else
/// is never one for this contract.
const GUARDIAN_CONTEXT: &[u8] = b"w-pay treasury guardian v1";
/// What a guardian signature approves: new code, a new guardian, a new operator, a new
/// watchtower or a new waiting period.
const APPROVE_UPGRADE: u8 = 1;
const APPROVE_GUARDIAN: u8 = 2;
const APPROVE_OPERATOR: u8 = 3;
const APPROVE_WATCHTOWER: u8 = 4;
const APPROVE_RECLAIM_AFTER: u8 = 5;
/// Domain tag of the hash that turns payout terms into an invoice id.
const ID_DOMAIN: &[u8] = b"w-pay invoice id v1";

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
    /// An invoice's record in its current shape. `Invoice` above holds records written before
    /// `earned` existed; they are read as having earned nothing and rewritten here when touched.
    Record(u64),
    /// A second, independent key that may note deposits the operator has not recorded.
    Watchtower,
    /// A deposit noted by the watchtower, by its reference.
    Note(BytesN<32>),
    /// SHA-256 of the guardian's ML-DSA-65 public key. While it is set, the code changes only
    /// with the guardian's signature.
    Guardian,
    /// How many approvals the guardian has given; each signature names the next number.
    GuardianNonce,
    /// Sum, per token, of deposits the watchtower noted and nobody has credited, returned or taken
    /// back yet. That money belongs to its senders, so the admin's `withdraw` cannot reach it.
    Pending(Address),
    /// A note whose amount is counted in `Pending`. Notes written before `Pending` existed have
    /// none, so dealing with them later takes nothing off the sum.
    Counted(BytesN<32>),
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
    /// How much of this invoice's money the operator last reported as owed to the recipients,
    /// counting what was already paid out. The rest of what the invoice holds is the payers'.
    pub earned: i128,
}

/// The record's shape before `earned` was added.
#[contracttype]
struct InvoiceV1 {
    token: Address,
    recipients: Vec<(Address, u32)>,
    credited: i128,
    paid_out: i128,
    refunded: i128,
}

/// What the treasury holds of one token, next to what it owes. Solvent when
/// `held >= allocated + pending`, which the contract never lets an outgoing payment break.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Solvency {
    pub held: i128,
    /// Credited to invoices: leaves only to their recipients or back to their payers.
    pub allocated: i128,
    /// Noted by the watchtower and not dealt with yet: leaves only to its sender or into an invoice.
    pub pending: i128,
}

/// A deposit the watchtower saw arrive that the operator had not recorded.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    pub id: u64,
    pub token: Address,
    pub from: Address,
    pub amount: i128,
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
    /// No watchtower is appointed, or no such note exists.
    UnknownNote = 10,
    /// The operator dealt with this deposit after all: the note is void.
    AlreadyHandled = 11,
    /// A guardian is set: the code changes only through `upgrade_signed`.
    GuardianRequired = 12,
    /// No guardian is set, or the key presented is not the guardian's.
    NotGuardian = 13,
    /// The watchtower has not noted this deposit, or noted it differently: another invoice,
    /// sender, asset or amount.
    NotAttested = 14,
    /// The invoice id is not the hash of these payout terms and this salt.
    IdNotBound = 15,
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
pub struct Noted {
    #[topic]
    pub id: u64,
    pub from: Address,
    pub amount: i128,
    pub reference: BytesN<32>,
}

#[contractevent]
pub struct Reclaimed {
    #[topic]
    pub id: u64,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct GuardianSet {
    /// SHA-256 of the guardian's public key.
    pub key_hash: BytesN<32>,
}

#[contract]
pub struct Treasury;

/// The bytes a guardian signs to approve one thing, once, for this treasury on this network:
/// network id (32) ‖ this contract's address as XDR (40) ‖ nonce (8, big-endian) ‖ action (1) ‖
/// subject (32: the new code's hash, or the SHA-256 of the new guardian key).
fn guardian_message(env: &Env, nonce: u64, action: u8, subject: &BytesN<32>) -> Bytes {
    let mut message = Bytes::from_array(env, &env.ledger().network_id().to_array());
    message.append(&env.current_contract_address().to_xdr(env));
    message.extend_from_array(&nonce.to_be_bytes());
    message.push_back(action);
    message.extend_from_array(&subject.to_array());
    message
}

/// The invoice id that payout terms and a salt make: the first eight bytes, big-endian, of
/// SHA-256(domain ‖ the terms as XDR ‖ salt). A W... address therefore names its recipients, and
/// nobody who records a deposit to it can name others.
fn bound_id(env: &Env, recipients: &Vec<(Address, u32)>, salt: &BytesN<32>) -> u64 {
    let mut bytes = Bytes::from_slice(env, ID_DOMAIN);
    bytes.append(&recipients.clone().to_xdr(env));
    bytes.extend_from_array(&salt.to_array());
    let digest = env.crypto().sha256(&bytes).to_array();
    let mut first = [0u8; 8];
    first.copy_from_slice(&digest[..8]);
    u64::from_be_bytes(first)
}

fn watchtower_of(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Watchtower)
}

/// With a watchtower appointed, the operator's word about a deposit counts only if the watchtower
/// noted the same deposit. Returns the note, or `None` when no watchtower is appointed.
fn attested(env: &Env, reference: &BytesN<32>) -> Option<Note> {
    watchtower_of(env)?;
    let note: Option<Note> = env
        .storage()
        .persistent()
        .get(&DataKey::Note(reference.clone()));
    match note {
        Some(note) => Some(note),
        None => panic_with_error!(env, Error::NotAttested),
    }
}

fn guardian_nonce_of(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::GuardianNonce)
        .unwrap_or(0)
}

/// Checks that `key` is the guardian's and that `signature` is its ML-DSA-65 signature approving
/// `action` on `subject` with the next nonce, then uses that nonce up. Anything else stops the
/// call: a wrong key with `NotGuardian`, a wrong signature inside the network's verification.
fn require_guardian(
    env: &Env,
    key: &BytesN<1952>,
    signature: &BytesN<3309>,
    action: u8,
    subject: &BytesN<32>,
) {
    let expected: Option<BytesN<32>> = env.storage().instance().get(&DataKey::Guardian);
    let presented: BytesN<32> = env.crypto().sha256(&key.clone().into()).into();
    if expected != Some(presented) {
        panic_with_error!(env, Error::NotGuardian);
    }
    let nonce = guardian_nonce_of(env);
    env.crypto().ml_dsa_65_verify(
        key,
        &guardian_message(env, nonce, action, subject),
        signature,
        &Bytes::from_slice(env, GUARDIAN_CONTEXT),
    );
    env.storage()
        .instance()
        .set(&DataKey::GuardianNonce, &(nonce + 1));
}

fn has_guardian(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Guardian)
}

/// The 32 bytes a guardian signs to approve an address for a role: SHA-256 of its XDR.
fn address_subject(env: &Env, address: &Address) -> BytesN<32> {
    env.crypto().sha256(&address.clone().to_xdr(env)).into()
}

/// The 32 bytes a guardian signs to approve a waiting period: the seconds, big-endian, at the end.
fn period_subject(env: &Env, seconds: u64) -> BytesN<32> {
    let mut bytes = [0u8; 32];
    bytes[24..].copy_from_slice(&seconds.to_be_bytes());
    BytesN::from_array(env, &bytes)
}

fn store_guardian(env: &Env, key: &BytesN<1952>) {
    let key_hash: BytesN<32> = env.crypto().sha256(&key.clone().into()).into();
    env.storage().instance().set(&DataKey::Guardian, &key_hash);
    GuardianSet { key_hash }.publish(env);
}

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

fn pending_of(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Pending(token.clone()))
        .unwrap_or(0)
}

fn add_pending(env: &Env, token: &Address, delta: i128) {
    let key = DataKey::Pending(token.clone());
    env.storage()
        .persistent()
        .set(&key, &(pending_of(env, token) + delta));
    keep(env, &key);
}

/// A new note: its amount is owed to its sender until someone deals with the deposit.
fn count_note(env: &Env, reference: &BytesN<32>, token: &Address, amount: i128) {
    add_pending(env, token, amount);
    let key = DataKey::Counted(reference.clone());
    env.storage().persistent().set(&key, &true);
    keep(env, &key);
}

/// A noted deposit has been dealt with (credited, returned or taken back): it is no longer pending.
fn settle_note(env: &Env, reference: &BytesN<32>) {
    let counted = DataKey::Counted(reference.clone());
    if !env.storage().persistent().has(&counted) {
        return;
    }
    env.storage().persistent().remove(&counted);
    let note: Option<Note> = env
        .storage()
        .persistent()
        .get(&DataKey::Note(reference.clone()));
    if let Some(note) = note {
        add_pending(env, &note.token, -note.amount);
    }
}

fn held(env: &Env, token: &Address) -> i128 {
    token::Client::new(env, token).balance(&env.current_contract_address())
}

fn find(env: &Env, id: u64) -> Option<Invoice> {
    if let Some(record) = env.storage().persistent().get(&DataKey::Record(id)) {
        return Some(record);
    }
    let old: Option<InvoiceV1> = env.storage().persistent().get(&DataKey::Invoice(id));
    old.map(|v1| Invoice {
        token: v1.token,
        recipients: v1.recipients,
        credited: v1.credited,
        paid_out: v1.paid_out,
        refunded: v1.refunded,
        earned: 0,
    })
}

fn load(env: &Env, id: u64) -> Invoice {
    find(env, id).unwrap_or_else(|| panic_with_error!(env, Error::UnknownInvoice))
}

fn store(env: &Env, id: u64, invoice: &Invoice) {
    let key = DataKey::Record(id);
    env.storage().persistent().set(&key, invoice);
    keep(env, &key);
}

/// What an invoice still holds, and how much of that is owed to its recipients.
fn held_and_owed(invoice: &Invoice) -> (i128, i128) {
    let holds = invoice.credited - invoice.paid_out - invoice.refunded;
    let owed = (invoice.earned - invoice.paid_out).clamp(0, holds);
    (holds, owed)
}

/// Panics unless the operator has been silent for the whole reclaim period.
fn require_silence(env: &Env) {
    let last: Option<u64> = env.storage().instance().get(&DataKey::LastSeen);
    let silent_for = match last {
        Some(seen) => env.ledger().timestamp().saturating_sub(seen),
        // No record at all means the operator has not been watched yet, not that it is gone.
        None => 0,
    };
    if silent_for < reclaim_after_of(env) {
        panic_with_error!(env, Error::OperatorActive);
    }
}

fn store_reclaim_after(env: &Env, seconds: u64) {
    if !(RECLAIM_AFTER_MIN..=RECLAIM_AFTER_MAX).contains(&seconds) {
        panic_with_error!(env, Error::InvalidPeriod);
    }
    env.storage()
        .instance()
        .set(&DataKey::ReclaimAfter, &seconds);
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

/// Pays `amount` of invoice `id` to its recorded recipients in their recorded shares.
fn pay_out(env: &Env, id: u64, amount: i128, mut invoice: Invoice) {
    invoice.paid_out += amount;
    store(env, id, &invoice);
    set_allocated(
        env,
        &invoice.token,
        allocated_of(env, &invoice.token) - amount,
    );

    let client = token::Client::new(env, &invoice.token);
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
    Settled { id, amount }.publish(env);
}

/// Sends `amount` of money that is not credited to any invoice to `to`.
fn move_unallocated(env: &Env, token: &Address, to: &Address, amount: i128) {
    if amount <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
    if held(env, token) - allocated_of(env, token) < amount {
        panic_with_error!(env, Error::InsufficientUnallocated);
    }
    token::Client::new(env, token).transfer(&env.current_contract_address(), to, &amount);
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
    /// Once a guardian is set, only `set_operator_signed` does this.
    pub fn set_operator(env: Env, operator: Address) {
        Self::admin(env.clone()).require_auth();
        if has_guardian(&env) {
            panic_with_error!(&env, Error::GuardianRequired);
        }
        env.storage().instance().set(&DataKey::Operator, &operator);
    }

    /// With a guardian set: appoint the operator with the admin's signature and the guardian's
    /// approval of exactly this address.
    pub fn set_operator_signed(
        env: Env,
        operator: Address,
        guardian: BytesN<1952>,
        signature: BytesN<3309>,
    ) {
        Self::admin(env.clone()).require_auth();
        let subject = address_subject(&env, &operator);
        require_guardian(&env, &guardian, &signature, APPROVE_OPERATOR, &subject);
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

    /// Part of the balance the watchtower noted and nobody has dealt with yet: its senders' money.
    pub fn pending(env: Env, token: Address) -> i128 {
        pending_of(&env, &token)
    }

    /// What the treasury holds of `token` and what it owes, in one read. Anyone can check
    /// `held >= allocated + pending`; the contract refuses every payment that would break it.
    pub fn solvency(env: Env, token: Address) -> Solvency {
        Solvency {
            held: held(&env, &token),
            allocated: allocated_of(&env, &token),
            pending: pending_of(&env, &token),
        }
    }

    pub fn invoice(env: Env, id: u64) -> Option<Invoice> {
        find(&env, id)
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
    ///
    /// `earned` is how much of the invoice's money is now owed to its recipients in total,
    /// counting what was already paid out. It decides who can take what if the operator goes
    /// silent: recipients `collect` that much, payers `reclaim` the rest.
    pub fn credit(
        env: Env,
        id: u64,
        token: Address,
        recipients: Vec<(Address, u32)>,
        from: Address,
        amount: i128,
        reference: BytesN<32>,
        earned: i128,
        salt: BytesN<32>,
    ) -> bool {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        if amount <= 0 || earned < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let seen = DataKey::Seen(reference.clone());
        if env.storage().persistent().has(&seen) {
            return false;
        }
        if let Some(note) = attested(&env, &reference) {
            if note.id != id || note.token != token || note.from != from || note.amount != amount {
                panic_with_error!(&env, Error::NotAttested);
            }
            settle_note(&env, &reference);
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
                if bound_id(&env, &recipients, &salt) != id {
                    panic_with_error!(&env, Error::IdNotBound);
                }
                Invoice {
                    token: token.clone(),
                    recipients,
                    credited: 0,
                    paid_out: 0,
                    refunded: 0,
                    earned: 0,
                }
            }
        };

        let allocated = allocated_of(&env, &token);
        if held(&env, &token) - allocated < amount {
            panic_with_error!(&env, Error::InsufficientUnallocated);
        }
        set_allocated(&env, &token, allocated + amount);

        invoice.credited += amount;
        invoice.earned = earned;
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
        let invoice = load(&env, id);
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if amount > invoice.credited - invoice.paid_out - invoice.refunded {
            panic_with_error!(&env, Error::ExceedsAvailable);
        }
        pay_out(&env, id, amount, invoice);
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
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Ledger time of the operator's last recorded sign of life; 0 if there has been none.
    pub fn last_seen(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::LastSeen)
            .unwrap_or(0)
    }

    /// Seconds of operator silence after which payers may reclaim.
    pub fn reclaim_after(env: Env) -> u64 {
        reclaim_after_of(&env)
    }

    /// Admin-only: change that period, between five minutes and ninety days. Once a guardian is
    /// set, only `set_reclaim_after_signed` does this.
    pub fn set_reclaim_after(env: Env, seconds: u64) {
        Self::admin(env.clone()).require_auth();
        if has_guardian(&env) {
            panic_with_error!(&env, Error::GuardianRequired);
        }
        store_reclaim_after(&env, seconds);
    }

    /// With a guardian set: change the period with the admin's signature and the guardian's
    /// approval of exactly these seconds.
    pub fn set_reclaim_after_signed(
        env: Env,
        seconds: u64,
        guardian: BytesN<1952>,
        signature: BytesN<3309>,
    ) {
        Self::admin(env.clone()).require_auth();
        let subject = period_subject(&env, seconds);
        require_guardian(&env, &guardian, &signature, APPROVE_RECLAIM_AFTER, &subject);
        store_reclaim_after(&env, seconds);
    }

    /// A payer takes back what it paid into invoice `id`, the invoice still holds and the
    /// operator did not report as owed to the recipients. Needs no
    /// operator and no admin, only the payer's own signature, and works only once the operator
    /// has shown no sign of life for `reclaim_after` seconds. Returns the amount sent back.
    pub fn reclaim(env: Env, id: u64, payer: Address) -> i128 {
        payer.require_auth();
        require_silence(&env);
        let invoice = load(&env, id);
        let (holds, owed) = held_and_owed(&invoice);
        let available = holds - owed;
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

    /// Operator reports, without a deposit, how much of an invoice's money is now owed to its
    /// recipients in total (a prepaid tab being spent, for example).
    pub fn confirm(env: Env, id: u64, earned: i128) {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        if earned < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let mut invoice = load(&env, id);
        invoice.earned = earned;
        store(&env, id, &invoice);
    }

    /// A recipient of invoice `id` has everything the invoice owes its recipients paid out, in
    /// the recorded shares, once the operator has been silent for the reclaim period. Returns
    /// the amount paid out.
    pub fn collect(env: Env, id: u64, recipient: Address) -> i128 {
        recipient.require_auth();
        require_silence(&env);
        let invoice = load(&env, id);
        if !invoice.recipients.iter().any(|(to, _)| to == recipient) {
            panic_with_error!(&env, Error::NotRefundable);
        }
        let (_, owed) = held_and_owed(&invoice);
        if owed <= 0 {
            panic_with_error!(&env, Error::ExceedsAvailable);
        }
        pay_out(&env, id, owed, invoice);
        owed
    }

    pub fn watchtower(env: Env) -> Option<Address> {
        watchtower_of(&env)
    }

    /// The invoice id these payout terms and this salt make, so anyone can check that a W...
    /// address pays who it is said to pay.
    pub fn id_for(env: Env, recipients: Vec<(Address, u32)>, salt: BytesN<32>) -> u64 {
        check_terms(&env, &recipients);
        bound_id(&env, &recipients, &salt)
    }

    /// Admin-only: appoint the watchtower, a key held apart from the operator. Once a guardian
    /// is set, only `set_watchtower_signed` does this.
    pub fn set_watchtower(env: Env, watchtower: Address) {
        Self::admin(env.clone()).require_auth();
        if has_guardian(&env) {
            panic_with_error!(&env, Error::GuardianRequired);
        }
        env.storage()
            .instance()
            .set(&DataKey::Watchtower, &watchtower);
    }

    /// With a guardian set: appoint the watchtower with the admin's signature and the guardian's
    /// approval of exactly this address. A stolen admin key cannot put a watchtower of its own in.
    pub fn set_watchtower_signed(
        env: Env,
        watchtower: Address,
        guardian: BytesN<1952>,
        signature: BytesN<3309>,
    ) {
        Self::admin(env.clone()).require_auth();
        let subject = address_subject(&env, &watchtower);
        require_guardian(&env, &guardian, &signature, APPROVE_WATCHTOWER, &subject);
        env.storage()
            .instance()
            .set(&DataKey::Watchtower, &watchtower);
    }

    /// The 32 bytes the guardian signs to approve `address` for a role (SHA-256 of its XDR).
    pub fn address_subject(env: Env, address: Address) -> BytesN<32> {
        address_subject(&env, &address)
    }

    /// The watchtower notes a deposit as the token's transfer event shows it: the invoice id it
    /// was sent to (0 for none), the asset, the sender and the amount. A note moves nothing. It is
    /// the second word the operator's `credit` and `give_back` need, and it lets `from` take the
    /// deposit back (`reclaim_noted`) if the operator stays silent for the reclaim period.
    /// Returns `false` if the deposit is already recorded or noted.
    pub fn note(
        env: Env,
        id: u64,
        token: Address,
        from: Address,
        amount: i128,
        reference: BytesN<32>,
    ) -> bool {
        match Self::watchtower(env.clone()) {
            Some(watchtower) => watchtower.require_auth(),
            None => panic_with_error!(&env, Error::UnknownNote),
        }
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let key = DataKey::Note(reference.clone());
        if env
            .storage()
            .persistent()
            .has(&DataKey::Seen(reference.clone()))
            || env.storage().persistent().has(&key)
        {
            return false;
        }
        env.storage().persistent().set(
            &key,
            &Note {
                id,
                token: token.clone(),
                from: from.clone(),
                amount,
            },
        );
        keep(&env, &key);
        count_note(&env, &reference, &token, amount);
        Noted {
            id,
            from,
            amount,
            reference,
        }
        .publish(&env);
        true
    }

    pub fn noted(env: Env, reference: BytesN<32>) -> Option<Note> {
        env.storage().persistent().get(&DataKey::Note(reference))
    }

    /// Whether the operator has dealt with the deposit `reference` (credited or returned it).
    pub fn handled(env: Env, reference: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::Seen(reference))
    }

    /// The sender of a noted deposit takes it back, with their own signature, once the operator
    /// has been silent for the reclaim period. Only money not credited to any invoice is used.
    pub fn reclaim_noted(env: Env, reference: BytesN<32>) -> i128 {
        let key = DataKey::Note(reference.clone());
        let note: Note = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::UnknownNote));
        note.from.require_auth();
        require_silence(&env);
        let seen = DataKey::Seen(reference.clone());
        if env.storage().persistent().has(&seen) {
            panic_with_error!(&env, Error::AlreadyHandled);
        }
        if held(&env, &note.token) - allocated_of(&env, &note.token) < note.amount {
            panic_with_error!(&env, Error::InsufficientUnallocated);
        }
        env.storage().persistent().set(&seen, &true);
        keep(&env, &seen);
        settle_note(&env, &reference);
        env.storage().persistent().remove(&key);
        token::Client::new(&env, &note.token).transfer(
            &env.current_contract_address(),
            &note.from,
            &note.amount,
        );
        Reclaimed {
            id: note.id,
            to: note.from,
            amount: note.amount,
        }
        .publish(&env);
        note.amount
    }

    /// Operator returns a deposit that was never credited to an invoice (unknown id, wrong
    /// asset, arrived after expiry) to its sender, and marks it as dealt with so that it can
    /// never be paid a second time. With a watchtower appointed, "its sender" is not the
    /// operator's word: the money goes only to the address the watchtower noted, in the asset
    /// and up to the amount it noted.
    pub fn give_back(env: Env, token: Address, to: Address, amount: i128, reference: BytesN<32>) {
        Self::operator(env.clone()).require_auth();
        touch(&env);
        let seen = DataKey::Seen(reference.clone());
        // Already credited, returned, or taken back by its sender through a note: never twice.
        if env.storage().persistent().has(&seen) {
            panic_with_error!(&env, Error::AlreadyHandled);
        }
        if let Some(note) = attested(&env, &reference) {
            if note.token != token || note.from != to || amount > note.amount {
                panic_with_error!(&env, Error::NotAttested);
            }
            settle_note(&env, &reference);
        }
        move_unallocated(&env, &token, &to, amount);
        env.storage().persistent().set(&seen, &true);
        keep(&env, &seen);
    }

    /// The admin moves money that is NOT credited to any invoice and NOT noted by the watchtower
    /// as someone's deposit. The operator cannot: a deposit it has not recorded yet is exactly
    /// such money. Credited and noted money is out of the admin's reach.
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        Self::admin(env.clone()).require_auth();
        if amount > 0 && held(&env, &token) - allocated_of(&env, &token) - pending_of(&env, &token) < amount {
            panic_with_error!(&env, Error::InsufficientUnallocated);
        }
        move_unallocated(&env, &token, &to, amount);
    }

    /// SHA-256 of the guardian's ML-DSA-65 public key, if a guardian is set.
    pub fn guardian(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::Guardian)
    }

    /// The number the guardian's next signature must name.
    pub fn guardian_nonce(env: Env) -> u64 {
        guardian_nonce_of(&env)
    }

    /// The exact bytes the guardian signs to approve `action` (1: new code, 2: new guardian,
    /// 3: new operator, 4: new watchtower, 5: new waiting period) on `subject` next, so a signer
    /// can ask the contract instead of rebuilding them.
    pub fn guardian_message(env: Env, action: u32, subject: BytesN<32>) -> Bytes {
        guardian_message(&env, guardian_nonce_of(&env), action as u8, &subject)
    }

    /// Admin-only, and only once: put every rule change behind a post-quantum key. From here on
    /// the admin alone can change neither the code, the operator, the watchtower nor the waiting
    /// period, and cannot take the guardian away.
    pub fn set_guardian(env: Env, key: BytesN<1952>) {
        Self::admin(env.clone()).require_auth();
        if env.storage().instance().has(&DataKey::Guardian) {
            panic_with_error!(&env, Error::GuardianRequired);
        }
        store_guardian(&env, &key);
    }

    /// Replace the guardian: the admin signs, and the current guardian signs the SHA-256 of the
    /// new key.
    pub fn rotate_guardian(
        env: Env,
        current: BytesN<1952>,
        signature: BytesN<3309>,
        new_key: BytesN<1952>,
    ) {
        Self::admin(env.clone()).require_auth();
        let subject: BytesN<32> = env.crypto().sha256(&new_key.clone().into()).into();
        require_guardian(&env, &current, &signature, APPROVE_GUARDIAN, &subject);
        store_guardian(&env, &new_key);
    }

    /// Code upgrade once a guardian is set: the admin signs the transaction and the guardian
    /// signs this exact code hash for this treasury, this network and this one use.
    pub fn upgrade_signed(
        env: Env,
        wasm_hash: BytesN<32>,
        guardian: BytesN<1952>,
        signature: BytesN<3309>,
    ) {
        Self::admin(env.clone()).require_auth();
        require_guardian(&env, &guardian, &signature, APPROVE_UPGRADE, &wasm_hash);
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(wasm_hash);
    }

    /// Admin-only code upgrade, so the treasury address never has to change. Refused once a
    /// guardian is set; `upgrade_signed` is the only way then.
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        Self::admin(env.clone()).require_auth();
        if env.storage().instance().has(&DataKey::Guardian) {
            panic_with_error!(&env, Error::GuardianRequired);
        }
        // The older name is kept on purpose: it is the call the deployed versions were tested with.
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(wasm_hash);
    }
}

#[cfg(test)]
mod test;
