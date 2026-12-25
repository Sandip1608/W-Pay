import crypto from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { Request } from "express";
import type { Config } from "../config";
import { type EventRow, type InvoiceRow, type MerchantRow, openDb, type RefundRow, type SettlementRow } from "../db";
import { createPoller } from "../poller";
import { createRateProvider } from "../rates";
import { createRefunder, overpaymentRefundStroops } from "../refund";
import { createSettler, parseSplits, settledStroops } from "../settlement";
import { fromStroops } from "../stellar";
import { createWebhookDispatcher } from "../webhook";
import { ApiError } from "./errors";

export const EXPLORER_TX = "https://stellar.expert/explorer/testnet/tx/";

/** API keys are compared and stored by SHA-256 only. */
export const hashKey = (apiKey: string): string => crypto.createHash("sha256").update(apiKey).digest("hex");

/**
 * Everything the route modules share: the services, plus the helpers that turn database rows into
 * API responses and resolve the calling merchant. Built once per app.
 */
export const createContext = (config: Config) => {
  const db = openDb(config.DB_PATH);
  const webhooks = createWebhookDispatcher(db, config.WEBHOOK_SECRET);
  const settler = createSettler(db, config, webhooks);
  const refunder = createRefunder(db, config, webhooks);
  const poller = createPoller(db, config, webhooks, {
    onRefundQueued: (refundId) => refunder.dispatch(refundId),
    onStatusChange: (invoiceId, status) => {
      if (config.AUTO_SETTLE && settler.enabled && (status === "PAID" || status === "OVERPAID")) settler.settleInBackground(invoiceId);
    },
  });
  const payerPublicKey = config.DEMO_PAYER_SECRET ? Keypair.fromSecret(config.DEMO_PAYER_SECRET).publicKey() : null;

  const assets = [
    { code: "XLM", contractId: config.DEMO_ASSET_CONTRACT_ID },
    ...(config.USDC_CONTRACT_ID ? [{ code: "USDC", contractId: config.USDC_CONTRACT_ID }] : []),
  ];
  const assetCode = (contractId: string): string =>
    assets.find((a) => a.contractId === contractId)?.code ?? `${contractId.slice(0, 4)}…${contractId.slice(-4)}`;

  const toRefundDto = (r: RefundRow) => ({
    id: r.id,
    invoiceId: r.invoice_id,
    reason: r.reason,
    status: r.status,
    asset: assetCode(r.asset_contract_id),
    amount: fromStroops(r.amount),
    to: r.to_address,
    txHash: r.tx_hash,
    error: r.error,
    explorerUrl: r.tx_hash ? `${EXPLORER_TX}${r.tx_hash}` : null,
    createdAt: r.created_at,
  });
  const isExpired = (row: InvoiceRow): boolean =>
    row.expires_at !== null && Date.now() > Date.parse(row.expires_at) && row.status !== "PAID" && row.status !== "OVERPAID";

  const toInvoiceDto = (row: InvoiceRow, events: EventRow[], settlements: SettlementRow[], refunds: RefundRow[]) => ({
    id: row.id,
    orderRef: row.order_ref,
    status: row.status,
    asset: assetCode(row.asset_contract_id),
    assetContractId: row.asset_contract_id,
    expectedAmount: fromStroops(row.expected_amount),
    receivedAmount: fromStroops(row.received_amount),
    settledAmount: fromStroops(settledStroops(settlements.filter((s) => s.status === "SENT"))),
    unsettledAmount: fromStroops(BigInt(row.received_amount) - overpaymentRefundStroops(refunds) - settledStroops(settlements)),
    refundedAmount: fromStroops(refunds.filter((r) => r.status === "SENT").reduce((sum, r) => sum + BigInt(r.amount), 0n)),
    fiat: row.fiat_amount ? { amount: row.fiat_amount, currency: row.fiat_currency, rate: row.fiat_rate } : null,
    expiresAt: row.expires_at,
    expired: isExpired(row),
    splits: parseSplits(row.splits),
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
      breakdown: (s.breakdown ? (JSON.parse(s.breakdown) as { to: string; amount: string; label: string }[]) : []).map((l) => ({
        ...l,
        amount: fromStroops(l.amount),
      })),
      explorerUrl: s.tx_hash ? `${EXPLORER_TX}${s.tx_hash}` : null,
      createdAt: s.created_at,
    })),
    refunds: refunds.map(toRefundDto),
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
    const rf = group(db.refundsForInvoices(ids));
    return rows.map((r) => toInvoiceDto(r, ev.get(r.id) ?? [], st.get(r.id) ?? [], rf.get(r.id) ?? []));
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

  const rates = createRateProvider(config);

  return {
    rates,
    config,
    db,
    webhooks,
    settler,
    refunder,
    poller,
    payerPublicKey,
    assets,
    assetCode,
    isExpired,
    toRefundDto,
    toMerchantDto,
    invoiceDtos,
    invoiceDto,
    auth,
    ownInvoice,
  };
};

export type AppContext = ReturnType<typeof createContext>;
