# W-Pay

[![CI](https://github.com/Sandip1608/W-Pay/actions/workflows/ci.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/ci.yml)
[![Evidence](https://github.com/Sandip1608/W-Pay/actions/workflows/evidence.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/evidence.yml)
[![Contract build](https://github.com/Sandip1608/W-Pay/actions/workflows/contract-build.yml/badge.svg)](https://github.com/Sandip1608/W-Pay/actions/workflows/contract-build.yml)

**Payments for marketplaces on Stellar, where the platform cannot run off with the money.** Every order gets
its own payment address, each sale is split between the seller and the platform by a contract, and if the
platform disappears, sellers and buyers take what is theirs without it.

Built on **Protocol 30 / CAP-84 muxed contract addresses**: one treasury contract (`C...`) becomes unlimited
invoice addresses (`W...` = `C...` + a `uint64` id). No memos, no account per customer. Built for *Stellar
Hacks: Full Orbit*. Runs on testnet.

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
| **Try the operator-gone lab** | Open `/lab` on a demo started with `DEMO_LAB=true`: a real treasury whose operator key was thrown away. Collect as the merchant, take back the overpayment as the payer, then run nine theft attempts and read the network's answer to each. |
| **Check every claim, with no key** | `npm run verify:evidence` looks up every transaction and contract this repository cites on Stellar's public Horizon and RPC. `npm run verify:wasm` checks that the treasury on testnet runs the contract in this repository, byte for byte. |
| **Tests** | `npm run check`: typecheck, lint and 107 service tests, no network needed. `(cd contracts/treasury && cargo test)`: 33 contract tests. `npm run demo:e2e` makes a real testnet payment and payout. |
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
| Money locked per customer | None | 1 XLM reserve (1.5 with USDC) and a key to guard | **None; about $0.01 in fees per paid invoice** ([costs](docs/COSTS.md)) |
| Who decides where a sale's money goes | The platform's server | The platform's server | **The contract: only that sale's recipients and its payer** |
| If the platform disappears | Money is stuck | Money is stuck | **Sellers collect and buyers reclaim with their own keys** |

## What W-Pay does about it

1. **An address per order.** The marketplace calls one endpoint and gets a `W...` address, a hosted checkout
   page and a QR code. The payment says what it is for by where it was sent.
2. **Each sale split by the contract.** The payout terms (seller, platform fee, up to six parties) are
   written into the treasury contract with the first deposit and can never be changed. One transaction pays
   everyone, or no one.
3. **Mistakes refund themselves.** Overpayments, payments to expired or unknown invoices and payments in the
   wrong asset go back to the sender automatically.
4. **The operator cannot take it.** The key the server holds can only send an invoice's money to that
   invoice's recipients or back to the people who paid it. Money credited to an invoice cannot be withdrawn.
5. **The operator can vanish.** After a set period of operator silence the contract lets sellers collect what
   their invoices owe them and buyers take back the rest, each signing alone. A separate watchtower key
   covers payments that arrive after the service stopped.

```mermaid
flowchart LR
  P[Buyer's wallet] -- "transfer to W... address" --> T[(Treasury contract<br/>one C... address)]
  T -- "transfer event with to_muxed_id" --> R[Stellar RPC]
  R -- getEvents --> W[W-Pay server]
  W -- "credit, settle, refund" --> T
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

## Who it is for

**First: marketplaces and platforms** that take payments for their sellers and keep a fee, and want to tell
those sellers that the platform cannot touch their money. `examples/store` is a small shop built only on the
public SDK, the pay button and signed webhooks.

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

An address is free to create and costs nothing if it is never paid. When it is paid, the operator pays the
network for the contract's record of the deposit. Measured on testnet, and in dollars at $0.115 per XLM
(CoinGecko, 27 December 2026):

| Transaction | Fee | In dollars |
| --- | --- | --- |
| Record the first deposit to an address | 0.0879 XLM | about $0.010 |
| Record each later deposit to the same address | 0.0172 XLM | about $0.002 |
| Pay out | 0.0010 XLM | about $0.0001 |
| Keep the contract alive, roughly every 60 days | 16.9 XLM | about $1.95 |

For 10,000 customers who each pay once that is about 889 XLM spent, against 10,000 XLM locked in reserves
with an account per customer. The advantage ends at about 55 deposits per customer. Mainnet fees have not
been measured. [docs/COSTS.md](docs/COSTS.md) has the transactions behind each figure.

## On testnet

| What | Value |
| --- | --- |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Treasury wasm hash | `ec2d86f5b39297c4de92c71190ebba4005dc5642170bb84dc50f7ff523549347` |
| One sale paid out to three parties (merchant 87.5 %, platform 2.5 %, seller 10 %) | [`083b20f5…e370e981`](https://stellar.expert/explorer/testnet/tx/083b20f5f0781e32ae385180c468ce9c760d2e1310cc7268e874c76ee370e981) |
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
| [docs/TESTING.md](docs/TESTING.md) | What the two test suites cover |
| [docs/DEPLOY.md](docs/DEPLOY.md), [docs/MAINNET.md](docs/MAINNET.md) | Hosting, and the mainnet checklist |

## Configuration

See `.env.example`. `npm run demo` fills in `DEMO_PAYER_SECRET` and `TREASURY_CONTRACT_ID` if they are empty
and never overwrites existing values. W-Pay has only been run on testnet; on mainnet the service refuses to
start with the test wallet, the default webhook secret or open signup.
