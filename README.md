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

## Who it is for

- **Online merchants and invoicing tools.** Create an invoice by API, send the customer a checkout link,
  receive a signed webhook when it is paid, and have the money swept to your own account.
- **Exchanges, custodians and wallets-as-a-service.** Give every user a permanent deposit address
  (`POST /api/deposit-addresses`), get a webhook per deposit, and sweep the lot in one payout.
- **People who sell without writing code.** A payment link to paste in a chat, an email or a bio.
- **APIs and AI agents.** Charge per request, either one payment per call or from a prepaid tab.

Both solve the same problem today in one of two ways, and both hurt:

| | Shared address + memo | One account per customer | **W-Pay (`W...` per invoice)** |
| --- | --- | --- | --- |
| Customer must type something extra | Yes, the memo | No | **No** |
| Deposit lost or stuck if they get it wrong | Yes — forgotten memos are a top support cost | No | **No — the id is inside the address** |
| On-chain cost per customer | None | Account reserve + a key to guard | **None** |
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
11. **Automatic refunds**, **split payouts**, **pay-per-request** and **prepaid tabs** — the section after next.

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
instruct. Four things follow that a memo field or a pile of per-customer accounts cannot do.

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
`payout(token, [(recipient, amount)...])` pays the merchant, the partners and the platform together: either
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
the browser. The response shape is this project's own, in the spirit of x402 but not wire-compatible with it.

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
named when the tab was opened (or, by default, the first address that funded it), what was spent is paid out
to the service, and anything sent to the address afterwards is refunded automatically.

On testnet: a tab funded with 0.32 XLM served six requests at a median of 2.7 ms each (against about 5 s for
a per-request payment), refused the seventh and five concurrent ones, and returned exactly 0.02 XLM on close.
`npm run agent:tab` does the same as a script; `/paywall.html` has a button for it.

The trade-off is trust: between top-up and close the balance is a number in this service's database, not a
claim enforced on-chain, exactly like a prepaid balance at any API provider.

<img src="docs/tab.png" width="420" alt="Prepaid tab demo: open, fund once, three instant paid requests, refund on close">

## Live on testnet

| What | Value |
| --- | --- |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Treasury wasm hash | `cff363b4837dbed811310f18466b593d2fb5d0ceef33576c2f9ec9c7313bd2f9` |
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
| `POST` | `/api/merchants` | – | `{ name, payoutAddress }` → merchant + `apiKey` (shown once; only its SHA-256 is stored) |
| `GET` | `/api/merchants/me` | key | the merchant behind the key |
| `POST` | `/api/invoices` | key | `{ orderRef, asset \| assetContractId, expectedAmount \| (fiatAmount, fiatCurrency?), webhookUrl?, expiresInMinutes?, splits? }` → invoice with `wAddress`, `checkoutPath` |
| `GET` | `/api/invoices?limit=` | key | invoices with status, received / settled amounts, payments and payouts |
| `GET` | `/api/invoices/:id` | key | one invoice |
| `POST` | `/api/invoices/:id/settle` | key | pay out everything received and not yet settled → `{ amount, to, txHash }` |
| `GET` | `/api/export/invoices.csv` | key | bookkeeping export: one row per invoice with amounts, fiat price and rate, payer, payment and payout transactions |
| `POST` | `/api/deposit-addresses` | key | `{ customerRef, asset \| assetContractId, webhookUrl? }` → a permanent `W...` address for that customer |
| `GET` | `/api/deposit-addresses?limit=` | key | addresses with total received, deposits, and what is not yet swept (sweep with `/api/invoices/:id/settle`) |
| `POST` | `/api/payment-links` | key | `{ title, asset, amount \| (fiatAmount, fiatCurrency?), webhookUrl? }` → `{ url }` |
| `GET` / `DELETE` | `/api/payment-links` , `/api/payment-links/:id` | key | list links with how often each was opened; switch one off |
| `GET` | `/l/:id` | – | a payment link: creates the visitor's invoice and redirects to its checkout |
| `POST` | `/api/tabs` | – | `{ refundAddress? }` → prepaid tab: `{ id, token (shown once), payTo }` |
| `GET` | `/api/tabs/:id` | tab token | balance, spent, requests, deposits, refund |
| `POST` | `/api/tabs/:id/close` | tab token | stop the tab and send the unspent balance back |
| `GET` | `/api/refunds?limit=` | key | refunds on your invoices, plus refunds of deposits that matched no invoice |
| `GET` | `/api/paywall/premium` | – | pay-per-request demo: 402 with a one-time address, 200 once paid (`X-Payment-Invoice`), or paid from a tab (`Authorization: Tab <token>`) |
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
`{ code, message, details }`.

### Webhook

```
POST <webhookUrl>
X-Signature-256: sha256=<hex HMAC-SHA256(WEBHOOK_SECRET, raw body)>

{ "type": "invoice.status_changed", "createdAt": "...",
  "invoice": { "id", "orderRef", "status", "previousStatus", "expectedAmount", "receivedAmount", "muxedId", "wAddress", "assetContractId" },
  "payment": { "eventId", "txHash", "ledger", "from", "amount" } }
```

A payout sends `"type": "invoice.settled"` with the same `invoice` object and
`"settlement": { "id", "to", "amount", "breakdown": [{ "to", "amount", "label" }], "txHash", "ledger" }`.
A refund sends `"type": "invoice.refunded"` with `"refund": { "id", "reason", "to", "amount", "txHash", "eventId" }`.

Verify against the **raw** bytes (see `verifySignature` in `src/webhook.ts`). Up to 3 attempts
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

