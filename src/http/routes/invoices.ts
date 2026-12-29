import type { Router } from "express";
import { FROM_INVOICE, invoiceRefundStroops } from "../../refund";
import { SettlementError, settledStroops } from "../../settlement";
import { fromStroops } from "../../stellar";
import type { AppContext } from "../context";
import { ApiError, parse } from "../errors";
import { createInvoiceSchema, limitSchema, refundSchema } from "../schemas";

/** Merchant-scoped endpoints: every one resolves the merchant from its API key first. */
export const invoicesRoutes = (app: Router, ctx: AppContext): void => {
  const EXPLORER_TX = ctx.explorerTx;
  const { config, db, settler, refunder, assetCode, auth, ownInvoice, invoiceDto, invoiceDtos, toRefundDto, resolveAsset, createInvoice } =
    ctx;

  app.post("/api/invoices", async (req, res) => {
    const merchant = auth(req);
    const body = parse(createInvoiceSchema, req.body);
    const assetContractId = resolveAsset(body.asset, body.assetContractId);
    const feeBps = config.PLATFORM_FEE_ADDRESS ? config.PLATFORM_FEE_BPS : 0;
    if ((body.splits ?? []).reduce((sum, sp) => sum + sp.bps, 0) + feeBps > 10_000) {
      throw new ApiError(
        400,
        "INVALID_SPLITS",
        feeBps
          ? `the shares add up to more than 100% once the ${feeBps / 100}% platform fee is included`
          : "the shares add up to more than 100%",
      );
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
      derived: body.derived,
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
        // Who received what, when the payout was split (merchant, partners, platform fee).
        breakdown: s.breakdown
          ? (JSON.parse(s.breakdown) as { to: string; amount: string; label?: string }[]).map((l) => ({
              to: l.to,
              amount: fromStroops(BigInt(l.amount)),
              label: l.label ?? null,
            }))
          : [],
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
  // Send money back to the customer: all of it or part, as long as it has not been paid out.
  app.post("/api/invoices/:id/refund", (req, res) => {
    const invoice = ownInvoice(auth(req), req.params.id);
    const body = parse(refundSchema, req.body ?? {});
    if (invoice.kind === "tab") throw new ApiError(400, "NOT_REFUNDABLE", "a tab is refunded by closing it");
    // Work out what can go back and reserve it in one step, so a payout cannot take it meanwhile.
    const refundId = db.transaction((): number | undefined => {
      const fresh = db.getInvoice(invoice.id) ?? invoice;
      const events = db.eventsForInvoices([invoice.id]);
      const refunds = db.refundsForInvoices([invoice.id]);
      const to = body.to ?? events.at(-1)?.from_address;
      if (!to) throw new ApiError(409, "NOTHING_TO_REFUND", "this invoice has received no payment");
      const paid = events.filter((e) => e.from_address === to).reduce((sum, e) => sum + BigInt(e.amount), 0n);
      const returned = refunds
        .filter((r) => r.to_address === to && r.status !== "FAILED" && FROM_INVOICE.includes(r.reason))
        .reduce((sum, r) => sum + BigInt(r.amount), 0n);
      const unsettled =
        BigInt(fresh.received_amount) - invoiceRefundStroops(refunds) - settledStroops(db.settlementsForInvoices([invoice.id]));
      const byPayer = paid - returned;
      const max = unsettled < byPayer ? unsettled : byPayer;
      if (paid === 0n) throw new ApiError(400, "NOT_A_PAYER", "that address did not pay this invoice");
      if (max <= 0n) throw new ApiError(409, "NOTHING_TO_REFUND", "nothing is left to refund: it was already paid out or refunded");
      const amount = body.amount ?? max;
      if (amount > max) {
        throw new ApiError(409, "EXCEEDS_REFUNDABLE", `at most ${fromStroops(max)} can be refunded to that address`, {
          refundable: fromStroops(max),
        });
      }
      return db.insertRefund({
        event_id: null,
        invoice_id: invoice.id,
        reason: "MERCHANT",
        asset_contract_id: invoice.asset_contract_id,
        to_address: to,
        amount: amount.toString(),
      });
    });
    const row = refundId === undefined ? undefined : db.getRefund(refundId);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "refund could not be queued");
    refunder.dispatch(row.id);
    // Accepted: the transfer is submitted in the background and reported by the invoice.refunded webhook.
    res.status(202).json(toRefundDto(row));
  });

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
