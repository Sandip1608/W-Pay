# How it works

[← README](../README.md)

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
src/lab.ts       the "operator is gone" lab: treasuries with a discarded operator key, kept ready for /lab
src/attacks.ts   theft attempts simulated on the public RPC, and how the answers are read
src/http/routes/lab.ts  lab API
public/lab.html  the lab page
scripts/verify-evidence.ts  looks up every cited transaction and contract on public sources
scripts/verify-wasm.ts  compares the built contract with the one the treasury runs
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
scripts/treasury.ts  deploy / upgrade / guardian / balance / withdraw for the treasury contract
src/guardian.ts      the guardian's signing side: ML-DSA-65 key, message and signature (CAP-87)
src/watchtower.ts    the second attester: notes each deposit as its transfer event shows it (run: npm run watchtower)
src/attest.ts        the server waiting for the watchtower's note before it records or returns a deposit
contracts/treasury  Soroban treasury that enforces payout and refund rules + tests (build: stellar contract build, stellar-cli 30+)
```
