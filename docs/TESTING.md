# Tests

[← README](../README.md)

```bash
npm run check       # typecheck + lint/format + unit tests — what CI runs
npm test            # unit tests only, no network needed (~2 s)
# the Postgres copy of the database (src/snapshot.ts) is tested only when a throwaway Postgres is given:
#   docker run -d --rm -p 55432:5432 -e POSTGRES_PASSWORD=pw postgres:16
#   TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/postgres npm test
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

The 53 contract tests cover crediting (terms written once, a changed set of terms refused, the same deposit
never counted twice, no credit beyond what the treasury holds), `settle` (recorded shares, remainder to the
first recipient, never more than the invoice holds), `refund` (payers only, never more than they paid),
`withdraw` limited to unallocated money, that only the operator or admin can call each, and what happens when
the operator goes silent: `reclaim` and `collect` refused while it is alive and closed again by any activity or
heartbeat; recipients collecting exactly what was reported as earned and payers only the rest, whichever goes
first; nothing owed twice after a payout or refund; records written before `earned` existed; watchtower notes
(only the watchtower writes them, only the sender is paid, never from credited money, void once the operator
dealt with the deposit, and no second return by an operator that comes back); and the guardian: only the
admin sets one and only once, the admin alone can then change neither the code, the operator, the
watchtower nor the waiting period, each changes with both signatures on exactly that change, and an ML-DSA signature from another key, for another treasury, another
purpose, another context or an approval number already used is refused. Solvency: `solvency` follows held, owed to
invoices and owed to noted senders through note, credit, return and payout; the admin cannot withdraw a noted
deposit; a stolen admin key with a guardian set can move none of the owed money; and notes written before the
owed-to-senders total existed take nothing off newer ones. And the two rules that take the
operator's word away: an invoice opens only under the id its terms and salt hash to (other recipients, shares,
order or salt are refused), and with a watchtower appointed a deposit is recorded or returned only as the
watchtower noted it (another invoice, sender, asset or amount, or no note, is refused), while `withdraw` is
the admin's alone. Those tests sign with real
ML-DSA-65 keys and the test environment runs the network's own verification. Both suites run on
every push in GitHub Actions (`.github/workflows/ci.yml`).

The lab and its theft attempts are tested without a network too: how the network's two simulation answers
become a verdict (refused by the contract's rules, refused for a missing signature, or not refused), that
stolen-key attempts are sent as the operator, the pool of prepared runs (kept across restarts, oldest handed
out first, replaced when used), refusals reported in plain words, and that the lab never starts off testnet.
`npm run verify:evidence` and `npm run verify:wasm` are checks against the public network, not unit tests:
the first looks up every cited transaction, the second compares the built contract with the deployed one.
