import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import type pg from "pg";
import { createMarketplace } from "../examples/marketplace/market";
import { createStore, signUpStore } from "../examples/store/store";
import { type Config, loadConfig, log } from "./config";
import { createContext } from "./http/context";
import { ApiError, errorHandler } from "./http/errors";
import { accountsRoutes } from "./http/routes/accounts";
import { checkoutRoutes } from "./http/routes/checkout";
import { invoicesRoutes } from "./http/routes/invoices";
import { labRoutes } from "./http/routes/lab";
import { merchantsRoutes } from "./http/routes/merchants";
import { paywallRoutes } from "./http/routes/paywall";
import { solvencyRoutes } from "./http/routes/solvency";
import { subscriptionsRoutes } from "./http/routes/subscriptions";
import { systemRoutes } from "./http/routes/system";
import { walletsRoutes } from "./http/routes/wallets";
import { securityHeaders } from "./http/security";
import { networkName } from "./network";
import { connectSnapshotDb, createSnapshotter, restoreSnapshot } from "./snapshot";
import type { RuleAttempt, SolvencyReader } from "./solvency";

/** `snapshot`: the Postgres copy restored before this call (see src/snapshot.ts), kept up to date from here. */
export const createApp = (
  config: Config,
  opts: {
    snapshot?: { pool: pg.Pool; generation: number };
    solvencyReader?: SolvencyReader;
    tryRuleChanges?: (admin: string) => Promise<RuleAttempt[]>;
  } = {},
) => {
  const ctx = createContext(config);
  const { db, poller, webhooks, settler, refunder } = ctx;
  const snapshotter = opts.snapshot
    ? createSnapshotter(db.sql, opts.snapshot.pool, opts.snapshot.generation, config.SNAPSHOT_INTERVAL_MS)
    : undefined;

  const app = express();
  app.disable("x-powered-by");
  if (config.TRUST_PROXY > 0) app.set("trust proxy", config.TRUST_PROXY);
  app.use(securityHeaders);

  // The example shop, mounted on the same host so a hosted demo needs one process. It still uses
  // this server only the way an outside merchant would: over HTTP, with its own key and webhooks.
  // It goes first because, like any webhook receiver, it must read the raw request body.
  let listeningOn: number | undefined;
  if (config.DEMO_STORE) {
    const self = (): string => `http://127.0.0.1:${listeningOn ?? config.PORT}`;
    app.use(
      "/store",
      createStore({
        get wpayUrl() {
          return self();
        },
        wpayPublicUrl: "",
        get selfUrl() {
          return `${self()}/store`;
        },
        basePath: "/store",
        credentials: () => signUpStore(self()),
      }),
    );
    // Orbit Market: the marketplace case, sellers paid their share by the contract. Same rules as the
    // shop: W-Pay only over HTTP and webhooks. Its tables sit in this database so a backup covers them.
    const testnet =
      config.MARKET_TESTNET_HELPERS && networkName(config.STELLAR_NETWORK_PASSPHRASE) === "testnet"
        ? { horizonUrl: "https://horizon-testnet.stellar.org", friendbotUrl: "https://friendbot.stellar.org" }
        : undefined;
    app.use(
      "/market",
      createMarketplace({
        get wpayUrl() {
          return self();
        },
        wpayPublicUrl: "",
        get selfUrl() {
          return `${self()}/market`;
        },
        basePath: "/market",
        sql: db.sql,
        fallbackPlatformAddress: ctx.payerPublicKey,
        signUp: async (payoutAddress) => {
          const res = await fetch(`${self()}/api/merchants`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Orbit Market", payoutAddress }),
          });
          if (!res.ok) throw new Error(`W-Pay signup failed with ${res.status}`);
          return (await res.json()) as { apiKey: string; webhookSecret: string };
        },
        feeBps: config.MARKET_FEE_BPS,
        testnet,
        seed: Boolean(testnet),
        log: (msg, fields) => log("info", msg, fields),
      }),
    );
  }

  // Order matters: the demo webhook reads the raw body, so `system` installs the JSON parser itself.
  systemRoutes(app, ctx, snapshotter);
  merchantsRoutes(app, ctx);
  walletsRoutes(app, ctx);
  solvencyRoutes(app, ctx, opts.solvencyReader, opts.tryRuleChanges);
  invoicesRoutes(app, ctx);
  checkoutRoutes(app, ctx);
  accountsRoutes(app, ctx);
  subscriptionsRoutes(app, ctx);
  paywallRoutes(app, ctx);
  labRoutes(app, ctx);

  app.use("/api", (_req, _res) => {
    throw new ApiError(404, "NOT_FOUND", "unknown API route");
  });
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  // Hosted checkout page: one shareable link per invoice.
  app.get("/pay/:id", (_req, res) => {
    res.sendFile(path.join(publicDir, "pay.html"));
  });
  // The subscriber's page: where to pay and how long the subscription is paid for.
  // The "operator is gone" lab. The page explains itself when the lab is switched off.
  app.get("/wallets", (_req, res) => {
    res.sendFile(path.join(publicDir, "wallets.html"));
  });
  app.get("/solvency", (_req, res) => {
    res.sendFile(path.join(publicDir, "solvency.html"));
  });
  app.get("/lab", (_req, res) => {
    res.sendFile(path.join(publicDir, "lab.html"));
  });
  app.get("/subscribe/:id", (_req, res) => {
    res.sendFile(path.join(publicDir, "subscribe.html"));
  });
  // The wallet connector is served from our own origin, not a third-party CDN. @stellar/varial-sdk is
  // the renamed @stellar/freighter-api: same browser global (window.freighterApi), same calls.
  app.get("/vendor/varial-sdk.js", (_req, res) => {
    res.sendFile(path.join(publicDir, "..", "node_modules", "@stellar", "varial-sdk", "build", "index.min.js"));
  });
  app.use(express.static(publicDir));
  app.use(errorHandler);

  /** Starts the in-process watchtower if this treasury names its key; says so plainly if not. */
  const startWatchtower = (): void => {
    const watchtower = ctx.watchtower;
    if (!watchtower) return;
    void watchtower.appointed().then(
      ({ ok, current }) => {
        if (!ok) {
          log("warn", "in-process watchtower not started: the treasury names another key", {
            ours: watchtower.publicKey,
            treasuryHas: current,
          });
          return;
        }
        log("warn", "watchtower running inside the server: fine for a demo, but keep it on another machine for real money", {
          watchtower: watchtower.publicKey,
        });
        watchtower.start(config.POLL_INTERVAL_MS);
      },
      (err: unknown) =>
        log("warn", "in-process watchtower could not read the treasury", { error: err instanceof Error ? err.message : String(err) }),
    );
  };

  // Visit our own public address so that a host which sleeps idle services keeps this one up. It
  // cannot wake a service that is already asleep: .github/workflows/keep-awake.yml does that.
  let awake: NodeJS.Timeout | undefined;
  const startStayAwake = (): void => {
    const base = config.STAY_AWAKE_URL ?? process.env.RENDER_EXTERNAL_URL;
    if (!base || base === "off") return;
    const url = `${base.replace(/\/+$/, "")}/healthz`;
    log("info", "staying awake: visiting our own public address every ten minutes", { url });
    awake = setInterval(() => {
      fetch(url, { signal: AbortSignal.timeout(20_000) }).catch((err: unknown) =>
        log("warn", "stay-awake visit failed", { error: err instanceof Error ? err.message : String(err) }),
      );
    }, 10 * 60_000);
    awake.unref();
  };

  let http: Server | undefined;
  return {
    app,
    db,
    poller,
    webhooks,
    settler,
    refunder,
    start: (): Promise<number> =>
      new Promise((resolve, reject) => {
        const s = app.listen(config.PORT, config.HOST, () => {
          const addr = s.address();
          listeningOn = typeof addr === "object" && addr ? addr.port : config.PORT;
          webhooks.resumePending();
          ctx.book.resumePending();
          refunder.resumeQueued();
          refunder.startHoldTimer();
          ctx.keepalive.start();
          startWatchtower();
          startStayAwake();
          ctx.lab.start();
          ctx.book.startReporter(config.TAB_REPORT_SECONDS * 1000);
          poller.start();
          snapshotter?.start();
          resolve(typeof addr === "object" && addr ? addr.port : config.PORT);
        });
        s.once("error", reject);
        http = s;
      }),
    stop: async (): Promise<void> => {
      await poller.stop();
      refunder.stopHoldTimer();
      clearInterval(awake);
      await ctx.keepalive.stop();
      await ctx.watchtower?.stop();
      await ctx.lab.stop();
      await ctx.book.stopReporter();
      await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
      http?.closeAllConnections();
      await snapshotter?.stop();
      db.close();
    },
  };
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const config = loadConfig();
    let snapshot: { pool: pg.Pool; generation: number } | undefined;
    if (config.DATABASE_URL) {
      const pool = connectSnapshotDb(config.DATABASE_URL);
      const { generation } = await restoreSnapshot(pool, config.DB_PATH);
      snapshot = { pool, generation };
    }
    const server = createApp(config, { snapshot });
    const port = await server.start();
    log("info", "w-pay up", {
      dashboard: `http://${config.HOST === "0.0.0.0" ? "localhost" : config.HOST}:${port}`,
      treasury: config.TREASURY_CONTRACT_ID,
      rpc: config.STELLAR_RPC_URL,
      demoPayerConfigured: Boolean(config.DEMO_PAYER_SECRET),
    });
    const shutdown = () => {
      void server.stop().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
