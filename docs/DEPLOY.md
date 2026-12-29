# Hosting W-Pay

W-Pay is one Node process (API, event poller, dashboard, checkout pages) with a SQLite file. Anything
that runs a container can host it.

## Run the container

```bash
npm run setup                 # writes .env with a funded testnet payer and the treasury address
docker compose up --build     # → http://localhost:3000   (WPAY_PORT=3055 to use another port)
```

Without compose:

```bash
docker build -t w-pay .
docker run -p 3000:3000 -v w-pay-data:/app/data --env-file .env w-pay
```

The image listens on `0.0.0.0:3000`, keeps its database in `/app/data` and reports health on
`GET /healthz` (the image's `HEALTHCHECK` uses it).

## Settings that matter on a public host

| Variable | Why |
| --- | --- |
| `TREASURY_CONTRACT_ID` | Required. The `C...` contract every invoice address is derived from. |
| `DEMO_PAYER_SECRET` | Testnet-only key behind the "Pay (test wallet)" button. It is also the treasury admin unless `TREASURY_ADMIN_SECRET` is set, so payouts and refunds need one of the two. Never put a mainnet key here. |
| `DEMO_LAB` | `true` serves the "operator is gone" lab at `/lab` (testnet only). The server then keeps `LAB_POOL` (default 2) small treasuries ready; each takes one friendbot account and about 40 seconds to set up, and opens five minutes later. Runs are kept in the database, so they survive a restart. |
| `WATCHTOWER_SECRET`, `WATCHTOWER_IN_PROCESS=true` | Needed when the treasury has a watchtower appointed, as the testnet one in the README has: the contract then records a deposit only after the watchtower has noted it, and without a running watchtower invoices turn PAID but cannot be paid out. For a demo the server can run it itself with these two settings; anywhere money matters, run `npm run watchtower` on another machine instead and leave both unset here. |
| `TRUST_PROXY=1` | Hosting platforms put a proxy in front of the app. Without this every visitor shares one rate-limit bucket. |
| `WEBHOOK_SECRET` | Change it from the default. |
| `RATE_LIMIT_PER_MINUTE` | Limit on the endpoints that need no API key (signup, test payments, 402 challenges). |

The process is the only writer of its database and the only poller for its treasury: run **one**
instance. Two instances on the same treasury would both try to refund and settle.

## Render

`render.yaml` in the repository root is a blueprint: in Render choose **New → Blueprint**, select the
repository, and fill in `TREASURY_CONTRACT_ID` and `DEMO_PAYER_SECRET` when asked.

Two things keep a free instance from sleeping. The server visits its own public address every ten minutes
(it finds the address in Render's `RENDER_EXTERNAL_URL`; set `STAY_AWAKE_URL` on another host, or `off` to
stop it). And `.github/workflows/keep-awake.yml` visits it from GitHub every ten minutes, which also wakes
it after a crash or a redeploy: set the repository variable `DEMO_URL` (Settings → Secrets and variables →
Actions → Variables) to the site's address. GitHub runs schedules late when it is busy, so the workflow
alone is not enough, and a private repository pays for its minutes.

The free plan has no persistent disk. After a restart the invoice list is empty and
the poller starts again from the latest ledger; payments already made stay on chain and in the treasury
contract's own records. For a demo that keeps its history, attach a disk at `/app/data` (paid plan) or
use a host with volumes.

## After it is up

```bash
curl https://<your-host>/healthz        # {"ok":true,...,"poller":{"running":true,...}}
```

Then open `/`, create a merchant and an invoice, and pay it from the checkout page.
