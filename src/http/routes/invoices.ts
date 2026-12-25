import type { Router } from "express";
import { SettlementError } from "../../settlement";
import { fromStroops } from "../../stellar";
import { type AppContext, EXPLORER_TX } from "../context";
import { ApiError, parse } from "../errors";
import { createInvoiceSchema, limitSchema } from "../schemas";

/** Merchant-scoped endpoints: every one resolves the merchant from its API key first. */
export const invoicesRoutes = (app: Router, ctx: AppContext): void => {
  const { config, db, settler, assetCode, auth, ownInvoice, invoiceDto, invoiceDtos, toRefundDto, resolveAsset, createInvoice } = ctx;

  app.post("/api/invoices", async (req, res) => {
    const merchant = auth(req);
    const body = parse(createInvoiceSchema, req.body);
    const assetContractId = resolveAsset(body.asset, body.assetContractId);
    const feeBps = config.PLATFORM_FEE_ADDRESS ? config.PLATFORM_FEE_BPS : 0;
    if ((body.splits ?? []).reduce((sum, sp) => sum + sp.bps, 0) + feeBps > 10_000) {
      throw new ApiError(400, "INVALID_SPLITS", `splits plus the ${feeBps} bps platform fee add up to more than 100%`);
    }

    if ((body.expectedAmount === undefined) === (body.fiatAmount === undefined)) {
      throw new ApiError(400, "VALIDATION_ERROR", "pass exactly one of `expectedAmount` or `fiatAmount` (+ `fiatCurrency`)");
    }
    const row = await createInvoice(merchant.id, {
      orderRef: body.orderRef,
      assetContractId,
      expected: body.expectedAmount,
      fiatAmount: body.fiatAmount,
      fiatCurrency: body.fiatCurrency,
      webhookUrl: body.webhookUrl,
      expiresInMinutes: body.expiresInMinutes,
      splits: body.splits,
    });
    res.status(201).json(invoiceDto(row));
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
      res.json({
        id: s.id,
        status: s.status,
        amount: fromStroops(s.amount),
        to: s.to_address,
        txHash: s.tx_hash,
        explorerUrl: s.tx_hash ? `${EXPLORER_TX}${s.tx_hash}` : null,
      });
    } catch (err) {
      if (err instanceof SettlementError) {
        const status = err.code === "NOTHING_TO_SETTLE" ? 409 : err.code === "TREASURY_ADMIN_NOT_CONFIGURED" ? 503 : 502;
        throw new ApiError(status, err.code, err.message, err.details);
      }
      throw err;
    }
  });

  // Refunds on this merchant's invoices, plus refunds of deposits that matched no invoice at all.
  // Accounting export: one row per invoice, amounts in asset units. Opens in any spreadsheet.
  app.get("/api/export/invoices.csv", (req, res) => {
    const rows = invoiceDtos(db.listInvoices(auth(req).id, 200));
    const cell = (v: unknown): string => {
      const text = v === null || v === undefined ? "" : String(v);
      // Quote where needed, and neutralise values a spreadsheet would run as a formula.
      const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    };
    const header = [
      "invoice_id",
      "order_ref",
      "created_at",
      "status",
      "asset",
      "expected",
      "received",
      "refunded",
      "paid_out",
      "unsettled",
      "fiat_amount",
      "fiat_currency",
      "fiat_rate",
      "payer",
      "payment_tx",
      "payout_tx",
      "w_address",
    ];
    const lines = rows.map((i) =>
      [
        i.id,
        i.orderRef,
        i.createdAt,
        i.expired ? "EXPIRED" : i.status,
        i.asset,
        i.expectedAmount,
        i.receivedAmount,
        i.refundedAmount,
        i.settledAmount,
        i.unsettledAmount,
        i.fiat?.amount,
        i.fiat?.currency,
        i.fiat?.rate,
        i.payments[0]?.from,
        i.payments.map((p) => p.txHash).join(" "),
        i.settlements
          .map((s) => s.txHash)
          .filter(Boolean)
          .join(" "),
        i.wAddress,
      ]
        .map(cell)
        .join(","),
    );
    res
      .type("text/csv")
      .set("content-disposition", 'attachment; filename="w-pay-invoices.csv"')
      .send(`${[header.join(","), ...lines].join("\r\n")}\r\n`);
  });

  app.get("/api/refunds", (req, res) => {
    res.json({ refunds: db.listRefundsForMerchant(auth(req).id, parse(limitSchema, req.query.limit)).map(toRefundDto) });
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
};
