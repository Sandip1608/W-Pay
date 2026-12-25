import type { Router } from "express";
import QRCode from "qrcode";
import { log } from "../../config";
import type { InvoiceRow } from "../../db";
import { decodeWAddress, fromStroops, StellarError, submitSacTransfer } from "../../stellar";
import { type AppContext, EXPLORER_TX } from "../context";
import { ApiError, parse } from "../errors";
import { payTestSchema } from "../schemas";

/**
 * Unauthenticated endpoints behind the hosted checkout page. The invoice id is an unguessable UUID,
 * and nothing about the merchant beyond its name is exposed.
 */
export const checkoutRoutes = (app: Router, ctx: AppContext): void => {
  const { config, db, refunder, payerPublicKey, invoiceDto } = ctx;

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
      refundedAmount: dto.refundedAmount,
      refunds: dto.refunds.map((r) => ({
        reason: r.reason,
        status: r.status,
        amount: r.amount,
        asset: r.asset,
        explorerUrl: r.explorerUrl,
      })),
      expiresAt: dto.expiresAt,
      expired: dto.expired,
      autoRefund: refunder.enabled,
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
};
