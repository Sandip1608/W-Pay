# Contributing

W-Pay: invoice reconciliation on Stellar CAP-84 muxed contract addresses (`W...`). TypeScript, Express 5,
better-sqlite3, `@stellar/stellar-sdk` 17, run with `tsx` (no build step). Node ≥ 20.

## Run

```bash
npm install
npm run demo        # setup .env (idempotent) + API + poller + dashboard on http://127.0.0.1:3000
npm run start       # same, without the setup step
npm run setup       # only write .env (friendbot payer + derived treasury address)
npm run treasury:deploy   # deploy contracts/treasury to TREASURY_CONTRACT_ID (idempotent; build wasm first)
npm run treasury -- balance | withdraw <amount> [to]
npm run fund:usdc   # swap test XLM for testnet USDC on the demo payer
npm run agent:402 -- http://127.0.0.1:3000   # pay-per-request client
```

`PORT`, `HOST`, `DB_PATH`, `POLL_INTERVAL_MS` are env-overridable. State lives in `data/w-pay.db`; delete the
file to reset.

## Test / verify

Unit tests run offline; the end-to-end check is against real testnet:

```bash
npm test            # node:test via tsx; poller runs against a local fake RPC
npm run check       # typecheck + lint + unit tests; CI runs exactly this, keep it green
npm run typecheck   # tsc --noEmit, strict (incl. unused locals/params) — must be clean
npm run lint        # Biome: lint rules + formatting. `npm run format` fixes what it can
(cd contracts/treasury && cargo test)   # contract tests; rebuild must keep the deployed wasm hash
npm run demo:e2e    # creates invoice → real SAC transfer to W... → waits for PAID → checks webhook HMAC
```

`demo:e2e` is self-contained (own port, temp DB, local webhook receiver), exits 0 on success and prints the
tx hash. It needs network access to `soroban-testnet.stellar.org` (and `friendbot.stellar.org` on first run).
Expect ~10–15 s.

Manual checks worth repeating after touching the poller:

- **Dedup:** stop the server, rewind `sync_state.events_cursor` to `<(ledger << 32)>-0` for an older ledger,
  restart. `events` row count and invoice amounts must not change.
- **Stale cursor:** set the cursor to a ledger below RPC retention (e.g. ledger 100), restart. Expect one
  `warn` log "saved cursor is behind RPC retention" and a fresh cursor.
- **Under/over-pay:** `POST /api/invoices/:id/pay-test` with `{"amount":"0.5"}`.

## Invariants — do not break

1. `W...` is only ever the `to` argument of a token `transfer`. Never a tx/op source, auth signer, `from`,
   storage key, or balance-query address.
2. Validate `W...` with `StrKey.isValidMuxedContract`; never branch on the first character.
3. Invoice status and received amount change **only** from on-chain events seen by the poller. `pay-test` and
   settlement must not write them.
   Never mock or synthesize events.
4. An event credits an invoice only if `event.contractId === invoice.asset_contract_id`.
5. `events.id` (RPC event id) stays the primary key; event insert + invoice update + delivery enqueue stay in
   one SQLite transaction; the cursor is saved after the page is applied.
6. `uint64` ids and `i128` amounts are `bigint` in code and decimal `TEXT` in SQLite / JSON. Never `number`.
7. Webhook signature is computed over the exact stored payload string that is sent as the body.
8. Every keyed endpoint resolves the merchant from the API key and filters by it; another merchant's invoice
   answers 404, same as a missing one. Only the SHA-256 of an API key is stored.
9. A payout amount is reserved (settlement row inserted) in the same synchronous step that computes it, before
   any `await`. Only definite failures release it.
10. A refund row is inserted in the same SQLite transaction as its deposit event, at most one per event
    (`refunds.event_id` is UNIQUE), and is claimed with `markRefundAttempted` before submission. Overpayment
    refunds are subtracted from what a payout may send.
11. Never refund or pay out in a token contract that is neither a configured asset nor the invoice's own asset.
12. One paywall payment buys one response: `consumeAccess` must succeed before the resource is returned.
13. The payment relay (`/payment-tx/submit`) submits a transaction only after `inspectTransferXdr` confirms it
    is one `transfer` to this invoice's `W...` address in this invoice's asset. Never relay arbitrary XDR, and
    never mark an invoice from the relay's result: only the poller does that (rule 3).
14. A fiat-priced invoice stores the fiat amount, currency and the rate it was converted at, always has an
    expiry, and is refused when no current rate is available. Conversion rounds up and uses integers only.
15. Only `GET /api/public/*` is readable cross-origin. Keyed endpoints never send CORS headers.
16. Deposit addresses and tabs are rows in `invoices` with `kind` set, so they share events, webhooks, refunds
    and payouts. They have no expected amount: a credited deposit to one is never an overpayment.
17. A tab request checks the balance and records the debit in one SQLite transaction. Closing a tab and
    queuing its refund are one transaction too. A closed tab credits nothing (the deposit is refunded).
18. A tab pays out only what was spent; its unspent balance belongs to whoever funded it. Funding a tab never
    triggers `AUTO_SETTLE`.
19. Tab tokens are stored as SHA-256 only, like API keys, and a tab is addressed by id *and* token.
20. Money leaves the treasury for an invoice only through the contract's `settle` and `refund`, never through
    `withdraw`. Every deposit of the invoice is credited first (`book.flush`); if that fails, nothing is sent.
21. An invoice's payout terms are computed once (`book.termsFor`), stored in `invoices.terms`, and sent
    unchanged with every credit. The contract refuses anything else, so never recompute them later.
22. A credit's reference is the SHA-256 of the deposit's event id, so a retry is harmless. Never credit a
    deposit that is not `MATCHED`.
23. A merchant refund is reserved in the same SQLite transaction that works out what is refundable, and goes
    only to an address that paid that invoice.
24. x402 payments are checked and settled by `@x402/stellar`'s facilitator code. Do not re-implement its
    checks, and only accept terms this server offered (`accepts`).
25. Every transaction signed with the operator key goes through `withSigner`, one at a time.
26. Each merchant's webhooks are signed with that merchant's own secret. It is returned once, at signup.
27. An endpoint that needs no key and writes a row or submits a transaction calls `limit.check` first.

## Out of scope (do not add)

More Soroban contracts beyond `contracts/treasury`, `M...` or memo matching, mainnet custody or key vaults,
Postgres/Redis/Docker, frontend frameworks.

## Conventions

- Routes live in `src/http/routes/*`, one module per area, and get everything through `AppContext`.
- Formatting and import order are Biome's; do not hand-format.
- Strict TS, no `any`. Zod at every input boundary (env, request bodies, query).
- API errors: `{ code, message, details }` via `ApiError`.
- Logs are single-line JSON through `log()` in `src/config.ts`. Never log secrets.
- `.env` holds a testnet secret and is gitignored — keep it that way.
