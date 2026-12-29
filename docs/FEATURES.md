# Features

[← README](../README.md)

Everything W-Pay does, with the request and response for each. The short version is in the README.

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

## Getting paid from real wallets

`W...` addresses are new, and not every wallet's Send screen accepts one yet. A checkout that only shows an
address would turn those customers away, so there are two ways to pay every invoice:

| Way to pay | Works with | How |
| --- | --- | --- |
| Send to the `W...` address (QR / copy) | Wallets whose Send screen accepts muxed contract addresses | The customer scans or pastes; nothing else to type |
| **Pay with your wallet** button | Fourteen browser wallets (Varial/Freighter, xBull, Albedo, LOBSTR extension, Hana, Rabet, MetaMask, Bitget, OneKey, Klever, D'CENT, Scopuly, Fordefi, Cactus Link), chosen in a Stellar Wallets Kit picker | The server prepares the token transfer to the invoice address, the wallet shows and signs it, the server relays it |

The second path never gives the server the customer's key, and the relay only accepts one thing: a single
token `transfer` of this invoice's asset to this invoice's address. Anything else is refused before it
reaches the network (`inspectTransferXdr` in `src/stellar.ts`). Either way the invoice changes only when the
on-chain event is seen, exactly as before.

Status of wallet support, as far as public sources show (not tested here): Freighter's release notes list
"send to muxed contract (W) addresses" from extension 5.52.0 and in the mobile app; exchanges generally
cannot withdraw to a `W...` address yet. The button was clicked through with the Freighter extension (in
Brave) on testnet on 29 December 2026: Freighter showed the 1 XLM transfer to the invoice's `W...` address,
signed it, and the invoice was paid by
[`b7ebcfec…b918e607`](https://stellar.expert/explorer/testnet/tx/b7ebcfecde04c082996704fa22ea17a83facb04d061b4e1f00d56e75b918e607).
Rejecting in the wallet leaves the invoice unpaid with "The user rejected this request". In a browser with
no wallet installed the page says so and falls back to the address.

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

A payment to a `W...` address runs no contract code, so the contract cannot see deposits by itself. Two keys
held apart tell it: the watchtower notes what the token's public transfer event says (`note`), and the
service's own report (`credit`) is accepted only if it says the same. From that moment the money is locked
to that invoice under rules the operator's key cannot break:

| Rule in the contract | What it stops |
| --- | --- |
| An invoice opens only under the id that its recipients, shares and a salt hash to, and that id is inside the address the customer paid | Recording a payment for recipients of the server's choosing |
| With a watchtower appointed, `credit` and `give_back` need its note of the same deposit: same invoice id, asset, sender, amount | Saying a payment was for another invoice or from another sender, or "returning" it to someone who did not send it |
| The first credit writes the invoice's recipients and shares; later credits must repeat them exactly | Redirecting a payout after the customer has paid |
| `settle(invoice, amount)` takes no recipients: it pays the recorded ones by their recorded shares | Paying an invoice's money to anyone else |
| `refund(invoice, to, amount)` pays only an address recorded as a payer, up to what it paid | "Refunding" to an address of the operator's choosing |
| `withdraw` can move only money that is not credited to any invoice, and only the admin can call it | Sweeping customers' money out of the treasury, recorded or not yet recorded |
| Each deposit can be credited once, and only while the treasury really holds that much unallocated | Inventing credits, or counting a deposit twice |

Anyone can read an invoice's record (`GET /api/public/invoices/:id/onchain`, or the contract's `invoice(id)`):
who gets paid and in what shares, how much was credited, paid out and refunded. On testnet the operator key
itself was tried against each rule and rejected by the contract: refund to an address that did not pay
(`Error(Contract, #7)`), payout above what the invoice holds (`#6`), withdrawal of credited money (`#4`),
changed payout terms (`#3`).

| After the operator has been silent for `reclaim_after` seconds, recipients `collect` what the invoice owes them and payers `reclaim` the rest, each with their own key | Anyone's money being stuck if the service disappears (see 9 below) |
| A deposit the operator dealt with (`credit`, `give_back`) or its sender took back can never be paid again | Paying the same deposit twice |

What this does not remove: the operator and the watchtower together can still misattribute a deposit, which is
why they belong on different machines (in the demo they are not); a treasury with no watchtower appointed
relies on the operator alone; and an id is 64 bits, strong against a stolen key and not against an attacker
who can afford about 2^64 hashes. The admin key can still upgrade
the contract's code, unless a guardian is set: then an upgrade also needs a post-quantum (ML-DSA-65)
signature that the network verifies ([Threat model](THREAT-MODEL.md)). A prepaid tab's spent/unspent split is decided by the service's database; the contract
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

The id inside a `W...` address is 64 bits: the hash of who the address pays and a salt. W-Pay lets a merchant
compute it from its own order reference and a secret address key, with no call to the server:

```ts
import { deriveAddress } from "./sdk";
// `terms` is who your addresses pay: your account's `terms` from signup or GET /api/merchants/me
const { wAddress } = deriveAddress({ treasuryContractId, addressKey: process.env.WPAY_ADDRESS_KEY, orderRef: "INV-2027-0042", terms });
// print it on the invoice now; tell W-Pay later:
await wpay.createInvoice({ orderRef: "INV-2027-0042", asset: "USDC", expectedAmount: "120", derived: true });
```

- A billing run can stamp ten thousand invoices with their own addresses from a spreadsheet, offline, at no
  cost: an address costs nothing until it is paid.
- The merchant keeps issuing addresses while W-Pay is unreachable.
- The id is the hash of the payout terms and a salt made from the key and the reference, so an address you
  derived yourself can only ever pay the recipients you put in, whatever the server later says.
- The server derives the same id from the same key and terms (`src/derive.ts`), so it never trusts an id it is sent.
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

**Try it in a browser:** start the demo with `DEMO_LAB=true` and open `/lab`. It hands you a treasury whose
operator key was thrown away, lets you collect as the merchant and take back as the payer, and runs nine
theft attempts against it as simulations on the public RPC (`src/lab.ts`, `src/attacks.ts`).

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
