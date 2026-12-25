import crypto from "node:crypto";
import type { Request, Router } from "express";
import type { InvoiceRow, MerchantRow } from "../../db";
import { encodeWAddress, fromStroops, toStroops } from "../../stellar";
import { type AppContext, EXPLORER_TX, hashKey } from "../context";
import { ApiError } from "../errors";

/**
 * Pay-per-request over HTTP 402.
 *
 * A resource that costs PAYWALL_PRICE XLM per response. No account, no API key: the first request gets
 * 402 with a fresh W... address; the client pays it and repeats the request naming the invoice.
 * Every request is its own invoice, so payment and request are tied together by the address alone.
 */
export const paywallRoutes = (app: Router, ctx: AppContext): void => {
  const { config, db, poller, payerPublicKey, assetCode, isExpired } = ctx;

  const PAYWALL_RESOURCE = "premium";
  const PAYWALL_HEADER = "X-Payment-Invoice";
  const paywallMerchant = (): MerchantRow => {
    const saved = db.getState("paywall_merchant_id");
    const existing = saved ? db.getMerchant(saved) : undefined;
    if (existing) return existing;
    const payout = config.PLATFORM_FEE_ADDRESS ?? payerPublicKey;
    if (!payout)
      throw new ApiError(
        503,
        "PAYWALL_NOT_CONFIGURED",
        "the pay-per-request demo needs DEMO_PAYER_SECRET or PLATFORM_FEE_ADDRESS as its payout address",
      );
    const id = crypto.randomUUID();
    // Nobody holds this key: the paywall merchant is operated by the server itself.
    db.insertMerchant({
      id,
      name: "W-Pay pay-per-request demo",
      api_key_hash: hashKey(crypto.randomBytes(32).toString("hex")),
      payout_address: payout,
    });
    db.setState("paywall_merchant_id", id);
    const row = db.getMerchant(id);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "paywall merchant could not be created");
    return row;
  };

  const paymentRequired = (req: Request, invoice: InvoiceRow, note: string): ApiError => {
    const origin = `${req.protocol}://${req.get("host") ?? "localhost"}`;
    return new ApiError(402, "PAYMENT_REQUIRED", note, {
      invoiceId: invoice.id,
      status: invoice.status,
      amount: fromStroops(invoice.expected_amount),
      asset: assetCode(invoice.asset_contract_id),
      assetContractId: invoice.asset_contract_id,
      payTo: invoice.w_address,
      network: config.STELLAR_NETWORK_PASSPHRASE,
      expiresAt: invoice.expires_at,
      checkoutUrl: `${origin}/pay/${invoice.id}`,
      retry: { method: "GET", url: `${origin}/api/paywall/${PAYWALL_RESOURCE}`, header: PAYWALL_HEADER, value: invoice.id },
    });
  };

  app.get(`/api/paywall/${PAYWALL_RESOURCE}`, (req, res) => {
    const merchant = paywallMerchant();
    const presented = req.header(PAYWALL_HEADER) ?? (typeof req.query.invoice === "string" ? req.query.invoice : undefined);

    if (presented) {
      const invoice = db.getInvoice(presented);
      const access = invoice ? db.getAccess(invoice.id) : undefined;
      if (!invoice || invoice.merchant_id !== merchant.id || access?.resource !== PAYWALL_RESOURCE) {
        throw new ApiError(400, "UNKNOWN_PAYMENT", `${PAYWALL_HEADER} does not name a payment request issued for this resource`);
      }
      const paid = invoice.status === "PAID" || invoice.status === "OVERPAID";
      if (!paid)
        throw paymentRequired(
          req,
          invoice,
          isExpired(invoice)
            ? "this payment request expired; request again without the header for a new one"
            : "payment not seen on the network yet; pay the address, then retry",
        );
      // One payment buys one response.
      if (!db.consumeAccess(invoice.id))
        throw new ApiError(409, "PAYMENT_ALREADY_USED", "this payment was already spent on a response; request again without the header");
      const payment = db.eventsForInvoices([invoice.id])[0];
      res.json({
        resource: PAYWALL_RESOURCE,
        data: {
          latestLedger: poller.status().latestLedger,
          treasuryContractId: config.TREASURY_CONTRACT_ID,
          note: "This response was unlocked by an on-chain payment to a one-time W... address.",
          servedAt: new Date().toISOString(),
        },
        paidWith: {
          invoiceId: invoice.id,
          amount: fromStroops(invoice.received_amount),
          asset: assetCode(invoice.asset_contract_id),
          from: payment?.from_address ?? null,
          txHash: payment?.tx_hash ?? null,
          explorerUrl: payment ? `${EXPLORER_TX}${payment.tx_hash}` : null,
        },
      });
      return;
    }

    const id = crypto.randomUUID();
    const muxedId = crypto.randomBytes(8).readBigUInt64BE() || 1n;
    db.transaction(() => {
      db.insertInvoice({
        id,
        merchant_id: merchant.id,
        order_ref: `402:${PAYWALL_RESOURCE}`,
        asset_contract_id: config.DEMO_ASSET_CONTRACT_ID,
        expected_amount: toStroops(config.PAYWALL_PRICE).toString(),
        muxed_id: muxedId.toString(),
        w_address: encodeWAddress(config.TREASURY_CONTRACT_ID, muxedId),
        webhook_url: null,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      db.insertAccess(id, PAYWALL_RESOURCE);
    });
    const invoice = db.getInvoice(id);
    if (!invoice) throw new ApiError(500, "INTERNAL_ERROR", "payment request could not be created");
    throw paymentRequired(
      req,
      invoice,
      `this resource costs ${config.PAYWALL_PRICE} XLM per request: pay the address, then repeat the request with the ${PAYWALL_HEADER} header`,
    );
  });
};
