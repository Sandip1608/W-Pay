# W-Pay

Accept XLM and USDC on Stellar with a unique payment address per invoice — no memos, no per-customer
accounts. Mistaken payments refund themselves, payouts can be split between several parties in one
transaction, and the same mechanism charges per API request over HTTP 402.

Built on **Protocol 30 (Bell) / CAP-84 muxed contract addresses**: one treasury contract (`C...`) becomes
unlimited invoice addresses (`W...` = `C...` + a `uint64` id). Built for *Stellar Hacks: Full Orbit*.

```bash
npm install && npm run demo      # → http://127.0.0.1:3000
```

That one command creates the SQLite DB, generates a `.env` (fresh friendbot-funded testnet payer + treasury
address), and starts the API, the event poller, the dashboard and the hosted checkout pages.

| Hosted checkout (one link per invoice) | Merchant dashboard |
| --- | --- |
| <img src="docs/checkout.png" width="300" alt="Checkout page with QR code"> | <img src="docs/dashboard.png" width="560" alt="Merchant dashboard"> |

## For judges

| | |
| --- | --- |
| **Run it** | `npm install && npm run demo` (Node 20+), or `docker compose up --build` after `npm run setup`. No keys or accounts to prepare: setup funds a testnet payer by itself. |
| **Check it** | `npm run check` runs the typecheck, the linter and 93 service tests without any network. `(cd contracts/treasury && cargo test)` runs the 33 contract tests. `npm run demo:e2e` makes a real testnet payment and payout and prints both transaction hashes. |
| **On chain** | Treasury contract [`CDQH3D…MPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) on Stellar testnet. [Live on testnet](#live-on-testnet) lists a transaction for every feature. |
| **Built when** | The whole repository was written during the Full Orbit submission period; the first commit is dated 25 December 2026. There is no earlier codebase behind it. |
| **What is not real** | [What is real, what is demo-only](#what-is-real-what-is-demo-only) says exactly which parts are testnet conveniences. |

```mermaid
flowchart LR
  P[Payer wallet or agent] -- "transfer to W... address" --> T[(Treasury contract<br/>one C... address)]
  T -- "transfer event with to_muxed_id" --> R[Stellar RPC]
  R -- getEvents --> W[W-Pay poller]
  W --> D[(SQLite<br/>invoices, payments)]
  W -- "credit, settle, refund" --> T
  W -- "signed webhook" --> M[Merchant server]
  M -- "REST API or SDK" --> A[W-Pay API]
  A --> D
  T -- "payout, split or refund" --> O[Merchant, partners, payer]
```

## Who it is for

- **Online merchants and invoicing tools.** Create an invoice by API, send the customer a checkout link,
  receive a signed webhook when it is paid, and have the money swept to your own account.
- **Exchanges, custodians and wallets-as-a-service.** Give every user a permanent deposit address
  (`POST /api/deposit-addresses`), get a webhook per deposit, and sweep the lot in one payout.
- **People who sell without writing code.** A payment link to paste in a chat, an email or a bio.
- **APIs and AI agents.** Charge per request, either one payment per call or from a prepaid tab.
- **Subscription businesses.** Each subscriber gets an address of their own; paying it renews them. Nothing
  is ever pulled from a customer's wallet.

Both solve the same problem today in one of two ways, and both hurt:

| | Shared address + memo | One account per customer | **W-Pay (`W...` per invoice)** |
| --- | --- | --- | --- |
| Customer must type something extra | Yes, the memo | No | **No** |
| Deposit lost or stuck if they get it wrong | Yes — forgotten memos are a top support cost | No | **No — the id is inside the address** |
| Money locked per customer | None | 1 XLM reserve (1.5 with a USDC trustline) + a key to guard | **None; about 0.08 XLM in fees per paid invoice** ([measured](#what-it-costs)) |
| Funds end up | One account | Scattered; must be swept from each | **One treasury, paid out per invoice** |
| Works for contract (smart-wallet) treasuries | No | No | **Yes** |

## What a merchant gets

1. **An API key** (`POST /api/merchants`) tied to a payout address. Everything is scoped to that key.
2. **Invoices in XLM or USDC** (or any Stellar Asset Contract), each with its own `W...` address.
3. **A hosted checkout page** at `/pay/<invoice id>`: amount, QR code, address, live status. No login.
4. **Signed webhooks** when an invoice becomes `UNDERPAID`, `PAID` or `OVERPAID`, and when it is paid out.
5. **Payouts**: `POST /api/invoices/:id/settle` moves what the invoice received from the treasury to the
   merchant's payout address — or set `AUTO_SETTLE=true` and it happens the moment an invoice is paid.
6. **Prices in USD or EUR.** Send `fiatAmount: "12.50", fiatCurrency: "USD"` instead of an asset amount; the
   invoice is converted at the current rate, rounded up to the stroop, and the rate is held until the invoice
   expires (15 minutes unless you say otherwise). The checkout shows both figures and a countdown.
7. **A "Pay with your wallet" button** on the checkout, and **a one-line button for your own site**
   (`embed.js`) — see [Getting paid from real wallets](#getting-paid-from-real-wallets).
8. **A CSV export** of invoices, payments, refunds and payouts for bookkeeping (`GET /api/export/invoices.csv`,
   or the button on the dashboard).
9. **Payment links.** `POST /api/payment-links` (or the dashboard) gives one URL to share; every visitor who
   opens it gets their own invoice and their own `W...` address, so two customers can never be confused.
10. **Customer deposit addresses.** A permanent `W...` address per customer with no fixed amount: every
    deposit is credited in full, each one fires a `deposit.received` webhook, and `settle` sweeps what has
    accumulated. This is the exchange "deposit address + memo" flow without the memo.
11. **Automatic refunds**, **split payouts**, **pay-per-request** (including standard **x402**), **prepaid tabs**, **payout rules enforced by the contract** and **refunds on request** — see "What the address-per-invoice design makes possible".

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

## Getting paid from real wallets

`W...` addresses are new, and not every wallet's Send screen accepts one yet. A checkout that only shows an
address would turn those customers away, so there are two ways to pay every invoice:

| Way to pay | Works with | How |
| --- | --- | --- |
| Send to the `W...` address (QR / copy) | Wallets whose Send screen accepts muxed contract addresses | The customer scans or pastes; nothing else to type |
| **Pay with your wallet** button | Any browser wallet that can sign a contract call (the page uses the Freighter / Varial API) | The server prepares the token transfer to the invoice address, the wallet shows and signs it, the server relays it |

The second path never gives the server the customer's key, and the relay only accepts one thing: a single
token `transfer` of this invoice's asset to this invoice's address. Anything else is refused before it
reaches the network (`inspectTransferXdr` in `src/stellar.ts`). Either way the invoice changes only when the
on-chain event is seen, exactly as before.

Status of wallet support, as far as public sources show (not tested here): Freighter's release notes list
"send to muxed contract (W) addresses" from extension 5.52.0 and in the mobile app; exchanges generally
cannot withdraw to a `W...` address yet. The button was tested on testnet with a locally signed transaction
standing in for the wallet popup, and in a browser with no wallet installed (it says so and falls back to
the address). It has not been clicked through with a real wallet extension.

**On your own site.** Create the invoice from your server, then put one tag where the button should be:

```html
<script src="https://YOUR-W-PAY-HOST/embed.js" data-invoice="INVOICE_ID" data-label="Pay with Stellar"></script>
<script>
  addEventListener("wpay:paid", (e) => showThanks(e.detail.invoice)); // UI hint only
</script>
```

It opens the hosted checkout in a small window and tells your page when the payment lands. Ship the order
from the signed webhook, not from the browser event. `/example-shop.html?invoice=<id>` is a working example.

## What the address-per-invoice design makes possible

Every deposit event names the sender and the invoice id, and all funds sit in one contract the service can
instruct. Nine things follow that a memo field or a pile of per-customer accounts cannot do.

### 1. Mistaken payments refund themselves

| Situation | What happens |
| --- | --- |
| Customer pays more than the invoice | The excess goes back to the sending address; the merchant is owed exactly the invoiced amount |
| Payment to an address that belongs to no invoice | All of it goes back |
| Payment in the wrong asset (USDC to an XLM invoice) | All of it goes back, in the asset that was sent |
| Payment after the invoice expired (`expiresInMinutes`) | Not credited; all of it goes back |

The refund row is written in the same database transaction that records the deposit, one per deposit event,
so a replayed event cannot refund twice and a payout cannot spend money that is on its way back. Refunds
below `REFUND_MIN` (default 0.01) are skipped because they cost more in fees than they return. A signed
`invoice.refunded` webhook is sent. Turn it off with `AUTO_REFUND=false`.

Not refunded: transfers to the bare `C...` address (they may be deliberate treasury top-ups) and `transfer`
events from token contracts the service does not know, since the treasury holds nothing real for those.

### 2. Split payouts in one transaction

An invoice can name up to five other recipients by share (`splits: [{ to, bps, label }]`), and the operator
can take a platform fee (`PLATFORM_FEE_BPS`, `PLATFORM_FEE_ADDRESS`). On payout the treasury's
`settle(invoice, amount)` pays the merchant, the partners and the platform together: either
everyone is paid or nobody is. That is the marketplace case — seller, platform and affiliate — without an
escrow contract per order. Shares round down and the merchant receives the remainder, so no stroop is lost.

### 3. Pay-per-request over HTTP 402

`GET /api/paywall/premium` costs `PAYWALL_PRICE` XLM per response, with no account and no API key:

```
GET /api/paywall/premium                    → 402  { details: { amount, asset, payTo: "W...", invoiceId, retry } }
   (client pays `amount` to `payTo` on-chain)
GET /api/paywall/premium
    X-Payment-Invoice: <invoiceId>          → 200  { data, paidWith: { txHash, from } }
    (same header again)                     → 409  PAYMENT_ALREADY_USED
```

Each request gets its own one-time `W...` address, so the payment itself identifies the request — there is
nothing for the client to sign up for or attach. `npm run agent:402` is a script that holds its own key and
does all three steps the way a third-party program or AI agent would; `/paywall.html` runs the same flow in
the browser.

**The same endpoint speaks standard x402** (version 2, scheme `exact` on Stellar), so a client that has never
heard of W-Pay can pay it. Every 402 carries a `PAYMENT-REQUIRED` header; a client that answers with
`PAYMENT-SIGNATURE` is charged and served in that one request, and gets the transaction hash back in
`PAYMENT-RESPONSE`:

```
GET /api/paywall/premium                    → 402  PAYMENT-REQUIRED: base64({ x402Version: 2, accepts: [
                                                     { scheme: "exact", network: "stellar:testnet", asset: <USDC>, amount: "100000", payTo: "C..." }, … ] })
GET /api/paywall/premium
    PAYMENT-SIGNATURE: base64({ accepted, payload: { transaction } })
                                            → 200  PAYMENT-RESPONSE: base64({ success: true, transaction: <hash>, payer })
```

The client signs only the authorisation for the transfer; the server acts as its own facilitator: it checks
the payment with the reference implementation (`@x402/stellar`), pays the network fee and submits it.
`npm run agent:x402` pays the endpoint with the official client libraries (`@x402/fetch`, `@x402/stellar`) and
nothing of ours: on testnet, 402 to 200 in about five seconds for 0.01 USDC.

Two honest limits. The x402 payment goes to the treasury's base `C...` address, not to a `W...` address,
because the reference client accepts only `G...`, `C...` and `M...` destinations; that costs nothing here,
since the payment arrives inside the request it pays for. And that revenue is not tied to an invoice in the
contract: it is logged with payer and transaction and stays in the treasury as unallocated money.

<img src="docs/paywall.png" width="420" alt="Pay-per-request demo: 402, on-chain payment, 200, then 409 on reuse">

### 4. Prepaid tabs: pay once, call thousands of times

Paying on-chain for every request costs a transaction and about five seconds each time. That is fine for one
call and useless for an agent making hundreds. A tab removes the transaction from the request path:

```
POST /api/tabs                              → 201  { id, token, payTo: "W..." }
   (client pays any amount to `payTo`, once)
GET /api/paywall/premium
    Authorization: Tab <token>              → 200  { data, paidWith: { balanceLeft, requestsServed } }   ~3 ms
    (balance below the price)               → 402  { details: { balance, payTo } }   top up the same address
POST /api/tabs/<id>/close                   → 200  unspent balance sent back on-chain
```

The tab *is* a `W...` address: topping up is an ordinary transfer from any wallet, with nothing to sign up
for and no channel contract to open. Requests are debited in the database in the same step that checks the
balance, so concurrent calls cannot overdraw it. On close, the unspent balance goes back to the address
that first funded it, what was spent is paid out
to the service, and anything sent to the address afterwards is refunded automatically.

On testnet: a tab funded with 0.32 XLM served six requests at a median of 2.7 ms each (against about 5 s for
a per-request payment), refused the seventh and five concurrent ones, and returned exactly 0.02 XLM on close.
`npm run agent:tab` does the same as a script; `/paywall.html` has a button for it.

The trade-off is trust: between top-up and close the balance is a number in this service's database, not a
claim enforced on-chain, exactly like a prepaid balance at any API provider.

<img src="docs/tab.png" width="420" alt="Prepaid tab demo: open, fund once, three instant paid requests, refund on close">

### 5. The contract, not the server, decides where an invoice's money can go

A payment to a `W...` address runs no contract code, so the contract cannot see deposits by itself. The
service reports each one (`credit`), and from that moment the money is locked to that invoice under rules
the operator's key cannot break:

| Rule in the contract | What it stops |
| --- | --- |
| The first credit writes the invoice's recipients and shares; later credits must repeat them exactly | Redirecting a payout after the customer has paid |
| `settle(invoice, amount)` takes no recipients: it pays the recorded ones by their recorded shares | Paying an invoice's money to anyone else |
| `refund(invoice, to, amount)` pays only an address recorded as a payer, up to what it paid | "Refunding" to an address of the operator's choosing |
| `withdraw` can move only money that is not credited to any invoice | Sweeping customers' money out of the treasury |
| Each deposit can be credited once, and only while the treasury really holds that much unallocated | Inventing credits, or counting a deposit twice |

Anyone can read an invoice's record (`GET /api/public/invoices/:id/onchain`, or the contract's `invoice(id)`):
who gets paid and in what shares, how much was credited, paid out and refunded. On testnet the operator key
itself was tried against each rule and rejected by the contract: refund to an address that did not pay
(`Error(Contract, #7)`), payout above what the invoice holds (`#6`), withdrawal of credited money (`#4`),
changed payout terms (`#3`).

| After the operator has been silent for `reclaim_after` seconds, recipients `collect` what the invoice owes them and payers `reclaim` the rest, each with their own key | Anyone's money being stuck if the service disappears (see 9 below) |
| A deposit the operator dealt with (`credit`, `give_back`) or its sender took back can never be paid again | Paying the same deposit twice |

What this does not remove: the service is still the one that says which deposit belongs to which invoice, and
the terms are written at the first credit, not when the invoice is created. The admin key can still upgrade
the contract's code. A prepaid tab's spent/unspent split is decided by the service's database; the contract
only guarantees that the unspent part can go back to nobody but the funder.

### 6. Refunds on request

`POST /api/invoices/:id/refund` (or the Refund button on the dashboard) sends money that has not been paid out
yet back to the customer: all of it or a part. It goes through the contract's `refund`, so it can only reach
an address that paid that invoice.

### 7. Subscriptions the subscriber pays into

Card-style subscriptions need permission to pull money. On chain that means a standing allowance, which is
exactly what users are told not to give. W-Pay turns it round: every subscriber gets a permanent `W...`
address, and each payment of the price to it buys one more period.

```bash
curl -s localhost:3000/api/subscriptions -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"customerRef":"user-7","asset":"USDC","price":"5","periodDays":30}'
# → { "id", "payTo": "W...", "status": "PENDING", "paidThrough": null, "managePath": "/subscribe/<id>" }
```

- The subscriber saves the address in their wallet, or opens `/subscribe/<id>`: price, QR code, and the date
  the subscription is paid until.
- Paying while active extends from the current end. Paying after a lapse starts a new period at the time
  of the payment, so nobody pays for days they did not have. Part payments add up; a payment of several
  prices buys several periods.
- The state is not stored. It is worked out from the deposits each time (`src/subscription.ts`), so it
  cannot drift from what was paid.
- The merchant gets a signed `subscription.paid` webhook with the new `paidThrough`, and checks
  `GET /api/subscriptions/:id` (`active: true|false`) before serving the subscriber.
- To cancel, the subscriber stops paying. There is nothing to revoke.

Money received is paid out like a deposit address (`POST /api/invoices/:id/settle`). No webhook is sent at
the moment a subscription lapses: check `active` when the subscriber next asks for something.

### 8. Addresses the merchant works out alone

The id inside a `W...` address is 64 bits the merchant may choose. W-Pay lets a merchant compute it from its
own order reference and a secret address key, with no call to the server:

```ts
import { deriveAddress } from "./sdk";
const { wAddress } = deriveAddress({ treasuryContractId, addressKey: process.env.WPAY_ADDRESS_KEY, orderRef: "INV-2027-0042" });
// print it on the invoice now; tell W-Pay later:
await wpay.createInvoice({ orderRef: "INV-2027-0042", asset: "USDC", expectedAmount: "120", derived: true });
```

- A billing run can stamp ten thousand invoices with their own addresses from a spreadsheet, offline, at no
  cost: an address costs nothing until it is paid.
- The merchant keeps issuing addresses while W-Pay is unreachable.
- The server derives the same id from the same key (`src/derive.ts`), so it never trusts an id it is sent.
  Without the key nobody can predict a merchant's addresses or register one that is not theirs.
- The SDK does this with no Stellar library. Its own address encoding is tested against the Stellar SDK
  (`test/derive.test.ts`).

**Pay first, register later.** By default a payment to an address the server does not know is sent straight
back. With `UNKNOWN_HOLD_MINUTES` set, such a payment is held for that long instead. If the merchant registers
the reference within the window, the payment is credited to the new invoice exactly as if it had just
arrived: status, webhook, the contract's record, and a refund of anything above the price. If nobody
registers it, it goes back when the hold ends. A deposit whose refund has already started is never claimed,
so money cannot be both returned and credited (`test/poller.test.ts`).

The wait applies to every payment to an unknown address, so a genuine mistake is returned after the hold
rather than at once. A reference fixes its address, so it can be registered once. The address key (`wak_…`)
is shown once, at signup.

### 9. If the service disappears, everyone gets what they were owed

A payment processor holds other people's money between payment and payout. If W-Pay's server vanished, that
money would sit in the treasury with nobody able to move it. The contract closes that gap for both sides:

- Everything the operator does (`credit`, `settle`, `refund`, a bare `heartbeat`, ...) is recorded as a sign
  of life. Once there has been none for `reclaim_after` seconds (14 days unless the admin sets another period,
  between 5 minutes and 90 days), the people the money belongs to can move it themselves, each with their own
  key. No server, operator or admin is involved.
- **The contract knows whose it is.** With every deposit the operator also reports how much of the invoice is
  now owed to its recipients (`earned`). A paid invoice is owed to the merchant. An overpayment's excess and
  the unspent part of a prepaid tab are still the payer's. A tab's spending is reported every few minutes
  (`TAB_REPORT_SECONDS`).
- **Merchants:** any recipient of an invoice calls `collect`, and the contract pays out what is owed to all
  recipients in their recorded shares. A merchant who delivered is paid even if the service never returns.
- **Payers:** `reclaim` returns what that payer put in and the invoice does not owe its recipients. Nobody can
  reclaim for someone else, and a customer cannot pull back money a merchant has earned.
- **Payments that arrive after the operator stopped** are not on the contract's books, because a transfer to
  a `W...` address runs no contract code. A **watchtower** covers them: a small program with its own key
  (`npm run watchtower`), run apart from the server, that writes a note in the contract for any deposit the
  operator has not recorded or returned within a grace period. A note moves nothing and means nothing while
  the operator works. After the silence, the sender of a noted deposit takes it back with `reclaim_noted`.
  A note can only ever be paid from money that is not credited to any invoice, and never for a deposit the
  operator did record or return.
- An operator that is alive closes all of this again just by working. The server sends a `heartbeat` by
  itself when half the period has passed quietly (`src/keepalive.ts`).

```bash
RECIPIENT_SECRET=S... npm run collect -- W...INVOICE_ADDRESS                # a merchant: be paid what is owed
PAYER_SECRET=S...     npm run reclaim -- W...ADDRESS_YOU_PAID               # a payer: take back what is yours
PAYER_SECRET=S...     npm run reclaim -- W...ADDRESS_YOU_PAID --tx <hash>   # a payment the operator never recorded
WATCHTOWER_SECRET=S... TREASURY_CONTRACT_ID=C... npm run watchtower         # the watchtower itself
```

`GET /api/public/invoices/:id/onchain` shows, for any invoice, how much is owed to recipients and how much to
payers, when the operator was last seen, from when these calls would open, and the watchtower's address.

What is still trusted, stated plainly:

- The split between merchant and payer is the one the operator last reported. A tab's spending in the minutes
  since its last report, or a refund a merchant asked for seconds before the service died, is not in it.
- The watchtower is trusted not to invent deposits. If it did, it could reach only money that is not credited
  to any invoice, and only after the operator's silence. The operator already has that same reach (`withdraw`).
- If nobody runs a watchtower, a payment arriving after the operator stopped stays in the treasury. Running
  one costs nothing while the operator works, since it writes only about deposits the operator missed.

## A shop that uses it

`examples/store` is **Orbit Supply**, a small shop built the way a customer of W-Pay would build one. It
knows W-Pay only by URL, API key and webhook secret:

- prices in dollars, an invoice per order through the SDK, paid in XLM or USDC;
- the embeddable pay button on the order page;
- the licence key is released by the shop's own server, and only when a webhook with a valid signature
  arrives. A forged or replayed webhook releases nothing new (`test/store.test.ts`);
- a membership sold as a subscription, with a members-only page that asks W-Pay whether it is paid up.

```bash
npm run demo     # W-Pay on :3000
npm run store    # the shop on :4020, signs itself up as a merchant
```

Set `DEMO_STORE=true` to serve the same shop from the W-Pay process at `/store` (what the hosted demo does).

## What it costs

`npm run compare:cost` reads the network's base reserve from Horizon and compares the three ways of telling
customers apart. For 10,000 customers who each pay once (mainnet reserve of 0.5 XLM, 26 Dec 2026):

| | Locked in reserves | Spent on fees | Keys to guard |
| --- | --- | --- | --- |
| Shared address + memo | 0 | 0 | 1 |
| One account per customer | 10,000 XLM (15,000 with a USDC trustline) | 0.2 XLM | 10,000 |
| **W-Pay** | **0** | **889 XLM** | **1** |

There is also a fixed cost that does not depend on the number of customers: keeping the contract itself
alive. Extending the treasury's code and instance to 90 days cost **16.9 XLM** in one transaction on testnet
([`4a82ee86…b5118dd4`](https://stellar.expert/explorer/testnet/tx/4a82ee86fafbd3256e36e494ec4fa5c6c5c13db6e3905e4fa49d82e7b5118dd4); 12.9 XLM for the smaller contract before collect and the watchtower were added), and another extension falls due roughly every 60 days; what a repeat costs has
not been measured. For a merchant with few payments this, not the per-invoice fee, is the main cost. Mainnet
pricing may differ and has not been measured either.

W-Pay's cost is not zero, and it is spent rather than locked. An address is free to create and costs nothing
if it is never paid. When it is paid, the operator pays the network for the treasury contract's own record of
the deposit, which is what lets the contract enforce payouts and refunds. Fees charged on testnet for this
contract:

| Transaction | Fee | Example |
| --- | --- | --- |
| Record the first deposit to an address | 0.0879349 XLM | [`346fc985…017a79c2`](https://stellar.expert/explorer/testnet/tx/346fc9859bc72bca741da19ab28d588fbacc7b15a2210e00016dc158017a79c2) |
| Record each later deposit to the same address | 0.0171623 XLM | [`74ad69cc…c6a26e60`](https://stellar.expert/explorer/testnet/tx/74ad69cce7d2cf09a0229aafa3774204550a1ebcc1d0117ff6ef7a8ec6a26e60) |
| Pay out | 0.0009882 XLM | [`d428c9e5…453501b7`](https://stellar.expert/explorer/testnet/tx/d428c9e5fe384cf9e86316ffd3937fb4da6eb7f39a809ec3703edcd6453501b7) |

So W-Pay ties up far less money for invoices and for customers who deposit now and then. For an address that
takes many deposits the fees add up: past about 55 deposits per customer (84 with USDC) an account's locked
reserve is the smaller number. Mainnet fees can differ from testnet's. The contract keeps three records alive for 90 days
after a first deposit; whether a shorter period would cut the fee has not been measured.

## Live on testnet

| What | Value |
| --- | --- |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Treasury wasm hash | `ec2d86f5b39297c4de92c71190ebba4005dc5642170bb84dc50f7ff523549347` (upgraded in place on 26 Dec to add collect, reclaim and the watchtower: upload [`4ad7a74b…b9266bee`](https://stellar.expert/explorer/testnet/tx/4ad7a74b91d21b0b61fb80fb6ac0941295adf2e3641e036b4604d5aab9266bee), upgrade [`6376ead3…838d60b7`](https://stellar.expert/explorer/testnet/tx/6376ead3306f4dbd0db0830b591050912b6f2a0903505f5559e0e756838d60b7); before that `77218f07…4c21e919`, `e40734d5…e37841a2`) |
| Deployer / admin / demo payer | `GC23QT6ZFYZB7I57VLKTAOGQABQS7KVKT54QVTXTTZWNKU2DURDVROQB` |
| Assets | XLM `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, USDC (Circle testnet) `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Wasm upload / contract deploy | [`c4de13c0…8241e6b3`](https://stellar.expert/explorer/testnet/tx/c4de13c0f40de1bafaffa88d66a33231a41d4928c27d92d94296502c8241e6b3) / [`635f71af…f05dd591`](https://stellar.expert/explorer/testnet/tx/635f71af5d94c8a5a2b2ed98057eaa0315bac57ff6d921deb90d839ef05dd591) |
| Invoice payment to a `W...` address → `PAID` | [`e2d6b571…31be4596`](https://stellar.expert/explorer/testnet/tx/e2d6b57125643833f8176d4e824e354494ba2e04a7a1eb955189a30a31be4596) |
| Payout of that invoice to the merchant | [`6e2eb016…4f49f66f`](https://stellar.expert/explorer/testnet/tx/6e2eb01611886652689d03d87100434c82db56be9c141974e212f84d4f49f66f) |
| Overpayment: 0.4 XLM excess refunded to the payer | [`64b57ba9…489163cf`](https://stellar.expert/explorer/testnet/tx/64b57ba9712fa677c908ed30c83c97301e95de1fa487c26f05895e76489163cf) |
| Late payment to an expired invoice, refunded | [`17ba0dc0…f2f426cb`](https://stellar.expert/explorer/testnet/tx/17ba0dc01186bb1cffea78a9e98a1efeabe7c737af00c0575580cf67f2f426cb) |
| USDC sent to an XLM invoice, refunded in USDC | [`94856195…9693df58`](https://stellar.expert/explorer/testnet/tx/94856195cf82b72545adf0237a74376af77f7e1673ea50fa736cbb879693df58) |
| One payout to three parties: merchant 1.75, seller 0.2, platform 0.05 XLM | [`2530aefc…8fc92fa9`](https://stellar.expert/explorer/testnet/tx/2530aefc312be432a190619bc1647fa2d8584877f34b5bfdf24fd5758fc92fa9) |
| Invoice priced at 0.25 USD (2.0675169 XLM at the live rate), paid by a wallet-signed transaction relayed by the server | [`2aed3de5…386351ff`](https://stellar.expert/explorer/testnet/tx/2aed3de5d5d303acbb71017c59c412c3911100ce2d655d80265c2070386351ff) |
| Customer deposit address: two USDC deposits (0.3 + 0.45) swept to the merchant in one payout | [`427d09d5…4b39b506`](https://stellar.expert/explorer/testnet/tx/427d09d56ebf3ab11245bf2ce4edf665e005ff8a88d5a2fc4f48ff984b39b506) |
| Prepaid tab: the single 0.32 XLM top-up that paid for six requests | [`27f93026…8fadeb00`](https://stellar.expert/explorer/testnet/tx/27f9302635bd22c1ee5857451132e7151e97ba831176888cd1c219978fadeb00) |
| Prepaid tab closed: the unspent 0.02 XLM returned to the funder | [`3c3169b4…5dccfc48`](https://stellar.expert/explorer/testnet/tx/3c3169b474f001d47e9324629c87b5eacfa7890aaa549d43fcb0f8fd5dccfc48) |
| Prepaid tab closed: the 0.30 XLM that was spent, paid out to the service | [`13acee10…3c27b662`](https://stellar.expert/explorer/testnet/tx/13acee106cf0f8d7a7a5311d9c511f31d0bb02bbec1a426b75fc546e3c27b662) |
| 0.1 XLM sent to the closed tab, refunded automatically | [`ea4e124f…0a81541b`](https://stellar.expert/explorer/testnet/tx/ea4e124ffd265af960486414a10aa7a2182c0a875d72127076ed71a60a81541b) |
| Pay-per-request: an agent's 0.05 XLM payment that unlocked a 200 | [`28474837…325848dc`](https://stellar.expert/explorer/testnet/tx/284748379b9e01f4ec030859a787ab30e770a1a5c3d8083de4fcfd2b325848dc) |
| **Enforced contract:** one `settle` paying the three recipients recorded for the invoice (merchant 87.5 %, platform 2.5 %, seller 10 %) | [`083b20f5…e370e981`](https://stellar.expert/explorer/testnet/tx/083b20f5f0781e32ae385180c468ce9c760d2e1310cc7268e874c76ee370e981) |
| Enforced contract: merchant-requested refund of 0.5 XLM, sent by the contract to the payer | [`973c13b6…d180b365`](https://stellar.expert/explorer/testnet/tx/973c13b6fdee202c69866103d9c4cb3f5b11a2cab1ee0182af7d3d8fd180b365) |
| Enforced contract: the rest of that invoice (1.0 XLM) paid out | [`3c296bb3…6cf09a8d`](https://stellar.expert/explorer/testnet/tx/3c296bb366b02f8d68c8146c9a8a40399cc6d62b64c7d6e80baa0b596cf09a8d) |
| Enforced contract: USDC deposit address, two deposits (0.4 + 0.25) credited and swept in one payout | [`55b0f256…7d9ede91`](https://stellar.expert/explorer/testnet/tx/55b0f25603310bb1be08d11e3e1da7803430a8c91180a71b7b1aa1807d9ede91) |
| Payment to an address of no invoice, returned without ever being credited | [`317a2276…7cc90bc9`](https://stellar.expert/explorer/testnet/tx/317a2276607e1d8d591366e87960730ee6b1e5fb931007d014ba14bc7cc90bc9) |
| **x402:** the official x402 client pays 0.01 USDC and gets its 200 in the same request | [`27cd20dc…d28763da`](https://stellar.expert/explorer/testnet/tx/27cd20dc259c98af8ace4e1b1e649f4de4cde8b8bec24dcbc33228cfd28763da) |
| SDK: invoice paid, 0.4 XLM refunded on request, 1.1 XLM paid out | [`558c6e6b…5bd240d9`](https://stellar.expert/explorer/testnet/tx/558c6e6bf48c30252393a53185dd448e4790606dace5a66073a73cf05bd240d9) / [`48e93875…1bf617e5`](https://stellar.expert/explorer/testnet/tx/48e938755422ebdb408e154fb93310ff79fbfd6cf6c06328d28a8c6a1bf617e5) / [`08004f94…d817702a`](https://stellar.expert/explorer/testnet/tx/08004f943ca2539a6414a2183912b4b2b2ba08ab69bed157d549e1f0d817702a) |
| **Subscription** (0.2 XLM per period): first payment, `PENDING` → `ACTIVE` | [`9003cfd4…a2437a9d`](https://stellar.expert/explorer/testnet/tx/9003cfd4b1744aa0f8cd8270fd8c7d1bd79e3ab2cec7d5b7ad6c2a76a2437a9d) |
| Subscription: left to lapse, then 0.3 XLM sent: `LAPSED` → `ACTIVE`, 0.1 XLM carried towards the next period | [`453b6667…1a97f835`](https://stellar.expert/explorer/testnet/tx/453b66674e6fe8607eb1c16acb26b3e310321de31f86a85908d66ead1a97f835) |
| Subscription: the 0.5 XLM received, paid out to the merchant | [`ed3b8e21…a29efe93`](https://stellar.expert/explorer/testnet/tx/ed3b8e216fc9a2949bf63dcb3ec01d7554f08d1ea604196c8f7eaafaa29efe93) |
| **Derived address:** computed offline by the SDK, then registered and paid: `PAID` | [`17539008…0a445e9b`](https://stellar.expert/explorer/testnet/tx/175390088a5d03e51ef501087432d9aac97fc3e5bd1c64c19d62a1bf0a445e9b) |
| Derived address paid **before** it was registered (0.25 XLM, held), then registered for 0.2 XLM: credited as `OVERPAID` | [`587880a1…89cc7387`](https://stellar.expert/explorer/testnet/tx/587880a15df1590dc553d0215f923a94f2d7201fa7198651735160d189cc7387) |
| …and the 0.05 XLM above the price refunded | [`04581261…20ab33b6`](https://stellar.expert/explorer/testnet/tx/04581261c6a50bfa0ab2a832873681da8a18ddaaa67b121d589464ff20ab33b6) |
| A second unregistered address paid 0.15 XLM and never registered: returned when the one-minute hold ended | [`d533e9be…4dfaffda`](https://stellar.expert/explorer/testnet/tx/d533e9bec3451acd16534d5cc08aec450fdc4ce96145c4099c72a93a4dfaffda) / [`11a4c6e8…e3dbe00d`](https://stellar.expert/explorer/testnet/tx/11a4c6e8068a01346c9c7551f520977c0a90b1b561990143c589e091e3dbe00d) |
| **Operator gone**, on a separate treasury [`CDOQOP6U…XDHCZ`](https://stellar.expert/explorer/testnet/contract/CDOQOP6UKS5UPVL6Y4MJNQLSQVSIXKJQRMF2VTG2HO5GU3F5YXBXDHCZ) set to 5 minutes of silence, server stopped. A prepaid tab of 0.5 XLM with 0.2 spent: the merchant collected the 0.2 with its own key | [`23c6d3e2…edff3f61`](https://stellar.expert/explorer/testnet/tx/23c6d3e27497fe654f8e04da63fdbe68259bd01eeec51fea79c8e722edff3f61) |
| The tab's funder took back the unspent 0.3, signing alone | [`14ee9a78…2d83f684`](https://stellar.expert/explorer/testnet/tx/14ee9a783f6e82abc2b1a3998631b2f15491a264e1471a5068f9b31b2d83f684) |
| A paid 0.3 XLM invoice: the payer's reclaim was refused by the contract, the merchant collected it | [`3b5940b3…576ce6ed`](https://stellar.expert/explorer/testnet/tx/3b5940b364908409f189d0d1e6d2e82d9f094e40c835dda76fc57688576ce6ed) |
| A 0.25 XLM payment sent after the server had stopped ([`78cdfb69…870c9d24`](https://stellar.expert/explorer/testnet/tx/78cdfb69ac8397ce72e8b3a05eb1edde4298673412cf637e2d0774bd870c9d24)), noted by the watchtower | [`0b18730f…6cbc9f79`](https://stellar.expert/explorer/testnet/tx/0b18730fd6b0246d1dfdf95d3b58264e771acfc5d875c2ff99141c866cbc9f79) |
| Its sender took it back after the silence; a second attempt was refused | [`59c5e038…904a1245`](https://stellar.expert/explorer/testnet/tx/59c5e03833f47b7ec20686ee22d896511afca0483aed67ad808f1777904a1245) |
| An earlier version, same treasury: a payer took back a whole 0.5 XLM payment | [`22558290…3e8bc975`](https://stellar.expert/explorer/testnet/tx/22558290fcc37b060dafb37f7453f35e7ee11c0ce5107e028b5eaedb3e8bc975) |
| Main treasury after the upgrade: a deposit to an unknown id returned with `give_back`, which also blocks any later note for it | [`5c0c80fc…8784f550`](https://stellar.expert/explorer/testnet/tx/5c0c80fc552b9fe7c6c1341f6954a81dd8e027d758903c20901edbf78784f550) |
| **Example shop:** a $0.10 order paid as 0.868033 XLM; the shop released the licence key on the signed webhook | [`a75e36dd…ff3423f4`](https://stellar.expert/explorer/testnet/tx/a75e36ddc3adb9cd092e950f8a8983cc00f229a0974239202292217cff3423f4) |
| Example shop: 0.5 XLM membership payment that opened the members-only page | [`64237c40…3b96eefb`](https://stellar.expert/explorer/testnet/tx/64237c402ea60dc49b912d430d26ef2e4f917f79dadfd339f1acdf9b3b96eefb) |

Rows above the bold ones were made before the contract was upgraded to enforce payout rules; the address is
the same.

Open a payment tx and look at the `transfer` event: the `to` topic is the base `C...` treasury and the data
map carries `to_muxed_id`, which is the invoice.

Earlier runs used a first version of the treasury without split payouts, at
[`CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U`](https://stellar.expert/explorer/testnet/contract/CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U). The USDC invoice
([`89fc332a…f9c22215`](https://stellar.expert/explorer/testnet/tx/89fc332a889a25d0d0a1873117750ba251b617dd4445a5e935d1faa5f9c22215)) and its USDC payout
([`0a038ee6…cdf614ea`](https://stellar.expert/explorer/testnet/tx/0a038ee61081166ca0f80ccac28bc432ed5b9a47f6a05d110bf50430cdf614ea)) were made there. It has been emptied.

## How CAP-84 makes this work

```
          32-byte contract id                 uint64 invoice id
     ┌─────────────────────────────┐       ┌─────────────────────┐
     │ CANUDOPG…2EI5U  (treasury)  │   +   │ 6197961382652642547 │
     └─────────────────────────────┘       └─────────────────────┘
                         │   strkey, version byte "W" (SEP-23)   │
                         ▼                                       ▼
              WANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EVQDSUFBBGME6PRDU
```

```
 Merchant            W-Pay                       Payer                Stellar testnet
    │  POST /api/invoices │                         │                        │
    │────────────────────▶│ allocate uint64          │                        │
    │◀──── W... address ──│ encode W = C + id        │                        │
    │                     │                          │ SAC transfer(from=G..., to=W..., amount)
    │                     │                          │───────────────────────▶│
    │                     │                          │      balance credited to the BASE C...
    │                     │                          │      event: topics [transfer, G..., C..., asset]
    │                     │                          │             data   { amount, to_muxed_id }
    │                     │  getEvents (cursor, every 5 s)                     │
    │                     │───────────────────────────────────────────────────▶│
    │                     │◀──────────── transfer events where to == treasury ─│
    │                     │ dedup by event id → match to_muxed_id → invoice
    │                     │ PENDING → PAID / UNDERPAID / OVERPAID
    │◀─ POST webhook ─────│ X-Signature-256: sha256=HMAC(body)
```

The key property: the token contract credits the **base** `C...` address, and surfaces the 64-bit id only in
the event (`to_muxed_id`, per CAP-67). All funds pool in one treasury balance; attribution is done off-chain
from events. That is exactly what this service does.

### CAP-84 rules this code follows

| Rule | Where |
| --- | --- |
| `W...` is used **only** as the `to` argument of `transfer` (a `MuxedAddress` parameter) | `submitSacTransfer` in `src/stellar.ts` |
| Tx source, `from` and the auth signer are always the payer's plain `G...` | same |
| `W...` is never a storage key or balance-query address; matching uses the base `C...` topic + `to_muxed_id` | `src/poller.ts` |
| Validation uses the SDK's SEP-23 strkey check (version byte, length, CRC16), never `startsWith("W")` | `decodeWAddress` in `src/stellar.ts` |

## Verify it on testnet

**Dashboard.** `npm run demo`, open http://127.0.0.1:3000 and:

1. Click **Create merchant** (the payout address is prefilled with the demo account).
2. Click **Create invoice**, then **Checkout ↗** to open the customer's page.
3. On the checkout page click **Pay … (test wallet)**. Within ~5–10 s it flips to a green tick; back on the
   dashboard the row is `PAID` with a Stellar Expert link and a `DELIVERED` signed webhook.
4. Click **Pay out** to sweep the funds from the treasury to the payout address.

**Pay half** produces `UNDERPAID`; **Send extra** on a paid invoice produces `OVERPAID` and, a few seconds
later, a "↩ refunded" link. Fill in **Split with address** to see a multi-party payout, and open
**Pay-per-request demo** for the HTTP 402 flow.
For USDC invoices run `npm run fund:usdc` once: it gives the demo payer testnet USDC by swapping test XLM.

**CLI (no browser).**

```bash
npm run demo:e2e
```

Creates a merchant and an invoice, round-trips the `W...` address through `/api/decode`, submits a real SAC
transfer, waits for the poller, checks the webhook HMAC, then pays the merchant out of the treasury and checks
the `invoice.settled` webhook. It prints both tx hashes.

**Your own wallet.** Send the invoice's asset to its `W...` address from a wallet/SDK that supports CAP-84
(e.g. `@stellar/stellar-sdk` ≥ 17). The poller picks it up the same way.

**curl.**

```bash
KEY=$(curl -s localhost:3000/api/merchants -H 'content-type: application/json' \
  -d '{"name":"My Shop","payoutAddress":"G...your account..."}' | jq -r .apiKey)

curl -s localhost:3000/api/invoices -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "orderRef": "ORDER-1", "asset": "USDC", "expectedAmount": "12.50",
  "webhookUrl": "http://127.0.0.1:3000/api/demo-webhook"
}'
# open http://127.0.0.1:3000/pay/<id>, or:
curl -s -X POST localhost:3000/api/invoices/<id>/pay-test
curl -s localhost:3000/api/invoices -H "authorization: Bearer $KEY"
curl -s -X POST localhost:3000/api/invoices/<id>/settle -H "authorization: Bearer $KEY"
```

## API

Merchant endpoints need `Authorization: Bearer <api key>` and only ever see that merchant's data.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/merchants` | – (`X-Signup-Token` when `SIGNUP_TOKEN` is set) | `{ name, payoutAddress }` → merchant + `apiKey` (shown once; only its SHA-256 is stored) + `webhookSecret` and `addressKey` (shown once) |
| `GET` | `/api/merchants/me` | key | the merchant behind the key |
| `POST` | `/api/invoices` | key | `{ orderRef, asset \| assetContractId, expectedAmount \| (fiatAmount, fiatCurrency?), webhookUrl?, expiresInMinutes?, splits?, derived? }` → invoice with `wAddress`, `checkoutPath` |
| `GET` | `/api/invoices?limit=` | key | invoices with status, received / settled amounts, payments and payouts |
| `GET` | `/api/invoices/:id` | key | one invoice |
| `POST` | `/api/invoices/:id/settle` | key | pay out everything received and not yet settled → `{ amount, to, txHash }` |
| `POST` | `/api/invoices/:id/refund` | key | `{ amount?, to? }` → sends unpaid-out money back to a payer of that invoice (default: all of it, to the last payer). `202`; the result arrives as `invoice.refunded` |
| `GET` | `/api/public/invoices/:id/onchain` | – | the treasury contract's own record of the invoice: recipients and shares, credited, paid out, refunded, locked |
| `GET` | `/api/export/invoices.csv` | key | bookkeeping export: one row per invoice with amounts, fiat price and rate, payer, payment and payout transactions |
| `POST` | `/api/deposit-addresses` | key | `{ customerRef, asset \| assetContractId, webhookUrl? }` → a permanent `W...` address for that customer |
| `GET` | `/api/deposit-addresses?limit=` | key | addresses with total received, deposits, and what is not yet swept (sweep with `/api/invoices/:id/settle`) |
| `POST` | `/api/subscriptions` | key | `{ customerRef, asset \| assetContractId, price, periodDays?, webhookUrl? }` → a subscription with `payTo`, `status`, `paidThrough`, `managePath` |
| `GET` | `/api/subscriptions?limit=`, `/api/subscriptions/:id` | key | subscriptions with `active`, `paidThrough`, `credit`, payments and payouts |
| `GET` | `/api/public/subscriptions/:id` | – | what the subscriber's page shows: plan, address, paid-until date |
| `GET` | `/healthz` | – | liveness and the poller's position |
| `POST` | `/api/payment-links` | key | `{ title, asset, amount \| (fiatAmount, fiatCurrency?), webhookUrl? }` → `{ url }` |
| `GET` / `DELETE` | `/api/payment-links` , `/api/payment-links/:id` | key | list links with how often each was opened; switch one off |
| `GET` | `/l/:id` | – | a payment link: creates the visitor's invoice and redirects to its checkout |
| `POST` | `/api/tabs` | – | prepaid tab: `{ id, token (shown once), payTo }` |
| `GET` | `/api/tabs/:id` | tab token | balance, spent, requests, deposits, refund |
| `POST` | `/api/tabs/:id/close` | tab token | stop the tab and send the unspent balance back |
| `GET` | `/api/refunds?limit=` | key | refunds on your invoices, plus refunds of deposits that matched no invoice |
| `GET` | `/api/paywall/premium` | – | pay-per-request demo: 402 with a one-time address, 200 once paid (`X-Payment-Invoice`), paid from a tab (`Authorization: Tab <token>`), or paid by a standard x402 client (`PAYMENT-SIGNATURE`) |
| `GET` | `/api/deliveries?limit=` | key | webhook attempts, payloads, signatures |
| `GET` | `/api/events?limit=` | key | payments to your invoices, plus transfers nobody could be credited for and why |
| `GET` | `/pay/:id` | – | hosted checkout page |
| `GET` | `/api/public/invoices/:id` | – | what the checkout page shows (no merchant account data) |
| `POST` | `/api/public/invoices/:id/payment-tx` | – | `{ from, amount? }` → unsigned transfer from the customer's account to the invoice address, for their wallet to sign |
| `POST` | `/api/public/invoices/:id/payment-tx/submit` | – | `{ signedXdr }` → relays it, only if it is exactly that transfer |
| `GET` | `/embed.js` | – | the button for a merchant's own site |
| `GET` | `/api/public/invoices/:id/qr.svg` | – | QR code of the `W...` address |
| `GET` | `/api/decode/:wAddress` | – | strict validate + decode → `{ contractId, muxedId }` |
| `GET` | `/api/config` | – | treasury, supported assets, poller status |
| `POST` | `/api/invoices/:id/pay-test` | – | demo only: real testnet transfer from the demo payer. Body `{ amount? }`, default = remaining |
| `POST` | `/api/demo-webhook` | – | demo receiver: verifies `X-Signature-256`, returns 200/401 |

`asset` is a code from `/api/config` (`XLM`, `USDC`). Amounts are decimal strings in asset units (7 decimals,
like every SAC). `muxedId` is a decimal string because `uint64` exceeds JS safe integers. Errors are always
`{ code, message, details }`. Endpoints that need no key and create something (signup, tabs, payment links,
402 challenges, payment relay) allow `RATE_LIMIT_PER_MINUTE` requests per client and minute (default 60), then
answer `429 RATE_LIMITED` with `Retry-After`.

### Webhook

```
POST <webhookUrl>
X-Signature-256: sha256=<hex HMAC-SHA256(your webhook secret, raw body)>

{ "type": "invoice.status_changed", "createdAt": "...",
  "invoice": { "id", "orderRef", "status", "previousStatus", "expectedAmount", "receivedAmount", "muxedId", "wAddress", "assetContractId" },
  "payment": { "eventId", "txHash", "ledger", "from", "amount" } }
```

A payout sends `"type": "invoice.settled"` with the same `invoice` object and
`"settlement": { "id", "to", "amount", "breakdown": [{ "to", "amount", "label" }], "txHash", "ledger" }`.
A refund sends `"type": "invoice.refunded"` with `"refund": { "id", "reason", "to", "amount", "txHash", "eventId" }`.

Each merchant has its own secret (`whsec_…`, returned once at signup), so one merchant cannot forge another's
webhooks. Verify against the **raw** bytes (`verifyWebhook` in the SDK, or `verifySignature` in `src/webhook.ts`). Up to 3 attempts
(backoff 1 s, 4 s; 5 s timeout each); every attempt is recorded in the `deliveries` table.

## Reconciliation rules

- Poll `getEvents` every 5 s, filter `topics = [transfer, *, <treasury C...>, **]`, type `contract`.
- Cursor is saved in `sync_state` **after** a page is applied. A crash replays the page; the `events`
  primary key (the RPC event id) makes the replay a no-op.
- First boot, or a cursor older than `getHealth().oldestLedger`: restart from `latestLedger` and log a warning.
- An event counts only if **the emitting contract equals the invoice's asset**. The topic filter alone would
  let any contract emit a look-alike `transfer`; those are stored as `ASSET_MISMATCH` and credit nothing.
- Transfers to the bare `C...` (`NO_MUXED_ID`) or to an unknown id (`UNKNOWN_MUXED_ID`) are stored, not credited.
- Amounts accumulate per invoice: `0 < received < expected` → `UNDERPAID`, `==` → `PAID`, `>` → `OVERPAID`.

## Payout rules

- A payout is `received − refunds − already paid out`, sent with the treasury's `settle(invoice, amount)`,
  which pays the recipients the contract recorded for that invoice: all of them in one transaction, or none.
- Before any payout or refund, every deposit of the invoice is credited in the contract. If that cannot be
  done, nothing is sent and it is tried again.
- The amount is reserved in the database before the transaction is submitted, so simultaneous requests pay once.
- A payout that definitely failed (rejected, or the destination cannot hold the asset) is marked `FAILED` and
  the amount becomes payable again. One whose outcome is unknown stays `PENDING` and is never re-sent automatically.
- Payouts never change invoice status; status only follows on-chain deposits.
- A USDC payout needs a payout account with a USDC trustline, and every recipient of an XLM payout must be an
  existing account or receive at least the network's minimum balance; otherwise the whole payout is refused.

## What is real, what is demo-only

**Real**

- `W...` encode/decode/validate through `@stellar/stellar-sdk` 17 (`StrKey.*MuxedContract`, `Address`).
- Every payment is a real testnet transaction against the real SAC `transfer`.
- All reconciliation comes from real `getEvents` responses. `pay-test` never touches the invoice; nothing on-chain is mocked.
- Cursor persistence, dedup, status machine, HMAC signing, retry log.
- USDC: invoices, payments and payouts were exercised with Circle's testnet USDC, not only XLM.
- Payouts and refunds are real treasury contract calls, and the contract itself enforces who can receive
  them (section 5 above); merchant isolation is enforced on every keyed endpoint.
- x402: the endpoint was paid on testnet by the official client libraries, verified and settled by the
  reference facilitator code running in this server.
- Refunds (overpayment, unknown id, wrong asset, expired), a three-party split payout and the 402 flow were
  each run on testnet, with recipient balances checked to the stroop.
- Fiat prices come from a live public price feed (CoinGecko's simple-price endpoint by default) at the moment
  the invoice is created. If the feed cannot be reached the invoice is refused with `503 RATE_UNAVAILABLE`;
  a stale price is never used. A fiat-priced invoice paid through the wallet path was run on testnet.

**Testnet-demo-only**

- **The treasury address is derived first and deployed on request.** `npm run setup` derives the `C...` id the
  demo payer gets by deploying with salt `sha256("w-pay-treasury-v2")`. Deposits and events work against that
  address with nothing deployed (SAC balances are keyed by address). `npm run treasury:deploy` then deploys
  `contracts/treasury` to exactly that address, and `npm run treasury -- upgrade` replaces its code in place.
  It has one admin key and one operator key (the same key in the demo). In production the admin would be a
  multi-sig and the operator a separate hot key.
- `DEMO_PAYER_SECRET` is a throwaway friendbot key stored in plaintext `.env`. `pay-test` exists for judges.
- The fiat price is one feed with no second source and no spread; the merchant carries the price movement
  between payment and payout. A production service would quote from its own liquidity or settle in USDC.
- The wallet button has not been used with a real wallet extension (see above).
- The rate limit is per server process and per client address, held in memory. Behind a proxy or with several
  instances it needs a shared store. A tab balance is held off-chain (see above).
- `/api/demo-webhook` is a convenience receiver so the dashboard shows a signed delivery out of the box.

**Not built (by design or by time)**

- Merchant signup is open (rate limited) and there is no key rotation or dashboard login beyond the API key
  kept in the browser. The server binds to `127.0.0.1` by default for that reason (`HOST=0.0.0.0` to expose).
  `webhookUrl` is not SSRF-filtered. A merchant's webhook secret is stored as it is, because it is needed to sign.
- A refund or payout whose outcome is unknown (timeout after submission) stays `PENDING` and is never re-sent
  automatically; there is no operator screen to resolve it yet.
- Refunds go to the address that sent the payment. A payer who paid from an exchange's shared account gets the
  refund at the exchange, not in their own balance — the same caveat as any on-chain refund.
- The pay-per-request endpoint is one hard-coded demo resource, not a general gateway, and its payments are
  not settled automatically unless `AUTO_SETTLE=true`. x402 payments are not written to the invoice tables.
- One treasury serves every merchant and the operator holds the funds until payout. The contract limits what
  the operator key can do with credited money, but the service still decides which deposit belongs to which
  invoice, and the admin key can upgrade the contract.
- No backfill beyond RPC retention: if the service is down longer than the RPC event window, deposits in the
  gap are skipped (and logged). A production build would backfill from an indexer or archive RPC.
- Partial payments made before an invoice expired are kept until the merchant refunds them. No classic `M...` / memo matching — CAP-84 only.
- Webhook retries are in-process; rows left `PENDING` by a crash are re-sent on next boot.
- Verified with native XLM and testnet USDC only.

## Tests

```bash
npm run check       # typecheck + lint/format + unit tests — what CI runs
npm test            # unit tests only, no network needed (~2 s)
(cd contracts/treasury && cargo test)   # treasury contract tests
npm run demo:e2e    # real testnet round trip
```

`npm test` covers `W...` encode/decode and validation, amount parsing, contract-id derivation, webhook HMAC,
the HTTP API (API-key auth, merchant isolation, asset codes, expiry, splits, fiat pricing, CSV export,
public checkout, QR, the 402 flow, the x402 challenge and what it refuses, deposit addresses, payment links,
the whole life of a prepaid tab, merchant refunds, per-merchant webhook secrets, rate limiting, security
headers, the health check, rate limits behind a trusted proxy, subscriptions, derived addresses), held payments claimed by a late registration, the SDK
against a running server, the
wallet-payment relay (what it accepts and the six shapes it
refuses), fiat-to-stroop conversion, subscription periods (early renewal, lapse, part payments), the example shop
(forged, partial, paid and repeated webhooks), the cost model, offline address derivation checked against the Stellar SDK, network defaults and the
mainnet start-up checks, refund rules, payout splitting and rounding, and the poller run against a local fake RPC: status
transitions, accumulation, replay dedup, expiry, refund queuing, look-alike token contracts, unknown ids and
bare `C...` transfers.

The 33 contract tests cover crediting (terms written once, a changed set of terms refused, the same deposit
never counted twice, no credit beyond what the treasury holds), `settle` (recorded shares, remainder to the
first recipient, never more than the invoice holds), `refund` (payers only, never more than they paid),
`withdraw` limited to unallocated money, that only the operator or admin can call each, and what happens when
the operator goes silent: `reclaim` and `collect` refused while it is alive and closed again by any activity or
heartbeat; recipients collecting exactly what was reported as earned and payers only the rest, whichever goes
first; nothing owed twice after a payout or refund; records written before `earned` existed; watchtower notes
(only the watchtower writes them, only the sender is paid, never from credited money, void once the operator
dealt with the deposit, and no second return by an operator that comes back). Both suites run on
every push in GitHub Actions (`.github/workflows/ci.yml`).

## Hosting

`docker compose up --build` runs the service in a container; [`docs/DEPLOY.md`](docs/DEPLOY.md) covers
the settings a public host needs and includes a Render blueprint. `GET /healthz` reports liveness and the
poller's position.

## Mainnet

W-Pay has only been run on testnet, but nothing in it is tied to testnet: asset contracts, explorer links and
the checkout pages follow the configured network, and on mainnet the service refuses to start with the test
wallet, the default webhook secret or open signup. [`docs/MAINNET.md`](docs/MAINNET.md) is the deployment
checklist and says what you would be trusting.

## Configuration

See `.env.example`. `npm run demo` fills in `DEMO_PAYER_SECRET` and `TREASURY_CONTRACT_ID` if they are empty
and never overwrites existing values.

## Layout

```
src/server.ts    app assembly, static pages, start/stop
src/http/context.ts   shared services, merchant auth, row → response mapping
src/http/schemas.ts   request validation (zod)
src/http/errors.ts    ApiError + the single error handler
src/http/routes/      system, merchants, invoices, checkout, paywall, accounts (deposit addresses, links, tabs)
src/poller.ts    getEvents cursor loop + to_muxed_id matcher
src/webhook.ts   HMAC-SHA256 dispatcher + delivery log
src/settlement.ts  payouts from the treasury to merchants, split maths
src/refund.ts    refunds back to the payer (automatic and on request)
src/book.ts      reports deposits to the treasury contract, so its rules apply to them
src/x402.ts      standard x402 (v2, exact, Stellar) for the pay-per-request endpoint
src/http/rate-limit.ts  per-client limit for the endpoints that need no key
src/http/security.ts    response headers: content security policy, no framing, no sniffing
Dockerfile, docker-compose.yml, render.yaml   container image and hosting (docs/DEPLOY.md)
sdk/index.ts     TypeScript client: invoices, refunds, tabs, webhook verification (one file, no dependencies)
examples/quickstart.ts  taking a payment with the SDK
src/stellar.ts   CAP-84 W... utilities, amounts, testnet payer, wallet-signed payment build/inspect/relay
src/rates.ts     fiat prices and fiat → stroop conversion
src/subscription.ts  subscription state worked out from deposits
src/http/routes/subscriptions.ts  subscription API
src/keepalive.ts  operator heartbeat, so a quiet service is not taken for a dead one
scripts/reclaim.ts  for a payer: take back what is yours from the contract when the operator is gone
scripts/collect.ts  for a merchant: be paid what an invoice owes you when the operator is gone
scripts/watchtower.ts  independent key that notes deposits the operator has not recorded
src/derive.ts    invoice ids derived from a merchant's address key and order reference
src/network.ts   network name, explorer links and asset contracts per network
src/cost.ts      on-chain cost model behind `npm run compare:cost`
examples/store/  Orbit Supply, an example shop (store.ts) and its standalone runner (run.ts)
public/subscribe.html  the subscriber's page
scripts/compare-cost.ts  prints the cost comparison with the live base reserve
src/db.ts        SQLite schema: merchants, invoices, events, deliveries, settlements, sync_state
src/config.ts    env validation (zod) + JSON logger
public/index.html  merchant dashboard (no build step)
public/pay.html    hosted checkout page
public/paywall.html  pay-per-request demo
public/embed.js    pay button for a merchant's own site
public/example-shop.html  a page using it
scripts/setup.ts   .env bootstrap (friendbot payer, treasury address)
scripts/demo.ts    end-to-end CLI demo
scripts/fund-usdc.ts  give the demo payer testnet USDC
scripts/agent-402.ts  a paying client for the 402 endpoint
scripts/agent-tab.ts  the same client using a prepaid tab
scripts/agent-x402.ts  the official x402 client paying the same endpoint
scripts/treasury.ts  deploy / upgrade / balance / withdraw for the treasury contract
contracts/treasury  Soroban treasury that enforces payout and refund rules + tests (build: stellar contract build)
```
