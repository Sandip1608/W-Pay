import "dotenv/config";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

const contractId = z.string().refine((v) => StrKey.isValidContract(v), "must be a valid C... contract strkey");

const envSchema = z.object({
  STELLAR_RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1).default("Test SDF Network ; September 2015"),
  TREASURY_CONTRACT_ID: contractId,
  DEMO_ASSET_CONTRACT_ID: contractId.default("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"),
  DEMO_PAYER_SECRET: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidEd25519SecretSeed(v), "must be a valid S... secret seed"),
  // Testnet USDC (Circle test issuer) Stellar Asset Contract. Set to "" to hide USDC.
  USDC_CONTRACT_ID: z
    .string()
    .default("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA")
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidContract(v), "must be a valid C... contract strkey"),
  // Key that is the treasury contract's admin. Defaults to DEMO_PAYER_SECRET (the demo deploys with it).
  TREASURY_ADMIN_SECRET: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidEd25519SecretSeed(v), "must be a valid S... secret seed"),
  // Pay the merchant out of the treasury as soon as an invoice becomes PAID or OVERPAID.
  AUTO_SETTLE: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  WEBHOOK_SECRET: z.string().min(1).default("dev-secret"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default("127.0.0.1"),
  DB_PATH: z.string().default("data/w-pay.db"),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
});

export type Config = z.infer<typeof envSchema>;

export const loadConfig = (overrides: Partial<Record<keyof Config, string>> = {}): Config => {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${lines}\nRun \`npm run setup\` to generate a working .env.`);
  }
  return parsed.data;
};

export const log = (level: "info" | "warn" | "error", msg: string, ctx: Record<string, unknown> = {}): void => {
  if (process.env.LOG_SILENT === "1" && level === "info") return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...ctx });
  if (level === "error") console.error(line);
  else console.log(line);
};
