import crypto from "node:crypto";
import type { Request, Router } from "express";
import type { InvoiceRow } from "../../db";
import { fromStroops, toStroops } from "../../stellar";
import { createX402, PAYMENT_REQUIRED_HEADER, PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER, X402Error } from "../../x402";
import { type AppContext, hashKey } from "../context";
import { ApiError } from "../errors";

/**
 * Pay-per-request over HTTP 402.
 *
 * A resource that costs PAYWALL_PRICE XLM per response. No account, no API key: the first request gets
 * 402 with a fresh W... address; the client pays it and repeats the request naming the invoice.
 * Every request is its own invoice, so payment and request are tied together by the address alone.
 */
export const paywallRoutes = (app: Router, ctx: AppContext): void => {
  const EXPLORER_TX = ctx.explorerTx;
  const { config, db, poller, limit, assetCode, isExpired, paywallMerchant, termsOf, addressFor } = ctx;

  const PAYWALL_RESOURCE = "premium";
  const PAYWALL_HEADER = "X-Payment-Invoice";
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
      prepaid: {
        open: { method: "POST", url: `${origin}/api/tabs` },
        note: "making many requests? fund a tab once and skip the per-request payment",
      },
      retry: { method: "GET", url: `${origin}/api/paywall/${PAYWALL_RESOURCE}`, header: PAYWALL_HEADER, value: invoice.id },
    });
  };

  const x402 = createX402(config);
  const resourceUrl = (req: Request): string => `${req.protocol}://${req.get("host") ?? "localhost"}/api/paywall/${PAYWALL_RESOURCE}`;
  // x402 clients running in a browser must be able to read and send the payment headers.
  app.use(`/api/paywall/${PAYWALL_RESOURCE}`, (req, res, next) => {
    res.set({
      "access-control-allow-origin": "*",
      "access-control-expose-headers": `${PAYMENT_REQUIRED_HEADER}, ${PAYMENT_RESPONSE_HEADER}`,
      "access-control-allow-headers": `${PAYMENT_SIGNATURE_HEADER}, Content-Type, Authorization, ${PAYWALL_HEADER}`,
    });
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get(`/api/paywall/${PAYWALL_RESOURCE}`, async (req, res) => {
    const merchant = paywallMerchant();
    const presented = req.header(PAYWALL_HEADER) ?? (typeof req.query.invoice === "string" ? req.query.invoice : undefined);

    // Standard x402: the payment is carried by the request itself and settled before answering.
    const signature = req.header(PAYMENT_SIGNATURE_HEADER);
    if (signature !== undefined) {
      limit.check(req, res, "x402");
      if (!x402) throw new ApiError(501, "X402_NOT_AVAILABLE", "x402 is offered on Stellar testnet and mainnet only");
      try {
        const settled = await x402.settle(signature);
        res.set(
          PAYMENT_RESPONSE_HEADER,
          x402.responseHeader({ success: true, transaction: settled.transaction, network: settled.network, payer: settled.payer }),
        );
        res.json({
          resource: PAYWALL_RESOURCE,
          data: {
            latestLedger: poller.status().latestLedger,
            treasuryContractId: config.TREASURY_CONTRACT_ID,
            note: "This response was paid with a standard x402 payment (scheme exact, Stellar).",
            servedAt: new Date().toISOString(),
          },
          paidWith: {
            protocol: "x402",
            amount: fromStroops(settled.amount),
            asset: assetCode(settled.asset),
            from: settled.payer ?? null,
            txHash: settled.transaction,
            explorerUrl: `${EXPLORER_TX}${settled.transaction}`,
          },
        });
      } catch (err) {
        if (!(err instanceof X402Error)) throw err;
        const failure = {
          success: false,
          errorReason: err.reason,
          errorMessage: err.message,
          transaction: "",
          network: x402.network,
          payer: err.payer,
        };
        res.set(PAYMENT_RESPONSE_HEADER, x402.responseHeader(failure));
        if (err.status === 402) res.set(PAYMENT_REQUIRED_HEADER, x402.requiredHeader(resourceUrl(req), err.message));
        res.status(err.status).json({ code: err.reason, message: err.message });
      }
      return;
    }

    // Prepaid: a funded tab pays for the response with no transaction and no waiting.
    const authz = req.header("authorization");
    if (authz?.toLowerCase().startsWith("tab ")) {
      const price = toStroops(config.PAYWALL_PRICE);
      const charged = db.transaction(() => {
        const tab = db.getTabByTokenHash(hashKey(authz.slice(4).trim()));
        const invoice = tab ? db.getInvoice(tab.invoice_id) : undefined;
        if (!tab || !invoice) throw new ApiError(401, "UNKNOWN_TAB", "this tab token is not valid");
        if (tab.closed_at) throw new ApiError(409, "TAB_CLOSED", "this tab was closed; open a new one with POST /api/tabs");
        const balance = BigInt(invoice.received_amount) - BigInt(tab.spent);
        if (balance < price) {
          throw new ApiError(402, "PAYMENT_REQUIRED", `tab balance is too low for this request: top it up by paying its address`, {
            tabId: invoice.id,
            balance: fromStroops(balance),
            price: config.PAYWALL_PRICE,
            asset: assetCode(invoice.asset_contract_id),
            payTo: invoice.w_address,
            network: config.STELLAR_NETWORK_PASSPHRASE,
          });
        }
        db.spendTab(invoice.id, (BigInt(tab.spent) + price).toString());
        return { invoice, balance: balance - price, requests: tab.requests + 1 };
      });
      res.json({
        resource: PAYWALL_RESOURCE,
        data: {
          latestLedger: poller.status().latestLedger,
          treasuryContractId: config.TREASURY_CONTRACT_ID,
          note: "This response was paid from a prepaid tab: no transaction was needed for this request.",
          servedAt: new Date().toISOString(),
        },
        paidWith: {
          tabId: charged.invoice.id,
          amount: config.PAYWALL_PRICE,
          asset: assetCode(charged.invoice.asset_contract_id),
          balanceLeft: fromStroops(charged.balance),
          requestsServed: charged.requests,
        },
      });
      return;
    }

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

    // Each unpaid request allocates an address: cap how fast one client can ask for them.
    limit.check(req, res, "challenge");
    const id = crypto.randomUUID();
    // The address commits to the paywall merchant's payout terms, like every other address.
    const terms = termsOf(merchant, []);
    const address = addressFor(terms) ?? addressFor(terms);
    if (!address) throw new ApiError(500, "MUXED_ID_ALLOCATION_FAILED", "could not allocate an address");
    db.transaction(() => {
      db.insertInvoice({
        id,
        merchant_id: merchant.id,
        order_ref: `402:${PAYWALL_RESOURCE}`,
        asset_contract_id: config.DEMO_ASSET_CONTRACT_ID,
        expected_amount: toStroops(config.PAYWALL_PRICE).toString(),
        ...address,
        webhook_url: null,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      db.insertAccess(id, PAYWALL_RESOURCE);
    });
    const invoice = db.getInvoice(id);
    if (!invoice) throw new ApiError(500, "INTERNAL_ERROR", "payment request could not be created");
    // The same 402 also speaks x402, for clients that pay inside the request instead.
    if (x402) res.set(PAYMENT_REQUIRED_HEADER, x402.requiredHeader(resourceUrl(req)));
    throw paymentRequired(
      req,
      invoice,
      `this resource costs ${config.PAYWALL_PRICE} XLM per request: pay the address, then repeat the request with the ${PAYWALL_HEADER} header`,
    );
  });
};
