# Submission notes: Stellar Hacks: Full Orbit

Text and a demo plan for the DoraHacks entry. Scoring is working product 30, innovation 25, market fit 25,
code quality 20, so each part below says which of those it is evidence for.

## One line

W-Pay is payments for marketplaces on Stellar where the platform cannot run off with the money: every order
gets its own address, a contract splits each sale between seller and platform, and if the platform
disappears, sellers and buyers take what is theirs without it.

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
- The server cannot lie about a payment either. The id inside each address is a hash of who it pays, checked
  by the contract, and a deposit is recorded only when an independent watchtower's note of the public
  transfer event and the server's record agree. On testnet, eight attempts to record or return a real
  payment falsely with the server's key were refused.
- Invoices can be priced in USD or EUR and paid in XLM or USDC at a locked rate.
- The same mechanism charges per API request: standard x402 for agents, and prepaid tabs that pay once and
  then serve thousands of requests without a transaction each.
- Subscriptions the subscriber pays into: a permanent address per subscriber, each payment buys a period,
  and nothing is ever pulled from a wallet. No allowance to grant, nothing to revoke.
- If the service disappears, nobody is stuck. After a set period of operator silence the contract lets
  merchants collect what their invoices owe them and payers take back the rest, each with their own key. A
  separate watchtower key covers payments that arrive after the service stopped. Proven on testnet, and
  anyone can try it in a browser at `/lab`: a treasury whose operator key was thrown away, plus nine theft
  attempts simulated on the public RPC.
- Addresses a merchant computes offline from its own order reference and a secret key: ten thousand
  invoices can be stamped with their own addresses with no API call and no on-chain cost. A customer can
  even pay before the merchant has told the server about the invoice: the payment is held, then credited
  when the reference is registered, or returned if it never is.
- The one key that could still rewrite the rules, the admin's upgrade key, can be put behind a post-quantum
  guardian: an ML-DSA-65 signature on the exact code hash, verified by the network (CAP-87, also new in
  Protocol 30). Run on testnet on a trial treasury.
- Customers pay from the wallet they already have: the checkout's **Pay with your wallet** offers fourteen
  (Varial/Freighter, xBull, Albedo, LOBSTR, MetaMask and more) through Stellar Wallets Kit. W-Pay builds the
  transfer and the wallet only signs it, so a wallet whose Send screen does not yet accept `W...` addresses
  can still pay. Paid from the Freighter extension on testnet; which wallets work is tracked openly.
- A one-file TypeScript SDK, an embeddable pay button and CSV export for the merchant's side.

**Who it is for.** First, marketplaces and platforms that take payments for their sellers and keep a fee.
The same mechanism also serves shops and freelancers invoicing in stablecoins, exchanges and apps that need
a deposit address per customer, subscription businesses, and API providers charging agents per call. No
outside business uses it yet.

**Proof it fits.** The repository includes **Orbit Market**, a small multi-seller marketplace built only on
the public SDK and signed webhooks, the case W-Pay is for: sellers open a shop with their own Stellar address,
every order's address binds the seller's 95% and the platform's 5%, the contract pays both in one transaction,
and each seller's dashboard reads its orders' terms from the contract and shows how to collect without the
platform (<https://w-pay.onrender.com/market>). Orbit Supply, a one-merchant shop with a membership sold as a
subscription, runs beside it (<https://w-pay.onrender.com/store>). Which wallets can pay a `W...` address is
tracked openly at <https://w-pay.onrender.com/wallets> and in [WALLETS.md](WALLETS.md).
`npm run compare:cost` puts numbers on the alternative: 10,000 customers with an account each lock 10,000 XLM
in reserves (15,000 with USDC); with W-Pay nothing is locked and about 1,984 XLM is spent on fees, measured on
testnet. [COSTS.md](COSTS.md) states where that advantage ends (customers with more than about 11 deposits each).

**Status.** Runs on Stellar testnet; the code follows the configured network and `docs/MAINNET.md` is the
mainnet checklist. Treasury contract
`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`. [EVIDENCE.md](EVIDENCE.md) lists a testnet transaction for every
feature above. 133 service tests (87% line coverage, reported on every run) and 47 contract tests run in CI, a daily job re-checks every cited transaction on public
sources, and another rebuilds the contract and compares it with the one on testnet. Everything was built during the submission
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
| 2:35 | `/lab`: the door is open, click Collect and Take back, then Run the nine attempts | The operator's key is gone and the seller and buyer still get paid; nine thefts refused by the network | Innovation, working product |
| 2:50 | `npm run check` passing, CI page, the judges table in the README | Tested, linted, one command to run | Code quality |

Record against the hosted demo so the URL in the video is the one judges can open.

## Before submitting

- [ ] Repository is public.
- [ ] Hosted demo is up and its URL is at the top of the README and in the DoraHacks entry.
- [ ] Video is uploaded and linked in both places.
- [ ] `npm run check` and the CI run on `main` are green.
- [ ] `DEMO_STORE=true` is set on the host and `/store` opens.
- [ ] `DEMO_LAB=true` is set on the host and `/lab` shows a treasury (the first one opens five minutes after start).
- [ ] `WATCHTOWER_SECRET` and `WATCHTOWER_IN_PROCESS=true` are set on the host, and a test invoice can be paid out (without a running watchtower, payouts wait forever).
- [ ] The three badges at the top of the README are green; the contract-build workflow has not run on GitHub yet.
- [ ] Create one invoice of each kind on the hosted demo so the dashboard is not empty when a judge opens it.