- A payout is `received − overpayment refunds − already paid out`, sent with the treasury's
  `payout(token, [(to, amount)...])` so every recipient is paid in one transaction or none is.
- The amount is reserved in the database before the transaction is submitted, so simultaneous requests pay once.
- A payout that definitely failed (rejected, or the destination cannot hold the asset) is marked `FAILED` and
  the amount becomes payable again. One whose outcome is unknown stays `PENDING` and is never re-sent automatically.
- Payouts never change invoice status; status only follows on-chain deposits.
- A USDC payout needs a payout account with a USDC trustline. XLM payouts to a not-yet-created account work.

## What is real, what is demo-only

**Real**

- `W...` encode/decode/validate through `@stellar/stellar-sdk` 17 (`StrKey.*MuxedContract`, `Address`).
- Every payment is a real testnet transaction against the real SAC `transfer`.
- All reconciliation comes from real `getEvents` responses. `pay-test` never touches the invoice; nothing on-chain is mocked.
- Cursor persistence, dedup, status machine, HMAC signing, retry log.
- USDC: invoices, payments and payouts were exercised with Circle's testnet USDC, not only XLM.
- Payouts and refunds are real treasury contract calls; merchant isolation is enforced on every keyed endpoint.
- Refunds (overpayment, unknown id, wrong asset, expired), a three-party split payout and the 402 flow were
  each run on testnet, with recipient balances checked to the stroop.
- Fiat prices come from a live public price feed (CoinGecko's simple-price endpoint by default) at the moment
  the invoice is created. If the feed cannot be reached the invoice is refused with `503 RATE_UNAVAILABLE`;
  a stale price is never used. A fiat-priced invoice paid through the wallet path was run on testnet.

**Testnet-demo-only**

- **The treasury address is derived first and deployed on request.** `npm run setup` derives the `C...` id the
  demo payer gets by deploying with salt `sha256("w-pay-treasury-v2")`. Deposits and events work against that
  address with nothing deployed (SAC balances are keyed by address). `npm run treasury:deploy` then deploys
  the minimal contract in `contracts/treasury` (admin, `balance`, admin-only `withdraw`, `payout` and
  `upgrade`) to exactly that address, which makes the pooled funds spendable: `npm run treasury -- withdraw 1.5`. Confirmed on testnet
  on 2026-12-25 (deploy landed on the derived address; withdraw moved funds). The contract is a demo sweep
  wallet: single admin key, no TTL extension, no tests. In production, set `TREASURY_CONTRACT_ID` to a
  treasury / smart-wallet contract you control.
- `DEMO_PAYER_SECRET` is a throwaway friendbot key stored in plaintext `.env`. `pay-test` exists for judges.
- The fiat price is one feed with no second source and no spread; the merchant carries the price movement
  between payment and payout. A production service would quote from its own liquidity or settle in USDC.
- The wallet button has not been used with a real wallet extension (see above).
- Opening a payment link or a tab needs no key, so anyone can create rows; a public deployment needs rate
  limiting in front of `/l/:id`, `/api/tabs` and the 402 endpoint. A tab balance is held off-chain (see above).
- `/api/demo-webhook` is a convenience receiver so the dashboard shows a signed delivery out of the box.

**Not built (by design or by time)**

- Merchant signup is open and there is no rate limiting, key rotation or dashboard login beyond the API key
  kept in the browser. The server binds to `127.0.0.1` by default for that reason (`HOST=0.0.0.0` to expose).
  `webhookUrl` is not SSRF-filtered, and all merchants share one webhook signing secret.
- A refund or payout whose outcome is unknown (timeout after submission) stays `PENDING` and is never re-sent
  automatically; there is no operator screen to resolve it yet.
- Refunds go to the address that sent the payment. A payer who paid from an exchange's shared account gets the
  refund at the exchange, not in their own balance — the same caveat as any on-chain refund.
- The pay-per-request endpoint is one hard-coded demo resource, not a general gateway, and its payments are
  not settled automatically unless `AUTO_SETTLE=true`.
- One treasury and one admin key serve every merchant. That is custodial: the operator holds the funds until
  payout. A production build would give each merchant its own treasury or a multi-sig admin.
- No backfill beyond RPC retention: if the service is down longer than the RPC event window, deposits in the
  gap are skipped (and logged). A production build would backfill from an indexer or archive RPC.
- No manual refunds, and partial payments made before an invoice expired are kept, not returned. No classic `M...` / memo matching — CAP-84 only.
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
public checkout, QR, the 402 flow, deposit addresses, payment links, the whole life of a prepaid tab), the
wallet-payment relay (what it accepts and the six shapes it
refuses), fiat-to-stroop conversion, refund rules, payout splitting and rounding, and the poller run against a local fake RPC: status
transitions, accumulation, replay dedup, expiry, refund queuing, look-alike token contracts, unknown ids and
bare `C...` transfers.

The contract tests cover admin-only `withdraw`, `payout` and `upgrade` (a different signer and a missing
signature are both rejected), multi-recipient payout, and that a payout which cannot cover every line pays
no one. Both suites run on every push in GitHub Actions (`.github/workflows/ci.yml`).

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
src/refund.ts    automatic refunds back to the payer
src/stellar.ts   CAP-84 W... utilities, amounts, testnet payer, wallet-signed payment build/inspect/relay
src/rates.ts     fiat prices and fiat → stroop conversion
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
scripts/treasury.ts  deploy / balance / withdraw for the treasury contract
contracts/treasury  minimal Soroban treasury + tests (build: stellar contract build)
```
