# API

[← README](../README.md)

Merchant endpoints need `Authorization: Bearer <api key>` and only ever see that merchant's data.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/merchants` | – (`X-Signup-Token` when `SIGNUP_TOKEN` is set) | `{ name, payoutAddress }` → merchant + `apiKey` (shown once; only its SHA-256 is stored) + `webhookSecret` and `addressKey` (shown once). The merchant carries `terms`: who its addresses pay when an invoice names no splits |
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
like every SAC). `muxedId` is a decimal string because `uint64` exceeds JS safe integers. Every invoice also carries `terms` (who it pays, in basis points) and `salt`: the id inside `wAddress` is the first eight bytes of SHA-256("w-pay invoice id v1" ‖ the terms as XDR ‖ the salt), which the treasury contract checks, so the SDK's `addressPays({ wAddress, terms, salt })` tells you whether the address can pay anyone else. Errors are always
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
