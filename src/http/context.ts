import crypto from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import type { Request } from "express";
import { createAttestation } from "../attest";
import { createBook } from "../book";
import { type Config, log } from "../config";
import { type EventRow, type InvoiceKind, type InvoiceRow, type MerchantRow, openDb, type RefundRow, type SettlementRow } from "../db";
import { derivedSalt } from "../derive";
import { createKeepalive } from "../keepalive";
import { createLab } from "../lab";
import { explorerTxBase, networkName } from "../network";
import { createPoller } from "../poller";
import { createRateProvider, type FiatCurrency, fiatToStroops, RateError } from "../rates";
import { createRefunder, invoiceRefundStroops } from "../refund";
import { createSettler, parseSplits, payoutTerms, type Split, settledStroops } from "../settlement";
import { boundMuxedId, encodeWAddress, fromStroops, type PayoutTerm } from "../stellar";
import { createWatchtower } from "../watchtower";
import { createWebhookDispatcher } from "../webhook";
import { ApiError } from "./errors";
import { createRateLimit } from "./rate-limit";

/** API keys are compared and stored by SHA-256 only. */
export const hashKey = (apiKey: string): string => crypto.createHash("sha256").update(apiKey).digest("hex");

/**
 * Everything the route modules share: the services, plus the helpers that turn database rows into
 * API responses and resolve the calling merchant. Built once per app.
 */
