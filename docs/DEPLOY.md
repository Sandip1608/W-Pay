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

The free plan has no persistent disk: without help, every restart or deploy starts from an empty database,
and merchants' API keys stop working. Set `DATABASE_URL` to a Postgres database and the server keeps a copy
of its database there (`src/snapshot.ts`):

- at boot, before it opens the database, it restores the latest copy;
- while running, it saves a compressed copy a few seconds after anything changes, and once more when it is
  stopped (Render sends SIGTERM on every deploy). The poller's position alone is saved every ten minutes:
  an older position only makes it read events again, and each is recorded once.
- each boot takes the next generation number, and a save from an older generation is refused, so a server
  being replaced during a deploy cannot overwrite its successor's data.

The service still runs on its local SQLite file with the same transactions; Postgres holds only the copy.
At most the last few seconds of writes before a crash can be lost, and payments stay on chain either way.
If `DATABASE_URL` is set and the database cannot be reached at boot, the server refuses to start rather
than start empty and overwrite the copy. `/healthz` shows the last save under `snapshot`.

**With Supabase (free plan):** create a project, open **Connect → Connection string → Session pooler**, copy
the URI, put the database password into it, and set it as `DATABASE_URL` on Render. Use the session pooler:
the direct connection is IPv6-only. Nothing needs creating by hand: the server makes the `wpay.snapshot`
table in its own `wpay` schema, which Supabase's REST API does not serve (the copy holds webhook secrets).
Supabase pauses a free project after a week without activity; the copy stays and returns when it is resumed.

Without `DATABASE_URL`, attach a disk at `/app/data` (paid plan) or use a host with volumes.

**A watchtower apart from the server.** `.github/workflows/watchtower.yml` runs the watchtower on GitHub's
machines every ten minutes, watching for nine minutes each time. Add the repository secret
`WATCHTOWER_SECRET` (the key the treasury names as its watchtower; set `TREASURY_CONTRACT_ID` as a repository
variable for a treasury other than the README's). It waits a minute before noting a deposit and skips any
already noted, so beside the server's own watchtower it does the noting only while the server is down. To run
the watchtower only there, remove `WATCHTOWER_SECRET` from the host: payouts then wait for its next run.
Scheduled runs start only once the repository is public, where Actions minutes are free; until then it can be
run by hand (Actions → Watchtower → Run workflow).

## After it is up

```bash
curl https://<your-host>/healthz        # {"ok":true,...,"poller":{"running":true,...}}
```

Then open `/`, create a merchant and an invoice, and pay it from the checkout page.
