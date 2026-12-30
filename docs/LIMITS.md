# What is real, what is demo-only, what is not built

[← README](../README.md)

**Real**

- `W...` encode/decode/validate through `@stellar/stellar-sdk` 17 (`StrKey.*MuxedContract`, `Address`).
- Every payment is a real testnet transaction against the real SAC `transfer`.
- All reconciliation comes from real `getEvents` responses. `pay-test` never touches the invoice; nothing on-chain is mocked.
- Cursor persistence, dedup, status machine, HMAC signing, retry log.
- USDC: invoices, payments and payouts were exercised with Circle's testnet USDC, not only XLM.
- Payouts and refunds are real treasury contract calls, and the contract itself enforces who can receive
  them ([Features](FEATURES.md), section 5); merchant isolation is enforced on every keyed endpoint.
- x402: the endpoint was paid on testnet by the official client libraries, verified and settled by the
  reference facilitator code running in this server.
- Refunds (overpayment, unknown id, wrong asset, expired), a three-party split payout and the 402 flow were
  each run on testnet, with recipient balances checked to the stroop.
- Fiat prices come from a live public price feed (CoinGecko's simple-price endpoint by default) at the moment
  the invoice is created. If the feed cannot be reached the invoice is refused with `503 RATE_UNAVAILABLE`;
  a stale price is never used. A fiat-priced invoice paid through the wallet path was run on testnet.
  **The hosted demo is the exception:** the public feed refuses most calls from a shared host's address, so
  `render.yaml` sets `PRICE_STATIC` to fixed prices (0.115 USD per XLM). Dollar amounts there are not live.

**Testnet-demo-only**

- **The watchtower runs inside the server in the demo.** `WATCHTOWER_IN_PROCESS=true` puts the second
  attester's key next to the first so that one command gives a working demo; the protection it gives is real
  only when it runs elsewhere (`npm run watchtower`). The service refuses this setting on mainnet. The hosted
  demo also runs a second copy on GitHub's machines (`.github/workflows/watchtower.yml`, every ten minutes
  once the repository is public), which notes deposits that arrive while the server is down. That makes its
  uptime independent of the server's, not its key: while the server holds the same key, the two are not
  apart. Removing `WATCHTOWER_SECRET` from the server makes them apart, at the cost of payouts waiting for the
  next scheduled run. A treasury
  a visitor deploys with `npm run treasury:deploy` has no watchtower appointed, and there the operator attests
  alone, as before.
- **The treasury address is derived first and deployed on request.** `npm run setup` derives the `C...` id the
  demo payer gets by deploying with salt `sha256("w-pay-treasury-v2")`. Deposits and events work against that
  address with nothing deployed (SAC balances are keyed by address). `npm run treasury:deploy` then deploys
  `contracts/treasury` to exactly that address, and `npm run treasury -- upgrade` replaces its code in place.
  It has one admin key and one operator key (the same key in the demo). In production the admin would be a
  multi-sig and the operator a separate hot key.
- `DEMO_PAYER_SECRET` is a throwaway friendbot key stored in plaintext `.env`. `pay-test` exists for judges.
- The fiat price is one feed with no second source and no spread; the merchant carries the price movement
  between payment and payout. A production service would quote from its own liquidity or settle in USDC.
- The wallet button offers fourteen wallets through Stellar Wallets Kit. Freighter (Varial) has paid through
  it on testnet ([Evidence](EVIDENCE.md)); the other thirteen are offered but not yet tested here
  ([Wallets](WALLETS.md)). WalletConnect (LOBSTR mobile), Ledger and Trezor are not offered.
- The rate limit is per server process and per client address, held in memory. Behind a proxy or with several
  instances it needs a shared store. A tab balance is held off-chain ([Features](FEATURES.md), section 4).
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
  invoice. The admin key's rule changes (code, operator, watchtower, waiting period) need the post-quantum
  guardian's signature on the main treasury since 30 December 2026; the admin can still withdraw money that
  no invoice and no watchtower note claims, which includes a deposit in the minutes before it is noted.
- No backfill beyond RPC retention: if the service is down longer than the RPC event window, deposits in the
  gap are skipped (and logged). A production build would backfill from an indexer or archive RPC.
- Partial payments made before an invoice expired are kept until the merchant refunds them. No classic `M...` / memo matching — CAP-84 only.
- Webhook retries are in-process; rows left `PENDING` by a crash are re-sent on next boot.
- Verified with native XLM and testnet USDC only.
