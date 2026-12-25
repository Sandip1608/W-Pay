import express, { type Request, type Response, type Router } from "express";
import { log } from "../../config";
import { verifySignature } from "../../webhook";
import { type AppContext, EXPLORER_TX } from "../context";

/** Service metadata and the demo webhook receiver. */
export const systemRoutes = (app: Router, ctx: AppContext): void => {
  const { config, poller, settler, refunder, assets, payerPublicKey } = ctx;

  // Demo-only receiver so the dashboard can show a signed delivery without an external endpoint.
  // Verifies the HMAC over the RAW body, exactly as a real merchant endpoint should.
  app.post("/api/demo-webhook", express.raw({ type: "*/*", limit: "100kb" }), (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const ok = verifySignature(config.WEBHOOK_SECRET, raw, req.header("x-signature-256"));
    log(ok ? "info" : "warn", "demo webhook receiver", { signatureValid: ok, bytes: raw.length });
    res.status(ok ? 200 : 401).json({ ok, signatureValid: ok });
  });

  app.use(express.json({ limit: "100kb" }));

  app.get("/api/config", (_req, res) => {
    res.json({
      network: config.STELLAR_NETWORK_PASSPHRASE,
      rpcUrl: config.STELLAR_RPC_URL,
      treasuryContractId: config.TREASURY_CONTRACT_ID,
      demoAssetContractId: config.DEMO_ASSET_CONTRACT_ID,
      assets,
      demoPayer: payerPublicKey,
      settlementEnabled: settler.enabled,
      autoRefund: refunder.enabled,
      platformFeeBps: config.PLATFORM_FEE_ADDRESS ? config.PLATFORM_FEE_BPS : 0,
      paywallPrice: config.PAYWALL_PRICE,
      autoSettle: config.AUTO_SETTLE && settler.enabled,
      explorerTxBase: EXPLORER_TX,
      poller: poller.status(),
    });
  });
};
