import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { FIAT_CURRENCIES, type FiatCurrency } from "../rates";
import { isValidPayoutAddress, toStroops } from "../stellar";

/** A positive decimal amount, parsed to stroops (bigint). */
export const amountSchema = z
  .union([
    z.string(),
    z
      .number()
      .nonnegative()
      .transform((n) => n.toFixed(7).replace(/\.?0+$/, "")),
  ])
  .transform((v, ctx) => {
    try {
      const stroops = toStroops(v);
      if (stroops > 0n) return stroops;
      ctx.addIssue({ code: "custom", message: "amount must be greater than 0" });
    } catch (err) {
      ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : "invalid amount" });
    }
    return z.NEVER;
  });

export const createMerchantSchema = z.object({
  name: z.string().trim().min(1).max(80),
  payoutAddress: z.string().trim().refine(isValidPayoutAddress, "must be a G... account or C... contract address"),
});

export const createInvoiceSchema = z.object({
  orderRef: z.string().trim().min(1).max(120),
  // Either a known asset code ("XLM", "USDC") or any Stellar Asset Contract id.
  asset: z.string().trim().min(1).max(12).optional(),
  assetContractId: z
    .string()
    .refine((v) => StrKey.isValidContract(v), "must be a valid C... contract strkey")
    .optional(),
  // Give either the amount in the asset, or a fiat price that is converted at the current rate.
  expectedAmount: amountSchema.optional(),
  fiatAmount: z
    .union([
      z.string(),
      z
        .number()
        .positive()
        .transform((n) => n.toFixed(2)),
    ])
    .refine((v) => /^\d{1,12}(\.\d{1,6})?$/.test(v.trim()) && Number(v) > 0, "must be a positive decimal amount")
    .optional(),
  fiatCurrency: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine((v): v is FiatCurrency => (FIAT_CURRENCIES as readonly string[]).includes(v), `must be one of ${FIAT_CURRENCIES.join(", ")}`)
    .optional(),
  // Use the address the merchant can compute from `orderRef` and its address key, instead of a random one.
  derived: z.boolean().optional(),
  webhookUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional()
    .or(z.literal("").transform(() => undefined)),
  // After this many minutes, payments are refunded to the sender instead of credited.
  expiresInMinutes: z.coerce
    .number()
    .positive()
    .max(60 * 24 * 365)
    .optional(),
  // Other parties paid in the same payout transaction as the merchant (marketplace seller, affiliate...).
  splits: z
    .array(
      z.object({
        to: z.string().trim().refine(isValidPayoutAddress, "must be a G... account or C... contract address"),
        // Basis points: 100 = 1%. The messages speak in percent, since that is how people think of a share.
        bps: z
          .number({ error: "share must be a whole number of basis points (100 = 1%)" })
          .int("share must be a whole number of basis points (100 = 1%)")
          .min(1, "share must be at least 0.01% (1 basis point)")
          .max(10_000, "share must be 100% or less (at most 10000 basis points)"),
        label: z.string().trim().min(1).max(40).optional(),
      }),
    )
    .max(5)
    .optional(),
});

export const payTestSchema = z.object({ amount: amountSchema.optional() });
export const limitSchema = z.coerce.number().int().min(1).max(200).default(50);

export const buildPaymentSchema = z.object({
  from: z
    .string()
    .trim()
    .refine((v) => StrKey.isValidEd25519PublicKey(v), "must be a G... account address"),
  amount: amountSchema.optional(),
});
export const submitPaymentSchema = z.object({ signedXdr: z.string().min(1).max(20_000) });

const assetFields = {
  asset: createInvoiceSchema.shape.asset,
  assetContractId: createInvoiceSchema.shape.assetContractId,
};

export const createDepositAddressSchema = z.object({
  customerRef: z.string().trim().min(1).max(120),
  ...assetFields,
  derived: createInvoiceSchema.shape.derived,
  webhookUrl: createInvoiceSchema.shape.webhookUrl,
});

export const createSubscriptionSchema = z.object({
  customerRef: z.string().trim().min(1).max(120),
  ...assetFields,
  // Price of one period, in the asset.
  price: amountSchema,
  // Length of a period. Fractions are allowed (0.0007 is about a minute) so a demo can watch one lapse.
  periodDays: z.coerce.number().min(0.0005).max(3660).default(30),
  webhookUrl: createInvoiceSchema.shape.webhookUrl,
});

export const createLinkSchema = z.object({
  title: z.string().trim().min(1).max(80),
  ...assetFields,
  amount: amountSchema.optional(),
  fiatAmount: createInvoiceSchema.shape.fiatAmount,
  fiatCurrency: createInvoiceSchema.shape.fiatCurrency,
  webhookUrl: createInvoiceSchema.shape.webhookUrl,
});

export const refundSchema = z.object({
  // Default: everything still refundable to that payer.
  amount: amountSchema.optional(),
  // Default: the address of the latest payment. Must be an address that paid this invoice.
  to: z.string().trim().refine(isValidPayoutAddress, "must be a G... account or C... contract address").optional(),
});
