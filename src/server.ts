import crypto from "node:crypto";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { loadConfig, log, type Config } from "./config";
import { openDb, type EventRow, type InvoiceRow } from "./db";
import { createPoller } from "./poller";
import { StellarError, decodeWAddress, encodeWAddress, fromStroops, submitSacTransfer, toStroops } from "./stellar";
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

const createInvoiceSchema = z.object({
  orderRef: z.string().trim().min(1).max(120),
  assetContractId: z.string().refine((v) => StrKey.isValidContract(v), "must be a valid C... contract strkey"),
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

const toInvoiceDto = (row: InvoiceRow, events: EventRow[]) => ({
  id: row.id,
  orderRef: row.order_ref,
  status: row.status,
  assetContractId: row.asset_contract_id,
  expectedAmount: fromStroops(row.expected_amount),
  receivedAmount: fromStroops(row.received_amount),
  muxedId: row.muxed_id, // uint64 as a decimal string (exceeds JS safe integers)
  wAddress: row.w_address,
  webhookUrl: row.webhook_url,
  payments: events.map((e) => ({
    eventId: e.id,
    txHash: e.tx_hash,
    ledger: e.ledger,
    from: e.from_address,
    amount: fromStroops(e.amount),
    explorerUrl: `${EXPLORER_TX}${e.tx_hash}`,
  })),
  txHashes: [...new Set(events.map((e) => e.tx_hash))],
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const createApp = (config: Config) => {
  const db = openDb(config.DB_PATH);
  const webhooks = createWebhookDispatcher(db, config.WEBHOOK_SECRET);
  const poller = createPoller(db, config, webhooks);
  const payerPublicKey = config.DEMO_PAYER_SECRET ? Keypair.fromSecret(config.DEMO_PAYER_SECRET).publicKey() : null;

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
      demoPayer: payerPublicKey,
      explorerTxBase: EXPLORER_TX,
      poller: poller.status(),
    });
  });

  app.post("/api/invoices", (req, res) => {
    const body = parse(createInvoiceSchema, req.body);
    const id = crypto.randomUUID();
    // Random non-zero uint64: unguessable, and collisions are caught by the UNIQUE constraint.
    for (let attempt = 0; attempt < 5; attempt++) {
      const muxedId = crypto.randomBytes(8).readBigUInt64BE();
      if (muxedId === 0n) continue;
      try {
        db.insertInvoice({
          id,
          order_ref: body.orderRef,
          asset_contract_id: body.assetContractId,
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
      log("info", "invoice created", { invoiceId: id, orderRef: row.order_ref, muxedId: row.muxed_id, wAddress: row.w_address });
      res.status(201).json(toInvoiceDto(row, []));
      return;
    }
    throw new ApiError(500, "MUXED_ID_ALLOCATION_FAILED", "could not allocate a unique muxed id");
  });

  app.get("/api/invoices", (req, res) => {
    const rows = db.listInvoices(parse(limitSchema, req.query.limit));
    const byInvoice = new Map<string, EventRow[]>();
    for (const e of db.eventsForInvoices(rows.map((r) => r.id))) {
      if (!e.invoice_id) continue;
      byInvoice.set(e.invoice_id, [...(byInvoice.get(e.invoice_id) ?? []), e]);
    }
    res.json({ invoices: rows.map((r) => toInvoiceDto(r, byInvoice.get(r.id) ?? [])) });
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

  app.post("/api/invoices/:id/pay-test", async (req, res) => {
    if (!config.DEMO_PAYER_SECRET) {
      throw new ApiError(503, "DEMO_PAYER_NOT_CONFIGURED", "set DEMO_PAYER_SECRET (testnet only) or run `npm run setup`");
    }
    const body = parse(payTestSchema, req.body ?? {});
    const invoice = db.getInvoice(req.params.id);
    if (!invoice) throw new ApiError(404, "INVOICE_NOT_FOUND", "invoice not found");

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
    const rows = db.listDeliveries(parse(limitSchema, req.query.limit));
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

  // Every transfer the poller saw, including ones it refused to match (and why).
  app.get("/api/events", (req, res) => {
    const rows = db.listEvents(parse(limitSchema, req.query.limit));
    res.json({
      events: rows.map((e) => ({
        id: e.id,
        match: e.match,
        invoiceId: e.invoice_id,
        txHash: e.tx_hash,
        ledger: e.ledger,
        ledgerClosedAt: e.ledger_closed_at,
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
  app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public")));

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
