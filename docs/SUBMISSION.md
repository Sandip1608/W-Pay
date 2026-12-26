# Submission notes: Stellar Hacks: Full Orbit

Text and a demo plan for the DoraHacks entry. Scoring is working product 30, innovation 25, market fit 25,
code quality 20, so each part below says which of those it is evidence for.

## One line

W-Pay gives every invoice its own Stellar address, so a payment says what it is for by where it was sent:
no memos, no account per customer, and money sent wrongly goes back by itself.

## Description (paste into DoraHacks)

**Problem.** A business taking payments on Stellar has to tell them apart. Today that means asking payers to
type a memo, which they forget or mistype, or opening an account per customer, which costs reserves and
keys. Either way someone ends up matching payments to orders by hand and refunding mistakes manually.

**What W-Pay does.** Protocol 30 added muxed contract addresses (CAP-84): one contract address plus a 64-bit
id is a valid `W...` address. W-Pay turns one treasury contract into an unlimited number of invoice
addresses. A merchant calls one API endpoint and gets an address, a hosted checkout page and a QR code. When
the payment arrives W-Pay marks the invoice paid, sends a signed webhook and can pay the merchant out.

**What the address-per-invoice design adds.**

- Overpayments, payments to expired or unknown invoices and payments in the wrong asset are refunded
  automatically to the sender.
- One payout can be split between a merchant, a seller and a platform fee in a single transaction.
- The treasury contract, not the server, enforces where an invoice's money may go: only to the recipients
  recorded for it, or back to the people who paid it.
- Invoices can be priced in USD or EUR and paid in XLM or USDC at a locked rate.
- The same mechanism charges per API request: standard x402 for agents, and prepaid tabs that pay once and
  then serve thousands of requests without a transaction each.
- Subscriptions the subscriber pays into: a permanent address per subscriber, each payment buys a period,
  and nothing is ever pulled from a wallet. No allowance to grant, nothing to revoke.
- If the service disappears, nobody is stuck. After a set period of operator silence the contract lets
  merchants collect what their invoices owe them and payers take back the rest, each with their own key. A
  separate watchtower key covers payments that arrive after the service stopped. Proven on testnet.
- Addresses a merchant computes offline from its own order reference and a secret key: ten thousand
  invoices can be stamped with their own addresses with no API call and no on-chain cost. A customer can
  even pay before the merchant has told the server about the invoice: the payment is held, then credited
  when the reference is registered, or returned if it never is.
- A one-file TypeScript SDK, an embeddable pay button and CSV export for the merchant's side.

**Who it is for.** Online shops and freelancers invoicing in stablecoins, marketplaces that split each sale,
exchanges and apps that need a deposit address per customer, subscription businesses, and API providers
charging agents per call.

**Proof it fits.** The repository includes Orbit Supply, a small shop built only on the public SDK, the pay
button and signed webhooks, with a membership sold as a subscription. It runs on the hosted demo at `/store`.
`npm run compare:cost` puts numbers on the alternative: 10,000 customers with an account each lock 10,000 XLM
in reserves (15,000 with USDC); with W-Pay nothing is locked and about 889 XLM is spent on fees, measured on
testnet. The README states where that advantage ends (customers with more than about 55 deposits each).

**Status.** Runs on Stellar testnet; the code follows the configured network and `docs/MAINNET.md` is the
mainnet checklist. Treasury contract
`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`. The README lists a testnet transaction for every
feature above. 93 service tests and 33 contract tests run in CI. Everything was built during the submission
period.

## Demo video plan (about three minutes)

| Time | Show | Say | Evidence for |
| --- | --- | --- | --- |
| 0:00 | Two payments with a mistyped memo in a block explorer | The problem: payments that do not say what they are for | Market fit |
| 0:20 | Dashboard: create a merchant, create a 5 USDC invoice | One call, one address, nothing for the payer to type | Working product |
| 0:45 | Checkout page and QR, pay it, row turns PAID, webhook DELIVERED | Reconciled in seconds with a signed webhook | Working product |
| 1:10 | The transaction on Stellar Expert: `to_muxed_id` in the transfer event | This is CAP-84: one contract, the id names the invoice | Innovation |
| 1:30 | Send too much, then pay an expired invoice | Both come back by themselves, with the refund transaction | Innovation |
| 1:55 | Invoice with a split, click Pay out, one transaction with three recipients | The contract will only pay the recipients recorded for the invoice | Innovation |
| 2:15 | `/store`: buy the star map, pay, licence key appears; then Join and the subscriber page | A real shop on the public SDK; subscriptions with nothing pulled from the wallet | Market fit, innovation |
| 2:35 | `npm run agent:x402` and `npm run compare:cost` | Agents pay per request; 10,000 XLM of reserves not locked | Market fit |
| 2:50 | `npm run check` passing, CI page, the judges table in the README | Tested, linted, one command to run | Code quality |

Record against the hosted demo so the URL in the video is the one judges can open.

## Before submitting

- [ ] Repository is public.
- [ ] Hosted demo is up and its URL is at the top of the README and in the DoraHacks entry.
- [ ] Video is uploaded and linked in both places.
- [ ] `npm run check` and the CI run on `main` are green.
- [ ] `DEMO_STORE=true` is set on the host and `/store` opens.
- [ ] Create one invoice of each kind on the hosted demo so the dashboard is not empty when a judge opens it.
