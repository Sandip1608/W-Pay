import crypto from "node:crypto";
import type { Request, Router } from "express";
import type { InvoiceRow, PaymentLinkRow, TabRow } from "../../db";
import { fromStroops } from "../../stellar";
import { type AppContext, hashKey } from "../context";
import { ApiError, parse } from "../errors";
import { createDepositAddressSchema, createLinkSchema, limitSchema } from "../schemas";

/**
 * The three things a W... address can be besides a one-off invoice:
 *  - a customer's permanent deposit address (exchanges, wallets, marketplaces);
 *  - a reusable payment link, which mints a fresh invoice per visitor;
 *  - a prepaid tab that pay-per-request calls draw down.
 */
type InvoiceDto = ReturnType<AppContext["invoiceDto"]>;

export const accountsRoutes = (app: Router, ctx: AppContext): void => {
  const { config, db, refunder, settler, limit, assetCode, auth, invoiceDto, invoiceDtos, resolveAsset, createInvoice, paywallMerchant } =
    ctx;

  /* ───────────── customer deposit addresses ───────────── */

  app.post("/api/deposit-addresses", async (req, res) => {
    const merchant = auth(req);
    const body = parse(createDepositAddressSchema, req.body);
    const row = await createInvoice(merchant.id, {
      kind: "deposit",
      orderRef: body.customerRef,
      assetContractId: resolveAsset(body.asset, body.assetContractId),
      webhookUrl: body.webhookUrl,
      derived: body.derived,
    });
    res.status(201).json(depositDto(row));
  });

  /** A deposit address is an invoice row without the invoice-only fields. */
  const toDeposit = ({
    orderRef,
    expectedAmount: _e,
    status: _s,
    expired: _x,
    expiresAt: _a,
    fiat: _f,
    splits: _p,
    ...rest
  }: InvoiceDto) => ({
    ...rest,
    customerRef: orderRef,
    depositCount: rest.payments.length,
  });
  const depositDto = (row: InvoiceRow) => toDeposit(invoiceDto(row));

  app.get("/api/deposit-addresses", (req, res) => {
    const rows = db.listByKind(auth(req).id, "deposit", parse(limitSchema, req.query.limit));
    res.json({ depositAddresses: invoiceDtos(rows).map(toDeposit) });
  });

  /* ───────────── payment links ───────────── */

  const linkDto = (req: Request, l: PaymentLinkRow) => ({
    id: l.id,
    title: l.title,
    url: `${req.protocol}://${req.get("host") ?? "localhost"}/l/${l.id}`,
    asset: assetCode(l.asset_contract_id),
    amount: l.amount ? fromStroops(l.amount) : null,
    fiat: l.fiat_amount ? { amount: l.fiat_amount, currency: l.fiat_currency } : null,
    active: l.active === 1,
    uses: l.uses,
    createdAt: l.created_at,
  });

  app.post("/api/payment-links", (req, res) => {
    const merchant = auth(req);
    const body = parse(createLinkSchema, req.body);
    if ((body.amount === undefined) === (body.fiatAmount === undefined)) {
      throw new ApiError(400, "VALIDATION_ERROR", "pass exactly one of `amount` or `fiatAmount` (+ `fiatCurrency`)");
    }
    const id = crypto.randomBytes(9).toString("base64url");
    db.insertLink({
      id,
      merchant_id: merchant.id,
      title: body.title,
      asset_contract_id: resolveAsset(body.asset, body.assetContractId),
      amount: body.amount?.toString() ?? null,
      fiat_amount: body.fiatAmount?.trim() ?? null,
      fiat_currency: body.fiatAmount === undefined ? null : (body.fiatCurrency ?? "USD"),
      webhook_url: body.webhookUrl ?? null,
    });
    const row = db.getLink(id);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "payment link could not be created");
    res.status(201).json(linkDto(req, row));
  });

  app.get("/api/payment-links", (req, res) => {
    res.json({ paymentLinks: db.listLinks(auth(req).id).map((l) => linkDto(req, l)) });
  });

  app.delete("/api/payment-links/:id", (req, res) => {
    if (!db.deactivateLink(req.params.id, auth(req).id)) throw new ApiError(404, "LINK_NOT_FOUND", "payment link not found");
    res.status(204).end();
  });

  // Opening the link creates that visitor's own invoice and sends them to its checkout.
  app.get("/l/:id", async (req, res) => {
    limit.check(req, res, "link");
    const link = db.getLink(req.params.id);
    if (!link?.active) throw new ApiError(404, "LINK_NOT_FOUND", "this payment link does not exist or was switched off");
    const invoice = await createInvoice(link.merchant_id, {
      orderRef: `${link.title} #${link.uses + 1}`,
      assetContractId: link.asset_contract_id,
      expected: link.amount ? BigInt(link.amount) : undefined,
      fiatAmount: link.fiat_amount ?? undefined,
      fiatCurrency: (link.fiat_currency as "USD" | "EUR" | null) ?? undefined,
      webhookUrl: link.webhook_url,
      // An abandoned visit should not leave an address open for ever.
      expiresInMinutes: link.fiat_amount ? undefined : 60,
    });
    db.useLink(link.id);
    res.redirect(303, `/pay/${invoice.id}`);
  });

  /* ───────────── prepaid tabs ─────────────
   * Paying per request on-chain costs a transaction and a few seconds every time. A tab is funded
   * once, at its own W... address, and each request after that is a local debit. Whatever is left
   * when the tab is closed is sent back on-chain. */

  const tabFor = (req: Request): { tab: TabRow; invoice: InvoiceRow } => {
    const header = req.header("authorization");
    const token = header?.toLowerCase().startsWith("tab ") ? header.slice(4).trim() : undefined;
    const tab = token ? db.getTabByTokenHash(hashKey(token)) : undefined;
    const invoice = tab ? db.getInvoice(tab.invoice_id) : undefined;
    // Same answer whether the tab does not exist or the token is for another one.
    if (!tab || !invoice || invoice.id !== req.params.id)
      throw new ApiError(404, "TAB_NOT_FOUND", "tab not found (send `Authorization: Tab <token>`)");
    return { tab, invoice };
  };

  const tabDto = (tab: TabRow, invoice: InvoiceRow) => {
    const dto = invoiceDto(invoice);
    const refund = dto.refunds.find((r) => r.reason === "TAB_CLOSED");
    const closed = tab.closed_at !== null;
    return {
      id: invoice.id,
      payTo: invoice.w_address,
      asset: dto.asset,
      assetContractId: invoice.asset_contract_id,
      pricePerRequest: config.PAYWALL_PRICE,
      deposited: dto.receivedAmount,
      spent: fromStroops(tab.spent),
      balance: closed ? "0" : fromStroops(BigInt(invoice.received_amount) - BigInt(tab.spent)),
      requests: tab.requests,
      refundAddress: tab.refund_address,
      closed,
      closedAt: tab.closed_at,
      refund: refund
        ? { status: refund.status, amount: refund.amount, to: refund.to, txHash: refund.txHash, explorerUrl: refund.explorerUrl }
        : null,
      deposits: dto.payments,
    };
  };

  app.post("/api/tabs", async (req, res) => {
    limit.check(req, res, "tab");
    const invoice = await createInvoice(paywallMerchant().id, {
      kind: "tab",
      orderRef: "prepaid tab",
      assetContractId: config.DEMO_ASSET_CONTRACT_ID,
    });
    const token = `wtab_${crypto.randomBytes(24).toString("base64url")}`;
    db.insertTab(invoice.id, hashKey(token), null);
    const tab = db.getTab(invoice.id);
    if (!tab) throw new ApiError(500, "INTERNAL_ERROR", "tab could not be created");
    // The token is shown once; only its hash is kept.
    res.status(201).json({ ...tabDto(tab, invoice), token, network: config.STELLAR_NETWORK_PASSPHRASE });
  });

  app.get("/api/tabs/:id", (req, res) => {
    const { tab, invoice } = tabFor(req);
    res.json(tabDto(tab, invoice));
  });

  app.post("/api/tabs/:id/close", (req, res) => {
    const { invoice } = tabFor(req);
    // Closing and queuing the refund are one step, so no request can spend what is being returned.
    const refundId = db.transaction((): number | undefined => {
      if (!db.closeTab(invoice.id)) throw new ApiError(409, "TAB_CLOSED", "this tab is already closed");
      const tab = db.getTab(invoice.id);
      const fresh = db.getInvoice(invoice.id);
      const firstDeposit = db.eventsForInvoices([invoice.id])[0];
      if (!tab || !fresh || !firstDeposit) return undefined; // never funded: nothing to return
      if (!tab.refund_address) return undefined;
      // The contract returns money only to an address that paid, and never more than it paid.
      const funded = db
        .eventsForInvoices([invoice.id])
        .filter((e) => e.from_address === tab.refund_address)
        .reduce((sum, e) => sum + BigInt(e.amount), 0n);
      const unspent = BigInt(fresh.received_amount) - BigInt(tab.spent);
      const left = unspent < funded ? unspent : funded;
      if (left <= 0n) return undefined;
      // A tab's deposits never get automatic refunds, so its first deposit event is free to carry this one.
      return db.insertRefund({
        event_id: firstDeposit.id,
        invoice_id: invoice.id,
        reason: "TAB_CLOSED",
        asset_contract_id: invoice.asset_contract_id,
        to_address: tab.refund_address,
        amount: left.toString(),
      });
    });
    if (refundId !== undefined) refunder.dispatch(refundId);
    // What was spent is the service's income: pay it out like any other invoice.
    if (settler.enabled) settler.settleInBackground(invoice.id);
    const tab = db.getTab(invoice.id);
    const fresh = db.getInvoice(invoice.id);
    if (!tab || !fresh) throw new ApiError(500, "INTERNAL_ERROR", "tab disappeared");
    res.json(tabDto(tab, fresh));
  });
};
