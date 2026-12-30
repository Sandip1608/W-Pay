# Submission notes: Stellar Hacks: Full Orbit

Text, links and the demo video's chapters for the DoraHacks entry. Scoring is working product 30, innovation
25, market fit 25, code quality 20, so the video chapters say which of those each part is evidence for.

## Links

| | |
| --- | --- |
| Live demo (Stellar testnet) | <https://w-pay.onrender.com> · [marketplace](https://w-pay.onrender.com/market) · [the "operator is gone" lab](https://w-pay.onrender.com/lab) · [wallets](https://w-pay.onrender.com/wallets) |
| Repository | <https://github.com/Sandip1608/W-Pay> |
| Demo video (4:29) | **VIDEO LINK: add after uploading** |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Every claim, with its transaction | [docs/EVIDENCE.md](EVIDENCE.md) |

## One line

W-Pay is payments for marketplaces on Stellar where the platform cannot run off with the money: every order
gets its own address, a contract splits each sale between seller and platform, and if the platform
disappears, sellers and buyers take what is theirs without it.

## Description (paste into DoraHacks)

**Problem.** A marketplace takes the buyer's payment, keeps its fee and owes the rest to the seller. On
Stellar today it has to tell payments apart with a memo, which buyers forget or mistype, or with an account
per customer, which costs reserves and keys. And from the moment the buyer pays until the seller is paid
out, the marketplace simply holds the money: sellers and buyers have to trust it to stay honest and online.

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
  separate watchtower key covers payments that arrive after the service stopped; on the hosted demo a second
  copy of it runs on GitHub's machines, apart from the server. Proven on testnet, and
  anyone can try it in a browser at `/lab`: a treasury whose operator key was thrown away, plus nine theft
  attempts simulated on the public RPC.
- Addresses a merchant computes offline from its own order reference and a secret key: ten thousand
  invoices can be stamped with their own addresses with no API call and no on-chain cost. A customer can
  even pay before the merchant has told the server about the invoice: the payment is held, then credited
  when the reference is registered, or returned if it never is.
- Every rule change sits behind a post-quantum key. On the live treasury, new code, a new operator, a new
  watchtower or a new waiting period needs an ML-DSA-65 signature from an offline guardian, verified by the
  network (CAP-87, also new in Protocol 30). The server's own key, tried alone, is refused every time.
- Proof of solvency anyone can run, with no key and no W-Pay server: the contract keeps what it owes and
  refuses any payment that would break it; `/solvency` and `npm run verify:solvency` read every invoice back
  from contract storage and add them up to the contract's own total (89 of 89 on testnet), and anyone can
  look up what the treasury owes their address.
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
feature above. 142 service tests (line coverage reported on every run) and 53 contract tests run in CI, a daily job re-checks every cited transaction on public
sources, and another rebuilds the contract and compares it with the one on testnet. Everything was built during the submission
period.

## Demo video (4:29)

`W-Pay demo - narrated.mp4`, recorded against the hosted demo, so every page in it is one judges can open.
The real Varial (Freighter) extension signs the payment on camera.

| Time | Chapter | Shows | Evidence for |
| --- | --- | --- | --- |
| 0:00 | The idea | Animated: the problem (memos, an account per customer, trusting the platform), one contract becoming an address per order, the money flow (95/5 split, the watchtower, automatic refunds, collecting if the platform is gone) | Innovation, market fit |
| 1:15 | Orbit Market | A buyer picks a poster; the order's own address names the seller's 95% and the platform's 5% | Market fit |
| 1:35 | Pay with a real wallet | Checkout, the 14-wallet chooser, Varial showing the exact transfer, PAID with no memo | Working product |
| 2:07 | One transaction, two payees | The contract pays the seller and the platform together; the seller reads the order's terms from the contract | Innovation, working product |
| 2:35 | The operator is gone | The lab: a treasury whose operator key was thrown away; nine unauthorised attempts to move the money, all refused by the network | Innovation |
| 2:57 | Check it yourself | `/solvency`: what the treasury holds next to everything it owes, 90 invoices read back from the contract adding up to its total, an address's own lookup, and the server's key trying four rule changes, each refused because of the post-quantum guardian | Innovation, working product |
| 3:25 | Mistakes refund themselves | Dashboard: a 1 XLM invoice paid, overpaid by 0.1, the excess returned automatically | Working product |
| 4:02 | Also built | Payment links, deposit addresses, subscriptions, x402 and prepaid tabs, offline addresses, post-quantum upgrades, SDK; every claim backed by a transaction | Innovation, code quality |

## Before submitting

Ticked items were checked on 29 December 2026.

- [ ] Repository is public. (The GitHub watchtower's schedule starts by itself once it is.)
- [ ] GitHub repository description and website are set.
- [x] Hosted demo is up and its URL is at the top of the README.
- [ ] Video is uploaded (YouTube, unlisted) and linked in the README, in **Links** above and in the DoraHacks entry.
- [x] `npm run check` and every workflow on `main` (CI, evidence, contract build) are green, so the README badges are too.
- [x] `DEMO_STORE=true` on the host: `/store` and `/market` open, with two sample shops in the marketplace.
- [x] `DEMO_LAB=true` on the host: `/lab` shows a treasury, collect and take back work, nine of nine attempts refused.
- [x] `WATCHTOWER_SECRET` and `WATCHTOWER_IN_PROCESS=true` on the host; payouts go through. `WATCHTOWER_SECRET` is also a repository secret for the GitHub watchtower.
- [x] `DATABASE_URL` on the host: merchants and invoices survive restarts and deploys.
- [x] `npm run verify:evidence`: every cited transaction holds.
- [ ] The Gemini API keys used for the narration are deleted in AI Studio (both were pasted into a chat).
- [ ] DoraHacks entry submitted with the description above, the repository and the video.
