import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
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
  expectedAmount: amountSchema,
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
        bps: z.number().int().min(1).max(10_000),
        label: z.string().trim().min(1).max(40).optional(),
      }),
    )
    .max(5)
    .optional(),
});

export const payTestSchema = z.object({ amount: amountSchema.optional() });
export const limitSchema = z.coerce.number().int().min(1).max(200).default(50);
