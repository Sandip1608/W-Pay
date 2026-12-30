# Threat model

What each party can and cannot do to the money in the treasury, and what is still trusted. The rules
below are the contract's (`contracts/treasury/src/lib.rs`), not the server's: a server that is
compromised or gone cannot break them.

Not audited. This is our own review.

## Who holds what

| Party | Holds | Can | Cannot |
|---|---|---|---|
| **Payer** | Their own wallet key | Pay an invoice's `W...` address. After the operator has been silent for the waiting period: take back what they paid and the invoice does not owe its recipients (`reclaim`), or a payment the watchtower noted (`reclaim_noted`) | Take back more than they paid, or the part reported as earned by the merchant. Act while the operator is active |
| **Recipient** (merchant, seller, platform) | Their own payout key | Receive payouts. After the same silence: have the invoice pay out what it owes, to all its recipients in their recorded shares (`collect`) | Change the shares. Collect more than is owed, or twice. Act while the operator is active |
| **Operator** (the server's key) | One hot key | Record a deposit the watchtower has noted, exactly as noted (`credit`), pay an invoice out to its recorded recipients (`settle`), refund a payer up to what that payer paid (`refund`), return a noted deposit that belongs to no invoice to the sender the watchtower noted (`give_back`), report what an invoice has earned (`confirm`) | Record a deposit the watchtower has not noted, or record it for another invoice, sender, asset or amount. Choose an invoice's recipients: the id in the address is the hash of its terms. Send an invoice's money to any address that is not one of its recipients or payers. Return an unrecorded deposit to anyone but its sender. Withdraw anything (`withdraw` is the admin's) |
| **Admin** | One key, meant for cold storage | Appoint the operator and the watchtower, set the waiting period (5 minutes to 90 days), replace the contract's code (`upgrade`), put code changes behind a guardian (`set_guardian`, once) | Once a guardian is set: replace the code, or the guardian, by itself. Before that nothing is out of its reach: see "What is trusted" |
| **Guardian** (optional) | An ML-DSA-65 key, kept offline | Approve one code change or its own replacement at a time, by signing the code's hash for this treasury, this network and the next approval number | Act without the admin's signature. Move money or change any setting. Approve anything twice |
| **Watchtower** | A key kept apart from the operator, on another machine | Note each deposit as the token's public transfer event shows it: the invoice id it was sent to, the asset, the sender, the amount (`note`). That note is the second word the operator's `credit` and `give_back` need, and it lets the sender take the deposit back after the silence | Move money. Record a deposit for an invoice or choose who an invoice pays. Note a deposit the operator already dealt with |
| **Anyone else** | Nothing | Read everything | Call anything that moves money or changes a setting |

`/lab` on a running demo tries nine of the "cannot" entries against a real treasury and shows the
network's answer to each. The contract's 47 tests cover the rest.

## What is trusted

1. **The operator and the watchtower, together, on which deposit belongs to which invoice.** A
   transfer to a `W...` address runs no contract code, so the contract cannot see deposits by
   itself. With a watchtower appointed, the contract accepts the operator's record of a deposit
   only if the watchtower noted the same deposit: same invoice id, asset, sender and amount. One
   key alone cannot misattribute a payment, name a false sender to refund it to, or return it to
   anyone but its sender; both keys together can. Anyone can check either one against the token's
   public transfer event, which carries the invoice id (`to_muxed_id`). The two must really be
   apart for this to mean anything: other machines, ideally other people. In `npm run demo` they
   are not (`WATCHTOWER_IN_PROCESS`), and a treasury with no watchtower appointed falls back to
   the operator's word alone.
   Neither of them chooses who an invoice pays. An invoice id is the first eight bytes of
   SHA-256("w-pay invoice id v1" ‖ the payout terms as XDR ‖ a salt), and the contract opens an
   invoice only under the id its terms hash to. The address a buyer paid therefore fixes the
   recipients. Its strength is that of 64 bits: finding other terms that hash to a given id
   takes about 2^64 attempts, which is out of reach for a stolen key and not for a very
   well-funded attacker. A merchant can check that an address commits to its terms with the
   SDK's `addressPays`, or compute the address itself with `deriveAddress`.
2. **The operator's report of what an invoice has earned.** It decides how an invoice's money is
   split between "owed to the merchant" and "the payer's" when the operator is gone. A dishonest
   operator could report too much or too little before disappearing. Either way the money reaches
   the merchant or the payer.
3. **The admin key and the guardian, together.** `upgrade` can replace the code, and with it every
   rule here; `set_operator`, `set_watchtower` and `set_reclaim_after` choose who is trusted. Once a
   **guardian** is set, each of these works only through its `_signed` form, which needs the
   admin's signature and an ML-DSA-65 signature over network id ‖ treasury address ‖ approval
   number ‖ action ‖ subject (the code hash, the SHA-256 of the new address, or the new period),
   verified by the network (Protocol 30, CAP-87). The admin cannot remove or replace the guardian
   without the guardian's own signature. What that leaves trusted: the admin and the guardian
   acting together, and the guardian's seed not being lost, because without it the code and the
   keys can never change again. The main testnet treasury has had a guardian since 30 December
   2026 ([Evidence](EVIDENCE.md)); a timelock on rule changes is not built.
4. **The watchtower alone, for money not credited to an invoice.** A dishonest watchtower could
   note a deposit that never happened, and after the operator's silence its named sender could
   take that amount out of money that is not credited to any invoice. Credited money is out of
   its reach. A watchtower that stops noting stops new deposits from being recorded; their
   senders are not at risk, but payouts wait until it is back or the admin appoints another.
5. **The admin and the operator being one key, as in the demo.** With the guardian set, that key
   cannot appoint its own watchtower or operator, change the waiting period or the code. What it
   can still do as admin is `withdraw` money nobody is owed: not credited to an invoice and not
   noted by the watchtower. A deposit in the minutes between its arrival and the watchtower's note
   is such money. Give the operator its own key and keep the admin's cold to close that too.

## Known limits

- **A live operator keeps the door shut.** An operator that is running but refuses to pay out still
  counts as active, so `collect` and `reclaim` stay closed. The contract protects against an
  operator that disappears, not one that stalls. Because a stalling operator cannot take the money
  either, it has nothing to gain.
- **Overpayments before a refund.** `settle` may pay an invoice's whole balance to its recipients,
  including an overpayment the server has not refunded yet. The server refunds overpayments first;
  the contract does not force that order.
- **Rent.** The contract's records expire unless their lifetime is extended. Every operator call
  extends the ones it touches to 90 days. A treasury abandoned for longer than that would need its
  entries restored before anyone could collect or reclaim.
- **The server.** API keys are stored as SHA-256 hashes, webhooks are signed with a per-merchant
  secret, unauthenticated endpoints are rate limited per client, and pages are served with a
  content security policy that refuses third-party scripts and framing. It is a single process
  with a SQLite file: there is no replication, and a lost database loses the invoice-to-order
  mapping (the money and the on-chain records are unaffected).

## How to check these claims yourself

| Claim | Check |
|---|---|
| The treasury on testnet runs this repository's contract | `(cd contracts/treasury && stellar contract build) && npm run verify:wasm` |
| Every transaction the README cites happened and succeeded | `npm run verify:evidence` |
| The contract refuses each theft | `/lab` on a demo, or `(cd contracts/treasury && cargo test)` |
| An address commits to the recipients the API reports | `addressPays({ wAddress, terms, salt })` from `sdk/index.ts`, or the contract's `id_for(recipients, salt)` |
| Merchant and payer are paid without the operator | `/lab`, or `npm run collect` and `npm run reclaim` |
