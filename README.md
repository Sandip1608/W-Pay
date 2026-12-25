# W-Pay

Accept XLM and USDC on Stellar with a unique payment address per invoice — no memos, no per-customer
accounts — and get paid out to your own wallet.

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
- **Exchanges, custodians and wallets-as-a-service.** Give every user a permanent deposit address and
  attribute deposits automatically.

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

## Live on testnet

| What | Value |
| --- | --- |
| Treasury contract | [`CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U`](https://stellar.expert/explorer/testnet/contract/CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U) |
| Treasury wasm hash | `db382b2e0190051b492e65a4d0e032ddb39c305fb2c54a92fd894dbcc85bbeae` |
| Deployer / admin / demo payer | `GC23QT6ZFYZB7I57VLKTAOGQABQS7KVKT54QVTXTTZWNKU2DURDVROQB` |
| Asset (native XLM SAC) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Wasm upload tx | [`3d099519…0c48374f`](https://stellar.expert/explorer/testnet/tx/3d0995194e736abbdb2e7a4cb8279566ed3fa946788866895ac96bae0c48374f) |
| Contract deploy tx | [`ecd258f7…b79c3996`](https://stellar.expert/explorer/testnet/tx/ecd258f76bdea6194fe3c38753b439e04ebeb65f85114bc762dd7c30b79c3996) |
| Invoice payment to a `W...` address → `PAID` | [`63d853bc…85ffa204`](https://stellar.expert/explorer/testnet/tx/63d853bc15faddc95e397932a896d64759efb36aee791f1f62b0b85385ffa204) |
| Payment to an unknown id → stored, not credited | [`6dd1b8f3…f73f80c4`](https://stellar.expert/explorer/testnet/tx/6dd1b8f3685ee50268ff0fc14c64d8ce8a843a38580c9f63df377e1df73f80c4) |
| Treasury `withdraw` of 3 XLM by the admin | [`17f63426…48d4df95`](https://stellar.expert/explorer/testnet/tx/17f634263a5b2988a8592e31f54a4451bf481c578e4da718e2f0d1ca48d4df95) |
| USDC invoice paid to a `W...` address → `PAID` | [`89fc332a…f9c22215`](https://stellar.expert/explorer/testnet/tx/89fc332a889a25d0d0a1873117750ba251b617dd4445a5e935d1faa5f9c22215) |
| USDC payout from the treasury to the merchant | [`0a038ee6…cdf614ea`](https://stellar.expert/explorer/testnet/tx/0a038ee61081166ca0f80ccac28bc432ed5b9a47f6a05d110bf50430cdf614ea) |
| Partial payout (0.5 XLM) of an underpaid invoice, then the remaining 1.5 | [`de89431c…d1845bfa`](https://stellar.expert/explorer/testnet/tx/de89431c46f0c6611975d94e638e8bfcd76f6ae5613a079e400312d3d1845bfa), [`4dce26a7…aafe60682`](https://stellar.expert/explorer/testnet/tx/4dce26a7b235b3f0c04ca4764a668984d79a8515d6290af2fe9fd95aafe60682) |
| USDC (Circle testnet) asset contract | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

Open a payment tx and look at the `transfer` event: the `to` topic is the base `C...` treasury and the data
map carries `to_muxed_id`, which is the invoice.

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

**Pay half** produces `UNDERPAID`; **Send extra** on a paid invoice produces `OVERPAID`.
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
| `POST` | `/api/invoices` | key | `{ orderRef, asset \| assetContractId, expectedAmount, webhookUrl? }` → invoice with `wAddress`, `checkoutPath` |
| `GET` | `/api/invoices?limit=` | key | invoices with status, received / settled amounts, payments and payouts |
| `GET` | `/api/invoices/:id` | key | one invoice |
| `POST` | `/api/invoices/:id/settle` | key | pay out everything received and not yet settled → `{ amount, to, txHash }` |
| `GET` | `/api/deliveries?limit=` | key | webhook attempts, payloads, signatures |
| `GET` | `/api/events?limit=` | key | payments to your invoices, plus transfers nobody could be credited for and why |
| `GET` | `/pay/:id` | – | hosted checkout page |
| `GET` | `/api/public/invoices/:id` | – | what the checkout page shows (no merchant account data) |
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
`"settlement": { "id", "to", "amount", "txHash", "ledger" }`.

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

- A payout is `received − already paid out`, sent with the treasury's `withdraw(token, to, amount)`.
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
- Payouts are real treasury contract calls; merchant isolation is enforced on every keyed endpoint.

**Testnet-demo-only**

- **The treasury address is derived first and deployed on request.** `npm run setup` derives the `C...` id the
  demo payer gets by deploying with salt `sha256("w-pay-treasury")`. Deposits and events work against that
  address with nothing deployed (SAC balances are keyed by address). `npm run treasury:deploy` then deploys
  the minimal contract in `contracts/treasury` (admin, `balance`, admin-only `withdraw`) to exactly that
  address, which makes the pooled funds spendable: `npm run treasury -- withdraw 1.5`. Confirmed on testnet
  on 2026-12-25 (deploy landed on the derived address; withdraw moved funds). The contract is a demo sweep
  wallet: single admin key, no TTL extension, no tests. In production, set `TREASURY_CONTRACT_ID` to a
  treasury / smart-wallet contract you control.
- `DEMO_PAYER_SECRET` is a throwaway friendbot key stored in plaintext `.env`. `pay-test` exists for judges.
- `/api/demo-webhook` is a convenience receiver so the dashboard shows a signed delivery out of the box.

**Not built (by design or by time)**

- Merchant signup is open and there is no rate limiting, key rotation or dashboard login beyond the API key
  kept in the browser. The server binds to `127.0.0.1` by default for that reason (`HOST=0.0.0.0` to expose).
  `webhookUrl` is not SSRF-filtered, and all merchants share one webhook signing secret.
- One treasury and one admin key serve every merchant. That is custodial: the operator holds the funds until
  payout. A production build would give each merchant its own treasury or a multi-sig admin.
- No backfill beyond RPC retention: if the service is down longer than the RPC event window, deposits in the
  gap are skipped (and logged). A production build would backfill from an indexer or archive RPC.
- No invoice expiry or refunds. No classic `M...` / memo matching — CAP-84 only.
- Webhook retries are in-process; rows left `PENDING` by a crash are re-sent on next boot.
- Verified with native XLM and testnet USDC only.

## Tests

```bash
npm test            # unit tests, no network needed (~2 s)
npm run typecheck
npm run demo:e2e    # real testnet round trip
```

`npm test` covers `W...` encode/decode and validation, amount parsing, contract-id derivation, webhook HMAC,
the HTTP API (API-key auth, merchant isolation, asset codes, public checkout, QR), and the poller run against a
local fake RPC: status transitions, accumulation, replay dedup, look-alike token contracts, unknown ids and
bare `C...` transfers.

## Configuration

See `.env.example`. `npm run demo` fills in `DEMO_PAYER_SECRET` and `TREASURY_CONTRACT_ID` if they are empty
and never overwrites existing values.

## Layout

```
src/server.ts    REST API, merchant auth, checkout + dashboard
src/poller.ts    getEvents cursor loop + to_muxed_id matcher
src/webhook.ts   HMAC-SHA256 dispatcher + delivery log
src/settlement.ts  payouts from the treasury to merchants
src/stellar.ts   CAP-84 W... utilities, amounts, testnet payer
src/db.ts        SQLite schema: merchants, invoices, events, deliveries, settlements, sync_state
src/config.ts    env validation (zod) + JSON logger
public/index.html  merchant dashboard (no build step)
public/pay.html    hosted checkout page
scripts/setup.ts   .env bootstrap (friendbot payer, treasury address)
scripts/demo.ts    end-to-end CLI demo
scripts/fund-usdc.ts  give the demo payer testnet USDC
scripts/treasury.ts  deploy / balance / withdraw for the treasury contract
contracts/treasury  minimal Soroban treasury (build: stellar contract build)
```
