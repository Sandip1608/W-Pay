import type { Router } from "express";
import type { InvoiceRow, SubscriptionRow } from "../../db";
import { fromStroops } from "../../stellar";
import { subscriptionState } from "../../subscription";
import type { AppContext } from "../context";
import { ApiError, parse } from "../errors";
import { createSubscriptionSchema, limitSchema } from "../schemas";

/**
 * Subscriptions the subscriber pays into, instead of ones the merchant pulls from. Each subscriber
 * gets a permanent W... address; paying the price to it buys the next period. The merchant holds no
 * allowance and no card on file, and the subscriber cancels by simply not paying.
 */
export const subscriptionsRoutes = (app: Router, ctx: AppContext): void => {
  const { db, auth, invoiceDto, resolveAsset, createInvoice } = ctx;

  const stateOf = (invoice: InvoiceRow, plan: SubscriptionRow) =>
    subscriptionState(
      db.eventsForInvoices([invoice.id]).map((e) => ({ at: e.ledger_closed_at, amount: BigInt(e.amount) })),
      BigInt(plan.price),
      plan.period_seconds,
      new Date(),
    );

  /** What the subscriber may see: the plan, where to pay and where the subscription stands. */
  const publicDto = (invoice: InvoiceRow, plan: SubscriptionRow) => {
    const dto = invoiceDto(invoice);
    const state = stateOf(invoice, plan);
    const merchant = invoice.merchant_id ? db.getMerchant(invoice.merchant_id) : undefined;
    return {
      id: invoice.id,
      merchantName: merchant?.name ?? null,
      asset: dto.asset,
      assetContractId: invoice.asset_contract_id,
      payTo: invoice.w_address,
      price: fromStroops(plan.price),
      periodDays: plan.period_seconds / 86_400,
      status: state.status,
      active: state.active,
      paidThrough: state.paidThrough,
      periodsPaid: state.periodsPaid,
      credit: fromStroops(state.credit),
      dueForNextPeriod: fromStroops(state.dueForNextPeriod),
      totalPaid: dto.receivedAmount,
      managePath: `/subscribe/${invoice.id}`,
      createdAt: invoice.created_at,
    };
  };
  /** The merchant also sees its own reference for the subscriber and every payment. */
  const merchantDto = (invoice: InvoiceRow, plan: SubscriptionRow) => {
    const dto = invoiceDto(invoice);
    return { ...publicDto(invoice, plan), customerRef: invoice.order_ref, payments: dto.payments, payouts: dto.settlements };
  };

  const find = (id: string | undefined): { invoice: InvoiceRow; plan: SubscriptionRow } => {
    const invoice = id ? db.getInvoice(id) : undefined;
    const plan = invoice ? db.getSubscription(invoice.id) : undefined;
    if (!invoice || !plan) throw new ApiError(404, "SUBSCRIPTION_NOT_FOUND", "subscription not found");
    return { invoice, plan };
  };

  app.post("/api/subscriptions", async (req, res) => {
    const merchant = auth(req);
    const body = parse(createSubscriptionSchema, req.body);
    const invoice = await createInvoice(merchant.id, {
      kind: "deposit",
      orderRef: body.customerRef,
      assetContractId: resolveAsset(body.asset, body.assetContractId),
      webhookUrl: body.webhookUrl,
    });
    db.insertSubscription(invoice.id, body.price.toString(), Math.round(body.periodDays * 86_400));
    res.status(201).json(merchantDto(invoice, find(invoice.id).plan));
  });

  app.get("/api/subscriptions", (req, res) => {
    const rows = db.listSubscriptions(auth(req).id, parse(limitSchema, req.query.limit));
    res.json({ subscriptions: rows.map((r) => merchantDto(r, find(r.id).plan)) });
  });

  app.get("/api/subscriptions/:id", (req, res) => {
    const merchant = auth(req);
    const { invoice, plan } = find(req.params.id);
    // Same answer for "does not exist" and "belongs to someone else".
    if (invoice.merchant_id !== merchant.id) throw new ApiError(404, "SUBSCRIPTION_NOT_FOUND", "subscription not found");
    res.json(merchantDto(invoice, plan));
  });

  // For the subscriber's own page. CORS for /api/public is set by the checkout routes.
  app.get("/api/public/subscriptions/:id", (req, res) => {
    const { invoice, plan } = find(req.params.id);
    res.json(publicDto(invoice, plan));
  });
};