export const createContext = (config: Config) => {
  const EXPLORER_TX = explorerTxBase(config.STELLAR_NETWORK_PASSPHRASE);
  const network = networkName(config.STELLAR_NETWORK_PASSPHRASE);
  const db = openDb(config.DB_PATH);
  const webhooks = createWebhookDispatcher(db, config.WEBHOOK_SECRET);
  const attestation = createAttestation(config);
  const book = createBook(db, config, attestation);
  const settler = createSettler(db, config, webhooks, book);
  const refunder = createRefunder(db, config, webhooks, book, attestation);
  const keepalive = createKeepalive(config);
  const lab = createLab(config, db);
  const poller = createPoller(db, config, webhooks, {
    onCredited: (eventId) => book.dispatch(eventId),
    onRefundQueued: (refundId) => refunder.dispatch(refundId),
    onStatusChange: (invoiceId, status) => {
      // Tabs are settled when they are closed, not when they are funded.
      const paid = status === "PAID" || status === "OVERPAID";
      if (config.AUTO_SETTLE && settler.enabled && paid && db.getInvoice(invoiceId)?.kind !== "tab") settler.settleInBackground(invoiceId);
    },
  });
  const payerPublicKey = config.DEMO_PAYER_SECRET ? Keypair.fromSecret(config.DEMO_PAYER_SECRET).publicKey() : null;

  const assets = [
    { code: "XLM", contractId: config.DEMO_ASSET_CONTRACT_ID },
    ...(config.USDC_CONTRACT_ID ? [{ code: "USDC", contractId: config.USDC_CONTRACT_ID }] : []),
  ];
  // Demo convenience only (see WATCHTOWER_IN_PROCESS): the second attester living next to the first.
  const watchtower =
    config.WATCHTOWER_IN_PROCESS && config.WATCHTOWER_SECRET
      ? createWatchtower({
          rpcUrl: config.STELLAR_RPC_URL,
          networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
          treasuryContractId: config.TREASURY_CONTRACT_ID,
          watchtowerSecret: config.WATCHTOWER_SECRET,
          tokens: assets.map((a) => a.contractId),
          // Deposits older than this were dealt with, or are noted by `npm run watchtower`.
          backLedgers: 120,
          say: (message) => log("info", `watchtower: ${message}`),
        })
      : undefined;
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
    kind: row.kind,
    orderRef: row.order_ref,
    status: row.status,
    asset: assetCode(row.asset_contract_id),
    assetContractId: row.asset_contract_id,
    expectedAmount: fromStroops(row.expected_amount),
    receivedAmount: fromStroops(row.received_amount),
    settledAmount: fromStroops(settledStroops(settlements.filter((s) => s.status === "SENT"))),
    unsettledAmount: fromStroops(BigInt(row.received_amount) - invoiceRefundStroops(refunds) - settledStroops(settlements)),
    refundedAmount: fromStroops(refunds.filter((r) => r.status === "SENT").reduce((sum, r) => sum + BigInt(r.amount), 0n)),
    fiat: row.fiat_amount ? { amount: row.fiat_amount, currency: row.fiat_currency, rate: row.fiat_rate } : null,
    expiresAt: row.expires_at,
    expired: isExpired(row),
    splits: parseSplits(row.splits),
    // Who this address pays, and the salt that with those terms hashes to `muxedId`: anyone can
    // check that the address commits to these recipients (sdk: `addressPays`).
    terms: row.terms ? (JSON.parse(row.terms) as PayoutTerm[]) : null,
    salt: row.salt,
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

  /** Who an address of this merchant pays: the merchant, the platform fee if there is one, and the splits. */
  const termsOf = (merchant: MerchantRow, splits: Split[]): PayoutTerm[] =>
    payoutTerms(
      merchant.payout_address,
      splits,
      config.PLATFORM_FEE_ADDRESS ? { to: config.PLATFORM_FEE_ADDRESS, bps: config.PLATFORM_FEE_BPS } : undefined,
    );

  /**
   * A W... address for these terms. Its id is the hash of the terms and a salt, which is what the
   * treasury contract checks before it opens the invoice: the address itself fixes who gets paid.
   * Returns undefined when the hash comes out as 0, which is not used as an id; a random salt is
   * then simply drawn again.
   */
  const addressFor = (terms: PayoutTerm[], salt: Buffer = crypto.randomBytes(32)) => {
    const muxedId = boundMuxedId(terms, salt);
    if (muxedId === 0n) return undefined;
    return {
      muxed_id: muxedId.toString(),
      w_address: encodeWAddress(config.TREASURY_CONTRACT_ID, muxedId),
      terms: JSON.stringify(terms),
      salt: salt.toString("hex"),
    };
  };

  const toMerchantDto = (m: MerchantRow) => ({
    id: m.id,
    name: m.name,
    payoutAddress: m.payout_address,
    // What an address of this merchant pays when the invoice names no splits: pass it to the
    // SDK's `deriveAddress` to make addresses offline.
    terms: termsOf(m, []).map(({ to, bps }) => ({ to, bps })),
    createdAt: m.created_at,
  });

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
  const limit = createRateLimit(config.RATE_LIMIT_PER_MINUTE);

  /** Asset contract for a code ("XLM") or an explicit contract id. */
  const resolveAsset = (code: string | undefined, contractId: string | undefined): string => {
    const byCode = code ? assets.find((a) => a.code === code.toUpperCase())?.contractId : undefined;
    if (code && !byCode) {
      throw new ApiError(
        400,
        "UNKNOWN_ASSET",
        `unknown asset code "${code}" (known: ${assets.map((a) => a.code).join(", ")}); or pass assetContractId`,
      );
    }
    const resolved = contractId ?? byCode;
    if (!resolved) throw new ApiError(400, "VALIDATION_ERROR", "pass `asset` (code) or `assetContractId`");
    return resolved;
  };

  /**
   * Allocates a W... address and stores the row behind it. An invoice takes an amount, given in
   * the asset or converted from fiat at the current rate; deposit addresses and tabs take none.
   */
  const createInvoice = async (
    merchantId: string,
    p: {
      kind?: InvoiceKind;
      orderRef: string;
      assetContractId: string;
      expected?: bigint;
      fiatAmount?: string;
      fiatCurrency?: FiatCurrency;
      webhookUrl?: string | null;
      expiresInMinutes?: number;
      splits?: Split[];
      /** Take the id from the merchant's address key and `orderRef` instead of drawing a random one. */
      derived?: boolean;
    },
  ): Promise<InvoiceRow> => {
    const kind = p.kind ?? "invoice";
    let expected = kind === "invoice" ? p.expected : 0n;
    let fiat: { amount: string; currency: string; rate: string } | undefined;
    let expiresInMinutes = p.expiresInMinutes;
    if (kind === "invoice" && p.fiatAmount !== undefined) {
      const currency = p.fiatCurrency ?? "USD";
      const code = assets.find((a) => a.contractId === p.assetContractId)?.code;
      if (!code) throw new ApiError(400, "FIAT_UNSUPPORTED_ASSET", "fiat pricing is only available for the listed assets");
      try {
        const rate = await rates.get(code, currency);
        expected = fiatToStroops(p.fiatAmount, rate.price);
        fiat = { amount: p.fiatAmount.trim(), currency, rate: rate.price };
      } catch (err) {
        if (err instanceof RateError) throw new ApiError(503, "RATE_UNAVAILABLE", err.message);
        throw err;
      }
      // A converted amount is only fair for a while: without an explicit expiry, lock the rate briefly.
      expiresInMinutes ??= config.FIAT_RATE_LOCK_MINUTES;
    }
    if (expected === undefined || (kind === "invoice" && expected <= 0n)) {
      throw new ApiError(400, "VALIDATION_ERROR", "amount must be greater than 0");
    }

    const id = crypto.randomUUID();
    const merchant = db.getMerchant(merchantId);
    if (!merchant) throw new ApiError(404, "MERCHANT_NOT_FOUND", "merchant not found");
    // Fixed now and never changed: the id inside the address is the hash of these terms.
    const terms = termsOf(merchant, p.splits ?? []);
    let fixedSalt: Buffer | undefined;
    if (p.derived) {
      if (!merchant.address_key)
        throw new ApiError(409, "NO_ADDRESS_KEY", "this merchant account predates derived addresses: sign up again to get an address key");
      fixedSalt = derivedSalt(merchant.address_key, config.TREASURY_CONTRACT_ID, p.orderRef);
    }
    const derivedId = fixedSalt ? boundMuxedId(terms, fixedSalt) : undefined;
    // A random salt makes the id unguessable; collisions are caught by the UNIQUE constraint.
    for (let attempt = 0; attempt < 5; attempt++) {
      const address = addressFor(terms, fixedSalt);
      if (!address) {
        if (fixedSalt) throw new ApiError(409, "ADDRESS_UNAVAILABLE", "this reference derives an unusable address: use a new reference");
        continue;
      }
      try {
        db.insertInvoice({
          id,
          kind,
          merchant_id: merchantId,
          order_ref: p.orderRef,
          asset_contract_id: p.assetContractId,
          expected_amount: expected.toString(),
          ...address,
          webhook_url: p.webhookUrl ?? null,
          expires_at: expiresInMinutes ? new Date(Date.now() + expiresInMinutes * 60_000).toISOString() : null,
          fiat_amount: fiat?.amount ?? null,
          fiat_currency: fiat?.currency ?? null,
          fiat_rate: fiat?.rate ?? null,
          splits: p.splits?.length ? JSON.stringify(p.splits) : null,
        });
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "SQLITE_CONSTRAINT_UNIQUE") {
          // A derived address is fixed by its reference: the same reference cannot be registered twice.
          if (derivedId !== undefined)
            throw new ApiError(409, "ADDRESS_IN_USE", "the address derived from this reference is already registered: use a new reference");
          continue;
        }
        throw err;
      }
      const row = db.getInvoice(id);
      if (!row) break;
      log("info", `${kind} created`, {
        invoiceId: id,
        merchantId,
        orderRef: row.order_ref,
        muxedId: row.muxed_id,
        wAddress: row.w_address,
      });
      // A derived address may have been paid before it was registered: take those deposits over.
      if (derivedId !== undefined && poller.claimHeld(row.id) > 0) return db.getInvoice(id) ?? row;
      return row;
    }
    throw new ApiError(500, "MUXED_ID_ALLOCATION_FAILED", "could not allocate a unique muxed id");
  };

  /** The merchant the server itself operates for pay-per-request (invoices and tabs). Nobody holds its key. */
  const paywallMerchant = (): MerchantRow => {
    const saved = db.getState("paywall_merchant_id");
    const existing = saved ? db.getMerchant(saved) : undefined;
    if (existing) return existing;
    const payout = config.PLATFORM_FEE_ADDRESS ?? payerPublicKey;
    if (!payout) {
      throw new ApiError(
        503,
        "PAYWALL_NOT_CONFIGURED",
        "the pay-per-request demo needs DEMO_PAYER_SECRET or PLATFORM_FEE_ADDRESS as its payout address",
      );
    }
    const id = crypto.randomUUID();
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

  return {
    keepalive,
    watchtower,
    lab,
    explorerTx: EXPLORER_TX,
    network,
    rates,
    limit,
    book,
    resolveAsset,
    createInvoice,
    paywallMerchant,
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
    termsOf,
    addressFor,
    invoiceDtos,
    invoiceDto,
    auth,
    ownInvoice,
  };
};

export type AppContext = ReturnType<typeof createContext>;
