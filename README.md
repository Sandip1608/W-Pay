# W-Pay

Invoice and deposit reconciliation for Stellar, built on **Protocol 30 (Bell) / CAP-84 muxed contract addresses**.

One treasury contract (`C...`) becomes unlimited unique invoice addresses (`W...` = `C...` + a `uint64` id).
No memos. No per-customer contract deployments. No custom Rust needed to receive (the optional treasury
contract only exists to move funds out).

Built for *Stellar Hacks: Full Orbit*.

```bash
npm install && npm run demo      # → http://127.0.0.1:3000
```

That one command creates the SQLite DB, generates a `.env` (fresh friendbot-funded testnet payer + treasury
address), and starts the API, the event poller and the dashboard. Nothing else to install or run.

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

**Dashboard (1 click).** `npm run demo`, open http://127.0.0.1:3000, click **Create invoice**, then
**Pay Test Invoice**. Within ~5–10 s the row flips to `PAID`, a tx link to Stellar Expert appears, and the
webhook panel shows a `DELIVERED` signed POST. **Pay half** produces `UNDERPAID`; **Send extra** on a paid
invoice produces `OVERPAID`.

**CLI (no browser).**

```bash
npm run demo:e2e
```

Creates an invoice, round-trips the `W...` address through `/api/decode`, submits a real SAC transfer, waits
for the poller, checks the webhook HMAC, and prints the tx hash. Look the hash up on
`https://stellar.expert/explorer/testnet/tx/<hash>` — the `transfer` event's data carries `to_muxed_id`.

**Your own wallet.** Send any amount of the invoice's asset to its `W...` address from a wallet/SDK that
supports CAP-84 (e.g. `@stellar/stellar-sdk` ≥ 17). The poller picks it up the same way.

**curl.**

```bash
curl -s localhost:3000/api/invoices -H 'content-type: application/json' -d '{
  "orderRef": "ORDER-1",
  "assetContractId": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  "expectedAmount": "1.5",
  "webhookUrl": "http://127.0.0.1:3000/api/demo-webhook"
}'
curl -s -X POST localhost:3000/api/invoices/<id>/pay-test
curl -s localhost:3000/api/invoices
```

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/invoices` | `{ orderRef, assetContractId, expectedAmount, webhookUrl? }` → invoice with `muxedId` + `wAddress` (`PENDING`) |
| `GET` | `/api/invoices?limit=` | invoices with status, received amount, payments and tx hashes |
| `GET` | `/api/decode/:wAddress` | strict validate + decode → `{ contractId, muxedId }` |
| `POST` | `/api/invoices/:id/pay-test` | real testnet SAC transfer from the demo payer. Body `{ amount? }`, default = remaining |
| `GET` | `/api/deliveries?limit=` | webhook attempts, payloads, signatures |
| `GET` | `/api/events?limit=` | every transfer the poller saw, including unmatched ones and why |
| `GET` | `/api/config` | treasury, demo asset, poller status |
| `POST` | `/api/demo-webhook` | demo receiver: verifies `X-Signature-256`, returns 200/401 |

Amounts are decimal strings in asset units (7 decimals, like every SAC). `muxedId` is a decimal string because
`uint64` exceeds JS safe integers. Errors are always `{ code, message, details }`.

### Webhook

```
POST <webhookUrl>
X-Signature-256: sha256=<hex HMAC-SHA256(WEBHOOK_SECRET, raw body)>

{ "type": "invoice.status_changed", "createdAt": "...",
  "invoice": { "id", "orderRef", "status", "previousStatus", "expectedAmount", "receivedAmount", "muxedId", "wAddress", "assetContractId" },
  "payment": { "eventId", "txHash", "ledger", "from", "amount" } }
```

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

## What is real, what is demo-only

**Real**

- `W...` encode/decode/validate through `@stellar/stellar-sdk` 17 (`StrKey.*MuxedContract`, `Address`).
- Every payment is a real testnet transaction against the real SAC `transfer`.
- All reconciliation comes from real `getEvents` responses. `pay-test` never touches the invoice; nothing on-chain is mocked.
- Cursor persistence, dedup, status machine, HMAC signing, retry log.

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

- No auth, API keys, rate limiting or multi-tenancy. The server binds to `127.0.0.1` by default for that
  reason (`HOST=0.0.0.0` to expose). `webhookUrl` is not SSRF-filtered.
- No backfill beyond RPC retention: if the service is down longer than the RPC event window, deposits in the
  gap are skipped (and logged). A production build would backfill from an indexer or archive RPC.
- No expiry, refunds, or sweeping. No classic `M...` / memo matching — CAP-84 only.
- Webhook retries are in-process; rows left `PENDING` by a crash are re-sent on next boot.
- Verified with native XLM. Other SACs should behave the same (same event shape) but were not exercised.

## Tests

```bash
npm test            # unit tests, no network needed (~2 s)
npm run typecheck
npm run demo:e2e    # real testnet round trip
```

`npm test` covers `W...` encode/decode and validation, amount parsing, contract-id derivation, webhook HMAC,
and the poller run against a local fake RPC: status transitions, accumulation, replay dedup, look-alike token
contracts, unknown ids and bare `C...` transfers.

## Configuration

See `.env.example`. `npm run demo` fills in `DEMO_PAYER_SECRET` and `TREASURY_CONTRACT_ID` if they are empty
and never overwrites existing values.

## Layout

```
src/server.ts    REST API + static dashboard
src/poller.ts    getEvents cursor loop + to_muxed_id matcher
src/webhook.ts   HMAC-SHA256 dispatcher + delivery log
src/stellar.ts   CAP-84 W... utilities, amounts, testnet payer
src/db.ts        SQLite schema: invoices, sync_state, events, deliveries
src/config.ts    env validation (zod) + JSON logger
public/index.html  dashboard (no build step)
scripts/setup.ts   .env bootstrap (friendbot payer, treasury address)
scripts/demo.ts    end-to-end CLI demo
scripts/treasury.ts  deploy / balance / withdraw for the treasury contract
contracts/treasury  minimal Soroban treasury (build: stellar contract build)
```
