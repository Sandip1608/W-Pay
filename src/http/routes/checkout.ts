import type { Router } from "express";
import QRCode from "qrcode";
import { log } from "../../config";
import type { InvoiceRow } from "../../db";
import {
  buildSacTransferXdr,
  decodeWAddress,
  fromStroops,
  inspectTransferXdr,
  owedToRecipients,
  readTreasuryInvoice,
  readTreasurySafety,
  StellarError,
  submitSacTransfer,
  submitSignedXdr,
} from "../../stellar";
import type { AppContext } from "../context";
import { ApiError, parse } from "../errors";
import { buildPaymentSchema, payTestSchema, submitPaymentSchema } from "../schemas";

/**
 * Unauthenticated endpoints behind the hosted checkout page. The invoice id is an unguessable UUID,
 * and nothing about the merchant beyond its name is exposed.
 */
export const checkoutRoutes = (app: Router, ctx: AppContext): void => {
  const EXPLORER_TX = ctx.explorerTx;
  const { config, db, refunder, limit, payerPublicKey, invoiceDto, isExpired } = ctx;

  const publicInvoice = (id: string | undefined): InvoiceRow => {
    const invoice = id ? db.getInvoice(id) : undefined;
    if (!invoice) throw new ApiError(404, "INVOICE_NOT_FOUND", "invoice not found");
    return invoice;
  };

  // The embeddable button reads invoice status from the merchant's own site, so these read-only
  // views are open to other origins. Nothing here needs or accepts credentials.
  app.use("/api/public", (req, res, next) => {
    if (req.method === "GET") res.set("access-control-allow-origin", "*");
    next();
  });

  app.get("/api/public/invoices/:id", (req, res) => {
    const invoice = publicInvoice(req.params.id);
    const dto = invoiceDto(invoice);
    const merchant = invoice.merchant_id ? db.getMerchant(invoice.merchant_id) : undefined;
    const remaining = BigInt(invoice.expected_amount) - BigInt(invoice.received_amount);
    res.json({
      id: dto.id,
      kind: dto.kind,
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
      fiat: dto.fiat,
      expiresAt: dto.expiresAt,
      expired: dto.expired,
      autoRefund: refunder.enabled,
      wAddress: dto.wAddress,
      payments: dto.payments,
      testPayAvailable: payerPublicKey !== null,
      explorerTxBase: EXPLORER_TX,
      network: ctx.network,
    });
  });

  // The treasury contract's own record of this invoice, read straight from the chain: who it will
  // pay and in what shares, and how much it has credited, paid out and refunded. Anyone can check it.
  app.get("/api/public/invoices/:id/onchain", async (req, res) => {
    const invoice = publicInvoice(req.params.id);
    try {
      const net = {
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        treasuryContractId: config.TREASURY_CONTRACT_ID,
      };
      const [record, safety] = await Promise.all([readTreasuryInvoice({ ...net, muxedId: invoice.muxed_id }), readTreasurySafety(net)]);
      res.json({
        treasuryContractId: config.TREASURY_CONTRACT_ID,
        muxedId: invoice.muxed_id,
        recorded: record !== undefined,
        ...(record
          ? {
              assetContractId: record.token,
              recipients: record.recipients.map((r) => ({ to: r.to, percent: r.bps / 100 })),
              credited: fromStroops(record.credited),
              paidOut: fromStroops(record.paidOut),
              refunded: fromStroops(record.refunded),
              locked: fromStroops(record.credited - record.paidOut - record.refunded),
              // If the operator goes silent: this much the recipients can collect themselves,
              // and the rest of what is locked goes back to whoever paid it.
              owedToRecipients: fromStroops(owedToRecipients(record)),
              owedToPayers: fromStroops(record.credited - record.paidOut - record.refunded - owedToRecipients(record)),
            }
          : {}),
        // The payers' way out if this service disappears: after this much silence from the
        // operator, each payer can call the contract's `reclaim` with their own key.
        payerReclaim: safety
          ? {
              operatorLastSeen: safety.lastSeen ? new Date(safety.lastSeen * 1000).toISOString() : null,
              afterSilenceSeconds: safety.reclaimAfter,
              watchtower: safety.watchtower,
              openFrom: safety.lastSeen ? new Date((safety.lastSeen + safety.reclaimAfter) * 1000).toISOString() : null,
            }
          : null,
      });
    } catch (err) {
      if (err instanceof StellarError) throw new ApiError(502, err.code, err.message, err.details);
      throw err;
    }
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
    limit.check(req, res, "pay");
    if (!config.DEMO_PAYER_SECRET) {
      throw new ApiError(503, "DEMO_PAYER_NOT_CONFIGURED", "set DEMO_PAYER_SECRET (testnet only) or run `npm run setup`");
    }
    const body = parse(payTestSchema, req.body ?? {});
    const invoice = publicInvoice(req.params.id);

    const remaining = BigInt(invoice.expected_amount) - BigInt(invoice.received_amount);
    const stroops = body.amount ?? remaining;
    if (stroops <= 0n && invoice.kind !== "invoice")
      throw new ApiError(400, "AMOUNT_REQUIRED", "this address has no fixed amount: pass `amount`");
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

  /* ── pay from the customer's own wallet ──
   * The server prepares the transfer; the wallet signs it in the browser; the server relays it.
   * It works with any wallet that can sign a contract call, including ones whose own "send"
   * screen does not accept W... addresses yet. The payer's key never leaves their wallet. */

  app.post("/api/public/invoices/:id/payment-tx", async (req, res) => {
    limit.check(req, res, "pay");
    const invoice = publicInvoice(req.params.id);
    const body = parse(buildPaymentSchema, req.body);
    if (isExpired(invoice)) throw new ApiError(409, "INVOICE_EXPIRED", "this invoice has expired; ask the merchant for a new one");
    const remaining = BigInt(invoice.expected_amount) - BigInt(invoice.received_amount);
    const stroops = body.amount ?? remaining;
    if (stroops <= 0n && invoice.kind !== "invoice")
      throw new ApiError(400, "AMOUNT_REQUIRED", "this address has no fixed amount: pass `amount`");
    if (stroops <= 0n) throw new ApiError(409, "ALREADY_PAID", "invoice is fully paid");
    try {
      const unsignedXdr = await buildSacTransferXdr({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        from: body.from,
        assetContractId: invoice.asset_contract_id,
        toWAddress: invoice.w_address,
        stroops,
      });
      res.json({ unsignedXdr, networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE, amount: fromStroops(stroops), to: invoice.w_address });
    } catch (err) {
      if (err instanceof StellarError)
        throw new ApiError(
          err.code === "PAYER_NOT_FOUND" || err.code === "SIMULATION_FAILED" ? 422 : 502,
          err.code,
          err.message,
          err.details,
        );
      throw err;
    }
  });

  app.post("/api/public/invoices/:id/payment-tx/submit", async (req, res) => {
    limit.check(req, res, "pay");
    const invoice = publicInvoice(req.params.id);
    const { signedXdr } = parse(submitPaymentSchema, req.body);
    try {
      // Relay only what this endpoint is for: one transfer of this invoice's asset to this invoice's address.
      const tx = inspectTransferXdr(signedXdr, config.STELLAR_NETWORK_PASSPHRASE);
      if (tx.toWAddress !== invoice.w_address || tx.assetContractId !== invoice.asset_contract_id) {
        throw new ApiError(400, "UNSUPPORTED_TRANSACTION", "this transaction does not pay this invoice");
      }
      const sent = await submitSignedXdr(
        { rpcUrl: config.STELLAR_RPC_URL, networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE },
        signedXdr,
      );
      log("info", "wallet payment relayed", { invoiceId: invoice.id, from: tx.from, ...sent });
      // As with pay-test, the invoice changes only when the poller sees the on-chain event.
      res.json({ ...sent, from: tx.from, amount: fromStroops(tx.stroops), explorerUrl: `${EXPLORER_TX}${sent.txHash}` });
    } catch (err) {
      if (err instanceof StellarError)
        throw new ApiError(
          err.code === "UNSUPPORTED_TRANSACTION" || err.code === "NOT_SIGNED" ? 400 : 502,
          err.code,
          err.message,
          err.details,
        );
      throw err;
    }
  });
};
