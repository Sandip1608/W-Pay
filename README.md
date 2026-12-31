# W-Pay

[![CI](https://github.com/Sandip1608/W-Pay/actions/workflows/ci.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/ci.yml)
[![Evidence](https://github.com/Sandip1608/W-Pay/actions/workflows/evidence.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/evidence.yml)
[![Contract build](https://github.com/Sandip1608/W-Pay/actions/workflows/contract-build.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/contract-build.yml)

**Payments for marketplaces on Stellar, where the platform cannot run off with the money.** Every order gets
its own payment address, each sale is split between the seller and the platform by a contract, and if the
platform disappears, sellers and buyers take what is theirs without it.

Built on **Protocol 30 / CAP-84 muxed contract addresses**: one treasury contract (`C...`) becomes unlimited
invoice addresses (`W...` = `C...` + a `uint64` id). No memos, no account per customer. The contract's code
can be put behind a post-quantum key as well, checked by the network itself (**CAP-87**, ML-DSA, also new in
Protocol 30). Built for *Stellar Hacks: Full Orbit*. Runs on testnet.

**[Watch the demo video](https://youtu.be/DXpSyUhYal4)** (4:29).

**Try it: [w-pay.onrender.com](https://w-pay.onrender.com)** (testnet). [Dashboard](https://w-pay.onrender.com) ·
[**marketplace**](https://w-pay.onrender.com/market) · [demo store](https://w-pay.onrender.com/store) ·
[the "operator is gone" lab](https://w-pay.onrender.com/lab) · [which wallets can pay a `W...` address](https://w-pay.onrender.com/wallets).
It runs on a free host that sleeps when idle: the first page can take a minute to load, and the lab's first
treasury opens five minutes after the server wakes. The host has no disk, so the server keeps a copy of its
database in Postgres and restores it at boot: merchants, API keys and invoices survive restarts and deploys
([how](docs/DEPLOY.md)).

```bash
npm install && npm run demo      # → http://127.0.0.1:3000
```

That one command creates the database, writes a `.env` with a friendbot-funded testnet payer and the
treasury address, and starts the API, the dashboard and the hosted checkout pages.

| Hosted checkout (one link per invoice) | Merchant dashboard |
| --- | --- |
| <img src="docs/checkout.png" width="300" alt="Checkout page with QR code"> | <img src="docs/dashboard.png" width="560" alt="Merchant dashboard"> |

## For judges

| | |
| --- | --- |
| **Run it** | `npm install && npm run demo` (Node 20+), or `docker compose up --build` after `npm run setup`. No keys or accounts to prepare. |
| **Try the marketplace** | Open `/market` (on with `DEMO_STORE=true`): Orbit Market, built only on the SDK and webhooks. Open a shop (a testnet account is made for you), list something, buy it, and watch the contract pay the seller 95% and the platform 5% in one transaction. The seller's dashboard reads each order's terms from the contract and shows how to collect without the platform. |
| **Pay from your own wallet** | On any checkout, **Pay with your wallet** opens a chooser of fourteen wallets (Varial/Freighter, xBull, Albedo, LOBSTR, MetaMask and more): W-Pay builds the transfer, the wallet signs it. Paid from the Freighter extension on testnet ([evidence](docs/EVIDENCE.md)). `/wallets` records which wallets can pay a `W...` address; [docs/WALLETS.md](docs/WALLETS.md) says what is known for each. |
| **Try the operator-gone lab** | Open `/lab` on a demo started with `DEMO_LAB=true`: a real treasury whose operator key was thrown away. Collect as the merchant, take back the overpayment as the payer, then run nine theft attempts and read the network's answer to each. |
| **Check it can't run off with the money** | Open [`/solvency`](https://w-pay.onrender.com/solvency) or run `npm run verify:solvency` (no key, no W-Pay server): what the treasury holds next to everything it owes, every invoice read back from contract storage and added up to the contract's own total, what any address is owed, and the admin key's rule changes tried and refused. |
| **Check every claim, with no key** | `npm run verify:evidence` looks up every transaction and contract this repository cites on Stellar's public Horizon and RPC. `npm run verify:wasm` checks that the treasury on testnet runs the contract in this repository, byte for byte. |
| **Tests** | `npm run check`: typecheck, lint and 142 service tests, no network needed (the Postgres one runs in CI, which reports coverage, 87% of lines, on every run). `(cd contracts/treasury && cargo test)`: 53 contract tests. `npm run demo:e2e` makes a real testnet payment and payout. |
| **On chain** | Treasury [`CDQH3D…MPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) on Stellar testnet. [docs/EVIDENCE.md](docs/EVIDENCE.md) lists a transaction for every feature. |
| **Built when** | The whole repository was written during the submission period; the first commit is dated 25 December 2026. |
| **What is not real** | [docs/LIMITS.md](docs/LIMITS.md) says which parts are testnet conveniences and what is not built. [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) says what is still trusted. |

## The problem

A marketplace takes a buyer's payment, keeps its fee and owes the rest to a seller. On Stellar today it has
to tell payments apart with a memo, which buyers forget or mistype, or with an account per customer, which
locks reserves and multiplies keys. And from the moment the buyer pays until the seller is paid out, the
marketplace simply holds the money: sellers and buyers have to trust that it stays honest and stays online.

| | Shared address + memo | One account per customer | **W-Pay (`W...` per invoice)** |
| --- | --- | --- | --- |
| Buyer must type something extra | Yes, the memo | No | **No** |
| Payment stuck if they get it wrong | Yes | No | **No: the id is inside the address** |
| Money locked per customer | None | 1 XLM reserve (1.5 with USDC) and a key to guard | **None; about $0.02 in fees per paid invoice** ([costs](docs/COSTS.md)) |
| Who decides where a sale's money goes | The platform's server | The platform's server | **The address itself: its id is a hash of the recipients, checked by the contract** |
| If the platform disappears | Money is stuck | Money is stuck | **Sellers collect and buyers reclaim with their own keys** |

## What W-Pay does about it

1. **An address per order.** The marketplace calls one endpoint and gets a `W...` address, a hosted checkout
   page and a QR code. The payment says what it is for by where it was sent.
2. **Each sale split by the contract, and fixed by the address.** The id inside a `W...` address is a hash of
   the payout terms (seller, platform fee, up to six parties). The contract opens an invoice only under the
   id its terms hash to, so the address a buyer pays already says who gets the money, and nobody who records
   the payment later, W-Pay's own server included, can name anyone else. One transaction pays everyone, or
   no one.
3. **Mistakes refund themselves.** Overpayments, payments to expired or unknown invoices and payments in the
   wrong asset go back to the sender automatically.
4. **The operator cannot take it, even before it is recorded.** A payment to a `W...` address runs no
   contract code, so somebody has to tell the contract about it. Two keys held apart do: a watchtower notes
   what the token's public transfer event says (which address, from whom, how much), and the contract accepts
   the server's record only if it says the same. The server's key alone cannot say a payment was for another
   invoice or came from someone else, cannot return it to anyone but its sender, and cannot withdraw it. Once
   recorded, the money goes only to that invoice's recipients or back to the people who paid it.
5. **The operator can vanish.** After a set period of operator silence the contract lets sellers collect what
   their invoices owe them and buyers take back the rest, each signing alone. The watchtower's notes cover
   payments that arrive after the service stopped.

```mermaid
flowchart LR
  P[Buyer's wallet] -- "transfer to W... address" --> T[(Treasury contract<br/>one C... address)]
  T -- "transfer event with to_muxed_id" --> R[Stellar RPC]
  R -- getEvents --> W[W-Pay server]
  R -- getEvents --> X[Watchtower<br/>its own key]
  X -- "note: what the transfer event says" --> T
  W -- "credit (must match the note), settle, refund" --> T
  W -- "signed webhook" --> M[Marketplace server]
  T -- "split payout" --> O[Seller, platform fee]
  T -. "collect / reclaim, if the operator is gone" .-> O2[Seller, buyer]
```

### If the operator is gone: try it

`DEMO_LAB=true npm run demo`, then open `/lab`. The server keeps a few treasuries ready, each running the
live treasury's code, each with one invoice paid 12 XLM for a price of 10, and each with its operator key
discarded. Five minutes of silence later (the shortest period the contract accepts; the live treasury waits
14 days) the page lets you:

- **collect as the merchant**: the contract pays the 10 XLM it owes;
- **take back as the payer**: the contract returns the 2 XLM overpaid;
- **try to steal it**: nine attempts, by a stranger and by someone holding the operator's key, simulated on
  the public RPC against that treasury. Each is refused, and the page shows why.

One run, 27 December 2026, on treasury [`CDBHBQ4S…47SBRBOP`](https://stellar.expert/explorer/testnet/contract/CDBHBQ4S34WTD3LXRX3PF3TL6BJOND6AWT2CCGFKLL6Q673C47SBRBOP):
paid [`e088c9bb…91f3de59`](https://stellar.expert/explorer/testnet/tx/e088c9bb02e8299ec5d466bed3242ad494b96fea33ca3c8ca78547b391f3de59), recorded [`aecc3e33…2f37902a`](https://stellar.expert/explorer/testnet/tx/aecc3e33081fa0437df72ed4b1690ccee231a1adaaabf9fc10070ef52f37902a),
then with no operator: the merchant collected 10 XLM [`b2f34b9a…567eafdc`](https://stellar.expert/explorer/testnet/tx/b2f34b9ac42ee50e1f2bd6bc44d6fe5880d67c06bedd5be7acc3b3a6567eafdc) and the payer took back 2 XLM [`81ff3b3a…071e6bc4`](https://stellar.expert/explorer/testnet/tx/81ff3b3ac890f9b303e8b0b03ccc73e3d378db254c0c11c5a128fe11071e6bc4).
The same two calls from a terminal, talking only to Stellar's RPC: `npm run collect` and `npm run reclaim`.

### What a stolen server key can no longer do

Run on the main testnet treasury on 29 December 2026. A payment of 0.2 XLM was sent to the address of an
invoice that pays a merchant 100% ([`e5fba152…80abacf5`](https://stellar.expert/explorer/testnet/tx/e5fba1525aee1fb19cd194b140fe57d3da1f21903f264e324b8c7d2480abacf5)), and then, signing with the operator's key:

| Attempt | The contract's answer |
| --- | --- |
| Record the payment before the watchtower has noted it | refused (`NotAttested`) |
| Return it to a thief before the watchtower has noted it | refused (`NotAttested`) |
| *The watchtower notes it* | [`934f28c8…7f63974c`](https://stellar.expert/explorer/testnet/tx/934f28c88169830c2d9b8f7e9eab3e64f093466315985b80914f35ef7f63974c) |
| Record it for another invoice, one that pays the thief | refused (`NotAttested`) |
| Record it for the right invoice, with the thief as recipient | refused (`IdNotBound`) |
| Record it for the right invoice, with the thief as the sender, to refund it to them | refused (`NotAttested`) |
| Record it as a larger amount | refused (`NotAttested`) |
| Return it to the thief, or return more than was sent | refused (`NotAttested`) |
| Record it truthfully, or return it to its sender | accepted; it was returned: [`5d8ab849…3372d0ce`](https://stellar.expert/explorer/testnet/tx/5d8ab849367349477998c21dd0f5ca36b3bb1b6dc34fd8f0d18344143372d0ce) |

The refusals are simulations on the public RPC, as in the lab. What this does not cover: the operator and
the watchtower lying together, an invoice id being only 64 bits (finding other terms with the same id takes
about 2^64 hashes), and the demo itself, where both keys sit on one machine and the admin and operator are
one key ([docs/THREAT-MODEL.md](docs/THREAT-MODEL.md), [docs/LIMITS.md](docs/LIMITS.md)).

### Every rule change behind a post-quantum signature

Everything above is enforced by the contract's code, so whoever can change that code, or the keys it trusts,
matters most. On the live treasury that power sits behind a second key, the **guardian**: an ML-DSA-65 key
(FIPS 204) kept offline. Since 30 December 2026 the treasury changes its code, its operator, its watchtower
or the operator-silence period only with the admin's signature **and** the guardian's signature on that
exact change, for that treasury, on that network, usable once. The contract checks it with the network's
own ML-DSA verification, which Protocol 30 added (CAP-87). The server's key is the admin and the operator,
and it alone can no longer change a single rule; a forged Ed25519 signature one day would not be enough
either.

On the main treasury: guardian set [`9efd63b1…4076bac4`](https://stellar.expert/explorer/testnet/tx/9efd63b165bab843dd287e319dcbd09aa7f8c4dcb56a994e51db12c44076bac4); the watchtower re-appointed with the guardian's signature,
verified by the network [`5b4259cc…e5ac467d`](https://stellar.expert/explorer/testnet/tx/5b4259cc98a3c6699777e1aff1f20cab8fd5a546ccd53d3bf88ba456e5ac467d). `npm run verify:solvency` tries the admin key alone on `set_operator`,
`set_watchtower`, `set_reclaim_after` and `upgrade`; each is refused with contract error 12, on every run.

### Proof of solvency, from the ledger alone

The contract keeps what it owes as a rule, not a report: `allocated` (credited to invoices) and `pending`
(deposits the watchtower noted that nobody has dealt with yet), per asset, and it refuses any payment that
would leave it holding less. The admin can withdraw only what nobody is owed. [`/solvency`](https://w-pay.onrender.com/solvency)
and `npm run verify:solvency` show it from outside, with no key: the contract's `solvency(asset)`, then every
invoice named by its `credited` events read back from storage and added up. When the sum equals the
contract's total, as it does for all 89 invoices on testnet, no liability is missing from the list, so the
server cannot hide one. Anyone can paste an address and see what the treasury owes it, as a seller or as a
buyer. Unlike a published proof of liabilities, nothing here depends on the operator publishing it.

The earlier trial of the guardian on code upgrades alone:

Run on testnet on 29 December 2026, on a trial treasury [`CCZMV3XE…45YLBD76`](https://stellar.expert/explorer/testnet/contract/CCZMV3XEKRPPKXE62DG3PMGME3XYOLG3F32JTWPAHZIRXIBG45YLBD76)
running the code the main treasury had at the time: guardian set [`721e8b77…bfd8c3c3`](https://stellar.expert/explorer/testnet/tx/721e8b77c74269a658c6ea4865cb97bb3f1862d0c62e3fee599b6f65bfd8c3c3),
code replaced with both signatures [`e278efc9…f750793f`](https://stellar.expert/explorer/testnet/tx/e278efc9bc3393f433c2e823e3f9d34ae83a08832c5abfe7d41ee7eff750793f) for 0.0035 XLM,
guardian replaced with its own approval [`3df54adf…7de78fdb`](https://stellar.expert/explorer/testnet/tx/3df54adf551582cf506ad147fb9a4e199f2fd8cb9a898008328c4f037de78fdb).
The admin's plain `upgrade`, a replayed approval, another ML-DSA key and an approval of different code were
each refused in simulation ([docs/THREAT-MODEL.md](docs/THREAT-MODEL.md)).

## Who it is for

**First: marketplaces and platforms** that take payments for their sellers and keep a fee, and want to tell
those sellers that the platform cannot touch their money. `examples/marketplace` is that case, built only
on the public SDK, the pay button and signed webhooks: **Orbit Market** ([live](https://w-pay.onrender.com/market)),
where sellers open shops with their own Stellar address, every order's address binds the seller's 95% and the
platform's 5%, the contract pays both in one transaction, and a seller's dashboard reads its orders' terms
from the contract. `examples/store` is a one-merchant shop with a membership sold as a subscription.

The same mechanism also serves the following, and each was built and run on testnet
([docs/FEATURES.md](docs/FEATURES.md)):

- shops and freelancers invoicing in XLM or USDC, priced in USD or EUR;
- exchanges and apps that need a permanent deposit address per customer;
- subscriptions the subscriber pays into, with nothing ever pulled from a wallet;
- APIs that charge agents per request: standard x402, or prepaid tabs that pay once for thousands of calls.

No outside business uses W-Pay yet.

## Integrate in twenty lines

`sdk/index.ts` is a single file with no dependencies. Create an invoice, send the customer to the checkout
page, and act only on the signed webhook:

```ts
import { parseWebhook, WPay } from "./sdk";

const wpay = new WPay({ baseUrl: "http://127.0.0.1:3000", apiKey: process.env.WPAY_KEY });

const invoice = await wpay.createInvoice({
  orderRef: "ORDER-1042", asset: "USDC", fiatAmount: "4.99", fiatCurrency: "USD",
  webhookUrl: "https://shop.example/hooks/wpay",
});
redirect(wpay.checkoutUrl(invoice));

// in your webhook handler, with the RAW request body:
const event = parseWebhook(process.env.WPAY_WEBHOOK_SECRET, rawBody, req.headers["x-signature-256"]);
if (event.invoice.status === "PAID") ship(event.invoice.orderRef);

await wpay.refund(invoice.id, { amount: "1.00" });   // back to the customer, enforced by the contract
```

It also covers payouts, payment links, deposit addresses, prepaid tabs (`openTab`, `tabFetch`) and reading the
contract's record of an invoice. `examples/quickstart.ts` is a runnable version with its own webhook receiver.

## What it costs

An address is free to create and costs nothing if it is never paid. When it is paid, the watchtower pays the
network for its note of the deposit and the operator for the contract's record of it. Measured on testnet on
29 December 2026, and in dollars at $0.115 per XLM (CoinGecko, 27 December 2026):

| Transaction | Fee | In dollars |
| --- | --- | --- |
| The watchtower's note of a deposit | 0.0602 XLM | about $0.007 |
| Record the first deposit to an address | 0.1372 XLM | about $0.016 |
| Record each later deposit to the same address | 0.0263 XLM | about $0.003 |
| Pay out | 0.0010 XLM | about $0.0001 |
| Keep the contract alive, roughly every 60 days | 31.5 XLM | about $3.62 |

For 10,000 customers who each pay once that is about 1,984 XLM spent, against 10,000 XLM locked in reserves
with an account per customer. The advantage ends at about 11 deposits per customer. The second attester
roughly doubled the cost per deposit; nothing has been done yet to make its note cheaper. Mainnet fees have
not been measured. [docs/COSTS.md](docs/COSTS.md) has the transactions behind each figure.

## On testnet

| What | Value |
| --- | --- |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Treasury wasm hash | `2ea3e485cec3c286a3f2b16e2afa498dc61602eb5f351b13319a96f17822ea2a` |
| One sale paid out to three parties (merchant 87.5 %, platform 2.5 %, seller 10 %) | [`083b20f5…e370e981`](https://stellar.expert/explorer/testnet/tx/083b20f5f0781e32ae385180c468ce9c760d2e1310cc7268e874c76ee370e981) |
| Orbit Market: an order paid to its own address, then one payout to the seller (95%) and the platform (5%) | [`7f85528d…439f8701`](https://stellar.expert/explorer/testnet/tx/7f85528d06eb9a731f799cca91a280dddd7d3c11b0fcee9a3890f441439f8701) / [`1945b967…cc680101`](https://stellar.expert/explorer/testnet/tx/1945b96784d89079a67985eacd83b41b84369353b46779ab0471bcbbcc680101) |
| An invoice paid from the Freighter extension through the checkout's wallet button | [`b7ebcfec…b918e607`](https://stellar.expert/explorer/testnet/tx/b7ebcfecde04c082996704fa22ea17a83facb04d061b4e1f00d56e75b918e607) |
| Overpayment: the excess refunded to the payer | [`64b57ba9…489163cf`](https://stellar.expert/explorer/testnet/tx/64b57ba9712fa677c908ed30c83c97301e95de1fa487c26f05895e76489163cf) |

[docs/EVIDENCE.md](docs/EVIDENCE.md) has a transaction for every feature and the steps to repeat them.

## Documents

| | |
| --- | --- |
| [docs/FEATURES.md](docs/FEATURES.md) | Everything it does: refunds, splits, x402, tabs, subscriptions, derived addresses, wallets |
| [docs/API.md](docs/API.md) | Endpoints and webhooks |
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | CAP-84, reconciliation and payout rules, code layout |
| [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) | What each key can and cannot do, and what is trusted |
| [docs/LIMITS.md](docs/LIMITS.md) | What is real, what is demo-only, what is not built |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | Testnet transactions for every feature |
| [docs/COSTS.md](docs/COSTS.md) | Measured fees and the comparison with accounts and memos |
| [docs/WALLETS.md](docs/WALLETS.md) | Which wallets can pay a `W...` address, with sources, and how to test one |
| [docs/TESTING.md](docs/TESTING.md) | What the two test suites cover |
| [docs/DEPLOY.md](docs/DEPLOY.md), [docs/MAINNET.md](docs/MAINNET.md) | Hosting, and the mainnet checklist |

## Configuration

See `.env.example`. `npm run demo` fills in `DEMO_PAYER_SECRET` and `TREASURY_CONTRACT_ID` if they are empty
and never overwrites existing values. W-Pay has only been run on testnet; on mainnet the service refuses to
start with the test wallet, the default webhook secret or open signup.
