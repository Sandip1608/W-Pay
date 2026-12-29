import crypto from "node:crypto";
import type { Router } from "express";
import { z } from "zod";
import type { MerchantRow } from "../../db";
import { type AppContext, hashKey } from "../context";
import { ApiError, parse } from "../errors";

/**
 * Which wallets can pay a W... address? Public sources say little, so this records it: a visitor
 * picks their wallet, gets a fresh 0.1 XLM invoice address, and pays it from that wallet. A payment
 * that arrives proves the wallet works; a visitor whose wallet refused the address can say so.
 * docs/WALLETS.md is written from these results.
 */
export const WALLETS = [
  { id: "varial-extension", name: "Varial (Freighter) browser extension" },
  { id: "varial-mobile", name: "Varial (Freighter) mobile" },
  { id: "lobstr", name: "LOBSTR" },
  { id: "xbull", name: "xBull" },
  { id: "albedo", name: "Albedo" },
  { id: "hana", name: "Hana" },
  { id: "rabet", name: "Rabet" },
  { id: "metamask", name: "MetaMask (Stellar snap)" },
  { id: "bitget", name: "Bitget Wallet" },
  { id: "onekey", name: "OneKey" },
  { id: "klever", name: "Klever" },
  { id: "dcent", name: "D'CENT" },
  { id: "scopuly", name: "Scopuly" },
  { id: "fordefi", name: "Fordefi" },
  { id: "cactuslink", name: "Cactus Link" },
  { id: "solar", name: "Solar" },
  { id: "beans", name: "Beans" },
  { id: "other", name: "Another wallet" },
] as const;

const CHECK_STROOPS = 1_000_000n; // 0.1 XLM

const startSchema = z.object({ wallet: z.enum(WALLETS.map((w) => w.id) as [string, ...string[]]) });
const reportSchema = z.object({
  outcome: z.enum(["refused", "could-not-send"]),
  note: z.string().trim().max(200).optional(),
});

interface CheckRow {
  id: string;
  wallet: string;
  invoice_id: string;
  reported: string | null;
  note: string | null;
  created_at: string;
}

export const walletsRoutes = (app: Router, ctx: AppContext): void => {
  const { db, config, limit, explorerTx } = ctx;
  db.sql.exec(`CREATE TABLE IF NOT EXISTS wallet_checks (
    id TEXT PRIMARY KEY, wallet TEXT NOT NULL, invoice_id TEXT NOT NULL REFERENCES invoices (id),
    reported TEXT, note TEXT, created_at TEXT NOT NULL
  )`);
  const insert = db.sql.prepare(
    "INSERT INTO wallet_checks (id, wallet, invoice_id, created_at) VALUES (@id, @wallet, @invoice_id, @created_at)",
  );
  const byId = db.sql.prepare<[string], CheckRow>("SELECT * FROM wallet_checks WHERE id = ?");
  const all = db.sql.prepare<[], CheckRow>("SELECT * FROM wallet_checks ORDER BY created_at DESC LIMIT 2000");
  const report = db.sql.prepare("UPDATE wallet_checks SET reported = ?, note = ? WHERE id = ?");

  const merchant = (): MerchantRow => {
    const saved = db.getState("wallet_check_merchant_id");
    const existing = saved ? db.getMerchant(saved) : undefined;
    if (existing) return existing;
    const payout = config.PLATFORM_FEE_ADDRESS ?? ctx.payerPublicKey;
    if (!payout) throw new ApiError(503, "WALLET_CHECK_NOT_CONFIGURED", "the wallet check needs DEMO_PAYER_SECRET or PLATFORM_FEE_ADDRESS");
    const id = crypto.randomUUID();
    db.insertMerchant({
      id,
      name: "W-Pay wallet check",
      api_key_hash: hashKey(crypto.randomBytes(32).toString("hex")),
      payout_address: payout,
    });
    db.setState("wallet_check_merchant_id", id);
    const row = db.getMerchant(id);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "wallet check merchant could not be created");
    return row;
  };

  const paidBy = (invoiceId: string) => {
    const invoice = db.getInvoice(invoiceId);
    if (!invoice || (invoice.status !== "PAID" && invoice.status !== "OVERPAID")) return undefined;
    // Only a payment from somewhere other than the server's own demo wallet proves anything about a
    // wallet: anyone can make the demo wallet pay any invoice.
    const event = db.eventsForInvoices([invoiceId]).find((e) => e.match === "MATCHED" && e.from_address !== ctx.payerPublicKey);
    return event ? { txHash: event.tx_hash, explorerUrl: `${explorerTx}${event.tx_hash}`, at: event.ledger_closed_at } : undefined;
  };

  app.post("/api/public/wallet-checks", async (req, res) => {
    limit.check(req, res, "wallet-check");
    const { wallet } = parse(startSchema, req.body);
    const name = WALLETS.find((w) => w.id === wallet)?.name ?? wallet;
    const invoice = await ctx.createInvoice(merchant().id, {
      orderRef: `Wallet check: ${name}`,
      assetContractId: ctx.resolveAsset("XLM", undefined),
      expected: CHECK_STROOPS,
      expiresInMinutes: 60,
    });
    const id = crypto.randomUUID();
    insert.run({ id, wallet, invoice_id: invoice.id, created_at: new Date().toISOString() });
    res.status(201).json({
      id,
      wallet,
      amount: "0.1",
      asset: "XLM",
      wAddress: invoice.w_address,
      qrPath: `/api/public/invoices/${invoice.id}/qr.svg`,
      checkoutPath: `/pay/${invoice.id}`,
    });
  });

  app.get("/api/public/wallet-checks/:id", (req, res) => {
    const row = byId.get(req.params.id);
    if (!row) throw new ApiError(404, "NOT_FOUND", "no such wallet check");
    const paid = paidBy(row.invoice_id);
    res.json({ id: row.id, wallet: row.wallet, result: paid ? "paid" : (row.reported ?? "waiting"), payment: paid ?? null });
  });

  app.post("/api/public/wallet-checks/:id/report", (req, res) => {
    limit.check(req, res, "wallet-check");
    const row = byId.get(req.params.id);
    if (!row) throw new ApiError(404, "NOT_FOUND", "no such wallet check");
    const body = parse(reportSchema, req.body);
    // A payment is proof; a report cannot overrule it.
    if (paidBy(row.invoice_id)) throw new ApiError(409, "ALREADY_PAID", "this check was paid: the wallet works");
    report.run(body.outcome, body.note ?? null, row.id);
    res.json({ ok: true });
  });

  // What has been seen so far, per wallet.
  app.get("/api/public/wallet-checks", (_req, res) => {
    const rows = all.all();
    res.setHeader("cache-control", "no-store");
    res.json({
      wallets: WALLETS.map((w) => {
        const mine = rows.filter((r) => r.wallet === w.id);
        const paid = mine.map((r) => paidBy(r.invoice_id)).filter((p): p is NonNullable<typeof p> => p !== undefined);
        const refused = mine.filter((r) => r.reported && !paidBy(r.invoice_id));
        return {
          id: w.id,
          name: w.name,
          attempts: mine.length,
          paid: paid.length,
          lastPayment: paid[0] ?? null,
          reportedProblems: refused.length,
          notes: refused
            .map((r) => r.note)
            .filter((n): n is string => Boolean(n))
            .slice(0, 5),
        };
      }),
    });
  });
};
