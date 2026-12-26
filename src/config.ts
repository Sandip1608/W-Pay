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
  // Send money back automatically: overpayments, payments to unknown ids, wrong asset, expired invoices.
  AUTO_REFUND: z
    .string()
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // Refunds below this (asset units) are not worth the network fee and are skipped.
  REFUND_MIN: z.string().default("0.01"),
  // Platform fee taken on every payout, in basis points (100 = 1%), sent to PLATFORM_FEE_ADDRESS.
  PLATFORM_FEE_BPS: z.coerce.number().int().min(0).max(5000).default(0),
  PLATFORM_FEE_ADDRESS: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v), "must be a G... or C... address"),
  // Pay-per-request demo: price (XLM) of one response from /api/paywall/premium.
  PAYWALL_PRICE: z.string().default("0.05"),
  // Fiat pricing: a CoinGecko-compatible "simple price" endpoint, or fixed prices as JSON
  // ({"XLM":{"USD":0.12,"EUR":0.11}}) that replace the feed when set.
  PRICE_API_URL: z.url().default("https://api.coingecko.com/api/v3/simple/price"),
  PRICE_STATIC: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined)),
  // How long a fiat-priced invoice keeps its exchange rate when no expiry is given.
  FIAT_RATE_LOCK_MINUTES: z.coerce.number().positive().default(15),
  // Price of the same response for standard x402 clients, which pay USDC unless told otherwise.
  X402_PRICE_USDC: z.string().default("0.01"),
  // Requests per minute and per client on the endpoints that need no API key. 0 switches it off.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(60),
  // Reverse proxies in front of the service (0 = none). Behind a hosting platform's proxy set it to 1,
  // otherwise every visitor shares the proxy's address and with it one rate-limit bucket.
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  // Serve the example shop (examples/store) under /store, as a customer of this very server.
  DEMO_STORE: z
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
