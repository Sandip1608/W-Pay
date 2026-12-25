import crypto from "node:crypto";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { loadConfig, log, type Config } from "./config";
import QRCode from "qrcode";
import { openDb, type EventRow, type InvoiceRow, type MerchantRow, type SettlementRow } from "./db";
import { createPoller } from "./poller";
import { SettlementError, createSettler, settledStroops } from "./settlement";
import { StellarError, decodeWAddress, encodeWAddress, fromStroops, isValidPayoutAddress, submitSacTransfer, toStroops } from "./stellar";
import { createWebhookDispatcher, verifySignature } from "./webhook";

const EXPLORER_TX = "https://stellar.expert/explorer/testnet/tx/";

class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

const amountSchema = z
  .union([z.string(), z.number().nonnegative().transform((n) => n.toFixed(7).replace(/\.?0+$/, ""))])
  .transform((v, ctx) => {
    try {
      const stroops = toStroops(v);
      if (stroops > 0n) return stroops;
      ctx.addIssue({ code: "custom", message: "amount must be greater than 0" });
    } catch (err) {
      ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : "invalid amount" });
    }
    return z.NEVER;
  });

const createMerchantSchema = z.object({
  name: z.string().trim().min(1).max(80),
  payoutAddress: z.string().trim().refine(isValidPayoutAddress, "must be a G... account or C... contract address"),
});

const createInvoiceSchema = z.object({
  orderRef: z.string().trim().min(1).max(120),
  // Either a known asset code ("XLM", "USDC") or any Stellar Asset Contract id.
  asset: z.string().trim().min(1).max(12).optional(),
  assetContractId: z.string().refine((v) => StrKey.isValidContract(v), "must be a valid C... contract strkey").optional(),
  expectedAmount: amountSchema,
  webhookUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional()
    .or(z.literal("").transform(() => undefined)),
});

const payTestSchema = z.object({ amount: amountSchema.optional() });
const limitSchema = z.coerce.number().int().min(1).max(200).default(50);

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "request validation failed",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  return r.data;
};

const hashKey = (apiKey: string): string => crypto.createHash("sha256").update(apiKey).digest("hex");

