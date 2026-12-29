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
| **Operator** (the server's key) | One hot key | Record a deposit against an invoice (`credit`), pay an invoice out to its recorded recipients (`settle`), refund a payer up to what that payer paid (`refund`), return money not credited to any invoice (`withdraw`, `give_back`), report what an invoice has earned (`confirm`) | Send an invoice's money to any address that is not one of its recipients or payers. Change an invoice's payout terms after its first deposit. Withdraw money that is credited to an invoice |
| **Admin** | One key, meant for cold storage | Appoint the operator and the watchtower, set the waiting period (5 minutes to 90 days), replace the contract's code (`upgrade`), put code changes behind a guardian (`set_guardian`, once) | Once a guardian is set: replace the code, or the guardian, by itself. Before that nothing is out of its reach: see "What is trusted" |
| **Guardian** (optional) | An ML-DSA-65 key, kept offline | Approve one code change or its own replacement at a time, by signing the code's hash for this treasury, this network and the next approval number | Act without the admin's signature. Move money or change any setting. Approve anything twice |
| **Watchtower** | A key kept apart from the operator | Note a deposit the operator has not recorded, so its sender can take it back after the silence | Move money. Note a deposit the operator already recorded |
| **Anyone else** | Nothing | Read everything | Call anything that moves money or changes a setting |

`/lab` on a running demo tries nine of the "cannot" entries against a real treasury and shows the
network's answer to each. The contract's 41 tests cover the rest.

## What is trusted

1. **The operator's word on which deposit belongs to which invoice.** A transfer to a `W...` address
   runs no contract code, so the contract cannot see deposits by itself. The operator attests each
   one. Anyone can check an attestation against the token's public transfer event, which carries
   the invoice id (`to_muxed_id`), and `npm run verify:evidence` does that for the transactions this
   repository cites. A dishonest operator could credit a deposit to the wrong invoice. The money
   would then go to that invoice's merchant or back to the named payer, never to the operator.
2. **The operator's report of what an invoice has earned.** It decides how an invoice's money is
   split between "owed to the merchant" and "the payer's" when the operator is gone. A dishonest
   operator could report too much or too little before disappearing. Either way the money reaches
   the merchant or the payer.
3. **The admin key.** `upgrade` can replace the code, and with it every rule here. Today the admin
   and the operator are the same account. Before a treasury holds meaningful sums the admin role
   should move to a multisig account (`docs/MAINNET.md`); a timelock on upgrades is not built.
   The admin can narrow this trust with a **guardian**: after `set_guardian`, the code changes only
   through `upgrade_signed`, which needs the admin's signature and an ML-DSA-65 signature over
   network id ‖ treasury address ‖ approval number ‖ action ‖ code hash, verified by the network
   (Protocol 30, CAP-87). The admin cannot remove or replace the guardian without the guardian's
   own signature. What that leaves trusted: the admin and the guardian acting together, and the
   guardian's seed not being lost, because without it the code can never change again. The main
   testnet treasury has no guardian set; the mechanism was run on a trial treasury
   ([Evidence](EVIDENCE.md)).
4. **The watchtower, for money not credited to an invoice.** A dishonest watchtower could note a
   deposit that never happened, and after the operator's silence its named sender could take that
   amount out of money that is not credited to any invoice. Credited money is out of its reach.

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
| Merchant and payer are paid without the operator | `/lab`, or `npm run collect` and `npm run reclaim` |
