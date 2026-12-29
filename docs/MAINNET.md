# Running W-Pay on Stellar mainnet

W-Pay has only ever been run on testnet. The service itself follows whichever network it is configured for (the
demo scripts and `npm run setup` remain testnet tools), and this page is
the checklist for a first mainnet deployment. Read "What you are trusting" before sending real money.

## What changes on mainnet

Set `STELLAR_NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015"` and the service:

- uses mainnet XLM (`CAS3J7GY…OWMA`) and Circle's mainnet USDC (`CCW67TSZ…MI75`) unless you name other asset
  contracts;
- links transactions to the public explorer;
- has no test wallet: the "Pay (test wallet)" buttons disappear and `POST /api/invoices/:id/pay-test`
  answers 503. Customers pay from their own wallets;
- **refuses to start** if `DEMO_PAYER_SECRET` is set, if `WEBHOOK_SECRET` is still the default, if
  `SIGNUP_TOKEN` is missing, or if `STELLAR_RPC_URL` points at a testnet RPC.

## Steps

1. **Create the operator account.** A new mainnet account that will deploy the treasury and sign its payouts
   and refunds. Fund it with about 30 XLM: uploading and deploying the contract cost 1.0 XLM in fees on
   testnet (0.97 upload, 0.002 deploy), it then pays about 0.14 XLM per paid invoice (the watchtower's account pays another 0.06) and, on testnet, 31.5 XLM for the first 90-day extension that keeps
   the contract alive (another falls due about every 60 days) (see [COSTS.md](COSTS.md)). Mainnet fees can differ.
2. **Build the contract.** `(cd contracts/treasury && cargo test && stellar contract build)`, with
   stellar-cli 30 or newer (the contract uses Protocol 30's ML-DSA check, and soroban-sdk 30 refuses older CLIs).
3. **Work out the treasury address** before deploying, so the configuration can be written first:
   `npm run treasury:address -- G...OPERATOR mainnet`
4. **Write `.env`:**

   ```bash
   STELLAR_NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015"
   STELLAR_RPC_URL=https://<a mainnet Soroban RPC provider>
   TREASURY_CONTRACT_ID=<the address from step 3>
   TREASURY_ADMIN_SECRET=S...            # the operator account; keep it out of the repository
   WEBHOOK_SECRET=<random>
   SIGNUP_TOKEN=<random>                 # merchants need it in X-Signup-Token to sign up
   TRUST_PROXY=1                         # behind a hosting platform's proxy
   AUTO_REFUND=true
   ```

5. **Deploy.** `npm run treasury:deploy`. It uploads the wasm, creates the contract with the operator as
   admin, and checks that it landed on the address from step 3.
6. **Start the service** (`docs/DEPLOY.md`) and check `GET /healthz` and `GET /api/config`
   (`"networkName": "mainnet"`).
7. **Prove it with small money.** Sign up a merchant with the token, create an invoice for 0.1 XLM, pay it
   from a real wallet, wait for `PAID`, and settle it. Then send 0.05 XLM too much to another invoice and
   watch the excess come back.

## What you are trusting

- **The contract is not audited.** It has 22 tests and has moved only test money. Keep balances small: pay
  out often (`AUTO_SETTLE=true`) so the treasury holds little at any moment.
- **The operator key can pay out and refund, within the contract's rules.** The contract only pays the
  recipients recorded for an invoice, and refunds only to an address that paid it, but the key decides when.
  It also reports deposits to the contract. Treat it like a hot wallet key.
- **If the service stops, the contract takes over.** After `reclaim_after` of operator silence (14 days by
  default) recipients can collect what their invoices owe them and payers can take back the rest, each with
  their own key. The server sends heartbeats by itself, so this only opens after a long outage. The admin can
  change the period with `npx tsx scripts/treasury.ts reclaim-after <seconds>`.
- **Run a watchtower, on another machine, with its own key, and give the operator a key that is not the
  admin's.** The contract records a deposit only when the watchtower's note and the operator's record agree,
  so a stolen server key cannot redirect payments. That holds only while the two keys are apart, and while
  the stolen key cannot appoint another watchtower, which is the admin's right. Never set
  `WATCHTOWER_IN_PROCESS` (the service refuses to start with it on mainnet). Fund the watchtower's account:
  it pays about 0.06 XLM per deposit. If it stops, payments are still received but are not recorded or paid
  out until it is back. It is also what lets someone who pays after the
  service stopped get that payment back. Appoint the key with `npx tsx scripts/treasury.ts watchtower <G...>`,
  then `npm run watchtower`. It is trusted not to invent deposits; it can never reach money credited to an
  invoice.
- **Budget for rent.** Keeping the contract alive cost 31.5 XLM for a 90-day extension on testnet, on top of
  the per-invoice fees.
- **The admin can upgrade the contract.** Today the admin and the operator are the same account. Before
  holding meaningful sums, move the admin role to a multisig account.
- **Set a guardian.** `npx tsx scripts/treasury.ts guardian-new` on an offline machine makes an ML-DSA-65
  seed; `set-guardian` then makes every later upgrade need that key's signature as well as the admin's.
  This cannot be undone by the admin, and a lost seed means the code can never be changed again: keep two
  copies in separate places before you run it.
- **One instance.** The service is a single process with a SQLite file. Run exactly one against a treasury,
  on a disk that survives restarts, and back the file up.
- **Fiat prices** come from one public price feed. For real invoices use your own source (`PRICE_API_URL`)
  or fixed prices.
