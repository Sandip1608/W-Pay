import express, { type Request, type Response, type Router } from "express";
import { log } from "../../config";
import type { Snapshotter } from "../../snapshot";
import { verifySignature } from "../../webhook";
import type { AppContext } from "../context";

/** Service metadata and the demo webhook receiver. */
export const systemRoutes = (app: Router, ctx: AppContext, snapshot?: Snapshotter): void => {
  const EXPLORER_TX = ctx.explorerTx;
  const { config, poller, settler, refunder, webhooks, assets, payerPublicKey } = ctx;

  // Liveness for hosting platforms and uptime checks. No secrets, no database or network work.
  app.get("/healthz", (_req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      poller: poller.status(),
      ...(snapshot ? { snapshot: snapshot.status } : {}),
    });
  });

  // Demo-only receiver so the dashboard can show a signed delivery without an external endpoint.
  // Verifies the HMAC over the RAW body, exactly as a real merchant endpoint should.
  app.post("/api/demo-webhook", express.raw({ type: "*/*", limit: "100kb" }), (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // A real receiver knows its own secret. This one serves every merchant, so it reads which
    // invoice the delivery is about and checks the signature with that merchant's secret.
    let invoiceId: string | undefined;
    try {
      invoiceId = (JSON.parse(raw.toString("utf8")) as { invoice?: { id?: string } }).invoice?.id;
    } catch {
      /* not JSON: it cannot be one of ours, and the signature check below fails */
    }
    const secret = invoiceId ? webhooks.secretFor(invoiceId) : config.WEBHOOK_SECRET;
    const ok = verifySignature(secret, raw, req.header("x-signature-256"));
    log(ok ? "info" : "warn", "demo webhook receiver", { signatureValid: ok, bytes: raw.length });
    res.status(ok ? 200 : 401).json({ ok, signatureValid: ok });
  });

  app.use(express.json({ limit: "100kb" }));

  app.get("/api/config", (_req, res) => {
    res.json({
      network: config.STELLAR_NETWORK_PASSPHRASE,
      networkName: ctx.network,
      signupOpen: !config.SIGNUP_TOKEN,
      unknownHoldMinutes: config.UNKNOWN_HOLD_MINUTES,
      rpcUrl: config.STELLAR_RPC_URL,
      treasuryContractId: config.TREASURY_CONTRACT_ID,
      demoAssetContractId: config.DEMO_ASSET_CONTRACT_ID,
      assets,
      demoPayer: payerPublicKey,
      settlementEnabled: settler.enabled,
      autoRefund: refunder.enabled,
      platformFeeBps: config.PLATFORM_FEE_ADDRESS ? config.PLATFORM_FEE_BPS : 0,
      paywallPrice: config.PAYWALL_PRICE,
      demoStore: config.DEMO_STORE,
      demoLab: ctx.lab.enabled,
      autoSettle: config.AUTO_SETTLE && settler.enabled,
      explorerTxBase: EXPLORER_TX,
      poller: poller.status(),
    });
  });
};