export const createApp = (config: Config) => {
  const db = openDb(config.DB_PATH);
  const webhooks = createWebhookDispatcher(db, config.WEBHOOK_SECRET);
  const settler = createSettler(db, config, webhooks);
  const poller = createPoller(db, config, webhooks, {
    onStatusChange: (invoiceId, status) => {
      if (config.AUTO_SETTLE && settler.enabled && (status === "PAID" || status === "OVERPAID")) settler.settleInBackground(invoiceId);
    },
  });
  const payerPublicKey = config.DEMO_PAYER_SECRET ? Keypair.fromSecret(config.DEMO_PAYER_SECRET).publicKey() : null;

  const assets = [
    { code: "XLM", contractId: config.DEMO_ASSET_CONTRACT_ID },
    ...(config.USDC_CONTRACT_ID ? [{ code: "USDC", contractId: config.USDC_CONTRACT_ID }] : []),
  ];
  const assetCode = (contractId: string): string => assets.find((a) => a.contractId === contractId)?.code ?? `${contractId.slice(0, 4)}…${contractId.slice(-4)}`;

  const toInvoiceDto = (row: InvoiceRow, events: EventRow[], settlements: SettlementRow[]) => ({
    id: row.id,
    orderRef: row.order_ref,
    status: row.status,
    asset: assetCode(row.asset_contract_id),
    assetContractId: row.asset_contract_id,
    expectedAmount: fromStroops(row.expected_amount),
    receivedAmount: fromStroops(row.received_amount),
    settledAmount: fromStroops(settledStroops(settlements.filter((s) => s.status === "SENT"))),
    unsettledAmount: fromStroops(BigInt(row.received_amount) - settledStroops(settlements)),
    muxedId: row.muxed_id, // uint64 as a decimal string (exceeds JS safe integers)
    wAddress: row.w_address,
    checkoutPath: `/pay/${row.id}`,
    webhookUrl: row.webhook_url,
    payments: events.map((e) => ({
      eventId: e.id,
      txHash: e.tx_hash,
      ledger: e.ledger,
      from: e.from_address,
      amount: fromStroops(e.amount),
      explorerUrl: `${EXPLORER_TX}${e.tx_hash}`,
    })),
    settlements: settlements.map((s) => ({
      id: s.id,
      status: s.status,
      amount: fromStroops(s.amount),
      to: s.to_address,
      txHash: s.tx_hash,
      error: s.error,
      explorerUrl: s.tx_hash ? `${EXPLORER_TX}${s.tx_hash}` : null,
      createdAt: s.created_at,
    })),
    txHashes: [...new Set(events.map((e) => e.tx_hash))],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const invoiceDtos = (rows: InvoiceRow[]) => {
    const ids = rows.map((r) => r.id);
    const group = <T extends { invoice_id: string | null }>(items: T[]): Map<string, T[]> => {
      const m = new Map<string, T[]>();
      for (const it of items) if (it.invoice_id) m.set(it.invoice_id, [...(m.get(it.invoice_id) ?? []), it]);
      return m;
    };
    const ev = group(db.eventsForInvoices(ids));
    const st = group(db.settlementsForInvoices(ids));
    return rows.map((r) => toInvoiceDto(r, ev.get(r.id) ?? [], st.get(r.id) ?? []));
  };
  const invoiceDto = (row: InvoiceRow) => {
    const [dto] = invoiceDtos([row]);
    if (!dto) throw new ApiError(500, "INTERNAL_ERROR", "invoice could not be rendered");
    return dto;
  };

  const toMerchantDto = (m: MerchantRow) => ({ id: m.id, name: m.name, payoutAddress: m.payout_address, createdAt: m.created_at });

  /** Merchant behind `Authorization: Bearer <api key>` (or `X-API-Key`). */
  const auth = (req: Request): MerchantRow => {
    const header = req.header("authorization");
    const key = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : req.header("x-api-key");
    const merchant = key ? db.getMerchantByKeyHash(hashKey(key)) : undefined;
    if (!merchant) throw new ApiError(401, "UNAUTHORIZED", "missing or invalid API key (send `Authorization: Bearer <key>`)");
    return merchant;
  };
  const ownInvoice = (merchant: MerchantRow, id: string | undefined): InvoiceRow => {
    const invoice = id ? db.getInvoice(id) : undefined;
    // Same answer for "does not exist" and "belongs to someone else".
    if (!invoice || invoice.merchant_id !== merchant.id) throw new ApiError(404, "INVOICE_NOT_FOUND", "invoice not found");
    return invoice;
  };

  const app = express();
  app.disable("x-powered-by");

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
      autoSettle: config.AUTO_SETTLE && settler.enabled,
      explorerTxBase: EXPLORER_TX,
      poller: poller.status(),
    });
  });

  /* ── merchants ── */

  // Open signup: fine for a testnet demo, gate it in production. The API key is returned once.
  app.post("/api/merchants", (req, res) => {
    const body = parse(createMerchantSchema, req.body);
    const id = crypto.randomUUID();
    const apiKey = `wpay_${crypto.randomBytes(24).toString("base64url")}`;
    db.insertMerchant({ id, name: body.name, api_key_hash: hashKey(apiKey), payout_address: body.payoutAddress });
    const row = db.getMerchant(id);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "merchant could not be created");
    log("info", "merchant created", { merchantId: id, name: row.name });
    res.status(201).json({ ...toMerchantDto(row), apiKey });
  });

  app.get("/api/merchants/me", (req, res) => {
    res.json(toMerchantDto(auth(req)));
  });

  /* ── invoices (merchant API key required) ── */

  app.post("/api/invoices", (req, res) => {
    const merchant = auth(req);
    const body = parse(createInvoiceSchema, req.body);
    const byCode = body.asset ? assets.find((a) => a.code === body.asset?.toUpperCase())?.contractId : undefined;
    if (body.asset && !byCode) {
      throw new ApiError(400, "UNKNOWN_ASSET", `unknown asset code "${body.asset}" (known: ${assets.map((a) => a.code).join(", ")}); or pass assetContractId`);
    }
    const assetContractId = body.assetContractId ?? byCode;
    if (!assetContractId) throw new ApiError(400, "VALIDATION_ERROR", "pass `asset` (code) or `assetContractId`");

    const id = crypto.randomUUID();
    // Random non-zero uint64: unguessable, and collisions are caught by the UNIQUE constraint.
    for (let attempt = 0; attempt < 5; attempt++) {
      const muxedId = crypto.randomBytes(8).readBigUInt64BE();
      if (muxedId === 0n) continue;
      try {
        db.insertInvoice({
          id,
          merchant_id: merchant.id,
          order_ref: body.orderRef,
          asset_contract_id: assetContractId,
          expected_amount: body.expectedAmount.toString(),
          muxed_id: muxedId.toString(),
          w_address: encodeWAddress(config.TREASURY_CONTRACT_ID, muxedId),
          webhook_url: body.webhookUrl ?? null,
        });
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "SQLITE_CONSTRAINT_UNIQUE") continue;
        throw err;
      }
      const row = db.getInvoice(id);
      if (!row) break;
      log("info", "invoice created", { invoiceId: id, merchantId: merchant.id, orderRef: row.order_ref, muxedId: row.muxed_id, wAddress: row.w_address });
      res.status(201).json(invoiceDto(row));
      return;
    }
    throw new ApiError(500, "MUXED_ID_ALLOCATION_FAILED", "could not allocate a unique muxed id");
  });

  app.get("/api/invoices", (req, res) => {
    const merchant = auth(req);
    res.json({ invoices: invoiceDtos(db.listInvoices(merchant.id, parse(limitSchema, req.query.limit))) });
  });

  app.get("/api/invoices/:id", (req, res) => {
    res.json(invoiceDto(ownInvoice(auth(req), req.params.id)));
  });

  // Pay out everything received and not yet settled, from the treasury to the merchant.
  app.post("/api/invoices/:id/settle", async (req, res) => {
    const invoice = ownInvoice(auth(req), req.params.id);
    try {
      const s = await settler.settle(invoice.id);
      res.json({ id: s.id, status: s.status, amount: fromStroops(s.amount), to: s.to_address, txHash: s.tx_hash, explorerUrl: s.tx_hash ? `${EXPLORER_TX}${s.tx_hash}` : null });
    } catch (err) {
      if (err instanceof SettlementError) {
        const status = err.code === "NOTHING_TO_SETTLE" ? 409 : err.code === "TREASURY_ADMIN_NOT_CONFIGURED" ? 503 : 502;
        throw new ApiError(status, err.code, err.message, err.details);
      }
      throw err;
    }
  });

  /* ── public checkout (the invoice id is an unguessable UUID; no merchant data beyond the name) ── */

  const publicInvoice = (id: string | undefined): InvoiceRow => {
    const invoice = id ? db.getInvoice(id) : undefined;
    if (!invoice) throw new ApiError(404, "INVOICE_NOT_FOUND", "invoice not found");
    return invoice;
  };

  app.get("/api/public/invoices/:id", (req, res) => {
    const invoice = publicInvoice(req.params.id);
    const dto = invoiceDto(invoice);
    const merchant = invoice.merchant_id ? db.getMerchant(invoice.merchant_id) : undefined;
    const remaining = BigInt(invoice.expected_amount) - BigInt(invoice.received_amount);
    res.json({
      id: dto.id,
      merchantName: merchant?.name ?? null,
      orderRef: dto.orderRef,
      status: dto.status,
      asset: dto.asset,
      assetContractId: dto.assetContractId,
      expectedAmount: dto.expectedAmount,
      receivedAmount: dto.receivedAmount,
      remainingAmount: fromStroops(remaining > 0n ? remaining : 0n),
      wAddress: dto.wAddress,
      payments: dto.payments,
      testPayAvailable: payerPublicKey !== null,
      explorerTxBase: EXPLORER_TX,
    });
  });

  app.get("/api/public/invoices/:id/qr.svg", async (req, res) => {
    const invoice = publicInvoice(req.params.id);
    const svg = await QRCode.toString(invoice.w_address, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    res.type("image/svg+xml").set("cache-control", "public, max-age=86400").send(svg);
  });

  app.get("/api/decode/:wAddress", (req, res) => {
    try {
      const { contractId, muxedId } = decodeWAddress(req.params.wAddress);
      res.json({
        valid: true,
        wAddress: req.params.wAddress,
        contractId,
        muxedId: muxedId.toString(),
        isTreasury: contractId === config.TREASURY_CONTRACT_ID,
      });
    } catch (err) {
      if (err instanceof StellarError) throw new ApiError(400, err.code, err.message);
      throw err;
    }
  });

  // Demo-only and unauthenticated on purpose: lets a judge pay from the checkout page with the testnet demo key.
  app.post("/api/invoices/:id/pay-test", async (req, res) => {
    if (!config.DEMO_PAYER_SECRET) {
      throw new ApiError(503, "DEMO_PAYER_NOT_CONFIGURED", "set DEMO_PAYER_SECRET (testnet only) or run `npm run setup`");
    }
    const body = parse(payTestSchema, req.body ?? {});
    const invoice = publicInvoice(req.params.id);

    const remaining = BigInt(invoice.expected_amount) - BigInt(invoice.received_amount);
    const stroops = body.amount ?? remaining;
    if (stroops <= 0n) throw new ApiError(409, "ALREADY_PAID", "invoice is fully paid; pass an explicit amount to overpay");

    try {
      const tx = await submitSacTransfer({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        payerSecret: config.DEMO_PAYER_SECRET,
        assetContractId: invoice.asset_contract_id,
        toWAddress: invoice.w_address,
        stroops,
      });
      log("info", "test payment submitted", { invoiceId: invoice.id, ...tx });
      // The invoice is NOT touched here: it only changes when the poller sees the on-chain event.
      res.json({ ...tx, amount: fromStroops(stroops), to: invoice.w_address, explorerUrl: `${EXPLORER_TX}${tx.txHash}` });
    } catch (err) {
      if (err instanceof StellarError) throw new ApiError(502, err.code, err.message, err.details);
      throw err;
    }
  });

  app.get("/api/deliveries", (req, res) => {
    const rows = db.listDeliveriesForMerchant(auth(req).id, parse(limitSchema, req.query.limit));
    res.json({
      deliveries: rows.map((d) => ({
        id: d.id,
        invoiceId: d.invoice_id,
        url: d.url,
        status: d.status,
        attempts: d.attempts,
        statusCode: d.status_code,
        error: d.error,
        signature: d.signature,
        payload: JSON.parse(d.payload) as unknown,
        createdAt: d.created_at,
        updatedAt: d.updated_at,
      })),
    });
  });

  // Payments to this merchant's invoices, plus transfers the poller refused to credit to anyone (and why).
  app.get("/api/events", (req, res) => {
    const rows = db.listEventsForMerchant(auth(req).id, parse(limitSchema, req.query.limit));
    res.json({
      events: rows.map((e) => ({
        id: e.id,
        match: e.match,
        invoiceId: e.invoice_id,
        txHash: e.tx_hash,
        ledger: e.ledger,
        ledgerClosedAt: e.ledger_closed_at,
        asset: assetCode(e.asset_contract_id),
        assetContractId: e.asset_contract_id,
        from: e.from_address,
        amount: fromStroops(e.amount),
        toMuxedId: e.to_muxed_id,
      })),
    });
  });

  app.use("/api", (_req, _res) => {
    throw new ApiError(404, "NOT_FOUND", "unknown API route");
  });
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
  // Hosted checkout page: one shareable link per invoice.
  app.get("/pay/:id", (_req, res) => {
    res.sendFile(path.join(publicDir, "pay.html"));
  });
  app.use(express.static(publicDir));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({ code: err.code, message: err.message, details: err.details ?? null });
      return;
    }
    if (err instanceof SyntaxError || (err instanceof Error && "type" in err && err.type === "entity.too.large")) {
      res.status(400).json({ code: "BAD_REQUEST", message: "malformed or oversized request body", details: null });
      return;
    }
    log("error", "unhandled request error", { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    res.status(500).json({ code: "INTERNAL_ERROR", message: "internal server error", details: null });
  });

  let http: Server | undefined;
  return {
    app,
    db,
    poller,
    webhooks,
    settler,
    start: (): Promise<number> =>
      new Promise((resolve, reject) => {
        const s = app.listen(config.PORT, config.HOST, () => {
          const addr = s.address();
          webhooks.resumePending();
          poller.start();
          resolve(typeof addr === "object" && addr ? addr.port : config.PORT);
        });
        s.once("error", reject);
        http = s;
      }),
    stop: async (): Promise<void> => {
      await poller.stop();
      await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
      http?.closeAllConnections();
      db.close();
    },
  };
};

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const config = loadConfig();
    const server = createApp(config);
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
