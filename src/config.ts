import "dotenv/config";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { nativeAssetContract, networkName, usdcAssetContract } from "./network";

const contractId = z.string().refine((v) => StrKey.isValidContract(v), "must be a valid C... contract strkey");

const envSchema = z.object({
  STELLAR_RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1).default("Test SDF Network ; September 2015"),
  TREASURY_CONTRACT_ID: contractId,
  // Stellar Asset Contract of native XLM. Left empty it is worked out for the configured network.
  DEMO_ASSET_CONTRACT_ID: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidContract(v), "must be a valid C... contract strkey"),
  DEMO_PAYER_SECRET: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidEd25519SecretSeed(v), "must be a valid S... secret seed"),
  // Circle USDC's Stellar Asset Contract. Left unset it is worked out for the network; "" hides USDC.
  USDC_CONTRACT_ID: z
    .string()
    .optional()
    .refine((v) => v === undefined || v === "" || StrKey.isValidContract(v), "must be a valid C... contract strkey"),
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
  // How long a payment to an address nobody has registered is kept before it is sent back. In that
  // time a merchant can register the derived address it was sent to and have it credited. 0 = send
  // it back at once.
  UNKNOWN_HOLD_MINUTES: z.coerce.number().min(0).max(1440).default(0),
  // How often a prepaid tab's spending is reported to the treasury contract. 0 = never.
  TAB_REPORT_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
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
  // Orbit Market, the example marketplace at /market, is mounted with the shop. Its cut of each sale:
  MARKET_FEE_BPS: z.coerce.number().int().min(0).max(5_000).default(500),
  // On testnet the marketplace opens two sample shops and creates sellers' accounts with friendbot.
  MARKET_TESTNET_HELPERS: z
    .string()
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // Serve the "operator is gone" lab under /lab: treasuries of their own whose operator key was thrown
  // away, for visitors to collect and reclaim from. Testnet only; it is ignored on any other network.
  DEMO_LAB: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // The watchtower's key. The server itself never needs it: `npm run watchtower` reads it, on another
  // machine. It is used here only together with WATCHTOWER_IN_PROCESS.
  WATCHTOWER_SECRET: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || StrKey.isValidEd25519SecretSeed(v), "must be a valid S... secret seed"),
  // Run the watchtower inside this server, so that one command gives a working demo. It puts both
  // keys on one machine, which is exactly what the watchtower exists to avoid: refused on mainnet.
  WATCHTOWER_IN_PROCESS: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // A free host puts the service to sleep when nobody has visited for a while. With this set, the
  // server asks for its own public /healthz every ten minutes, which counts as a visit. Render sets
  // RENDER_EXTERNAL_URL by itself, and that is used when this is empty; "off" turns it off.
  STAY_AWAKE_URL: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || v === "off" || /^https?:\/\//.test(v), "must be an http(s) URL, or off"),
  // How many lab runs are kept waiting. Each needs five minutes of silence before it opens.
  LAB_POOL: z.coerce.number().int().min(1).max(5).default(2),
  // When set, POST /api/merchants needs this value in the `X-Signup-Token` header. Unset = open signup.
  SIGNUP_TOKEN: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined)),
  WEBHOOK_SECRET: z.string().min(1).default("dev-secret"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default("127.0.0.1"),
  DB_PATH: z.string().default("data/w-pay.db"),
  // A Postgres database (Supabase works) that keeps a copy of DB_PATH for hosts without a disk: the
  // server restores it at boot and saves it a few seconds after anything changes. See src/snapshot.ts.
  DATABASE_URL: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || /^postgres(ql)?:\/\//.test(v), "must be a postgres:// connection string"),
  SNAPSHOT_INTERVAL_MS: z.coerce.number().int().min(500).default(3000),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
});

type Env = z.infer<typeof envSchema>;
export type Config = Omit<Env, "DEMO_ASSET_CONTRACT_ID" | "USDC_CONTRACT_ID"> & {
  DEMO_ASSET_CONTRACT_ID: string;
  USDC_CONTRACT_ID: string | undefined;
};

/** What must hold before the service may touch real money. Returns the problems found. */
export const mainnetProblems = (env: Env): string[] => {
  if (networkName(env.STELLAR_NETWORK_PASSPHRASE) !== "mainnet") return [];
  const problems: string[] = [];
  if (env.DEMO_PAYER_SECRET)
    problems.push(
      "DEMO_PAYER_SECRET: the test wallet is a testnet convenience and would let any visitor spend it; unset it and use TREASURY_ADMIN_SECRET",
    );
  if (env.WEBHOOK_SECRET === "dev-secret") problems.push("WEBHOOK_SECRET: still the development default");
  if (env.WATCHTOWER_IN_PROCESS)
    problems.push("WATCHTOWER_IN_PROCESS: the watchtower must run apart from the server, with its own key (npm run watchtower)");
  if (!env.SIGNUP_TOKEN) problems.push("SIGNUP_TOKEN: signup would be open to anyone; set a token");
  if (/testnet/i.test(env.STELLAR_RPC_URL)) problems.push("STELLAR_RPC_URL: points at a testnet RPC");
  return problems;
};

export const loadConfig = (overrides: Partial<Record<keyof Config, string>> = {}): Config => {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${lines}\nRun \`npm run setup\` to generate a working .env.`);
  }
  const env = parsed.data;
  const problems = mainnetProblems(env);
  if (problems.length > 0)
    throw new Error(`Refusing to start on mainnet:\n${problems.map((p) => `  ${p}`).join("\n")}\nSee docs/MAINNET.md.`);
  const passphrase = env.STELLAR_NETWORK_PASSPHRASE;
  return {
    ...env,
    DEMO_ASSET_CONTRACT_ID: env.DEMO_ASSET_CONTRACT_ID ?? nativeAssetContract(passphrase),
    // Unset: the network's Circle USDC. Empty string: no USDC.
    USDC_CONTRACT_ID: env.USDC_CONTRACT_ID === undefined ? usdcAssetContract(passphrase) : env.USDC_CONTRACT_ID || undefined,
  };
};

export const log = (level: "info" | "warn" | "error", msg: string, ctx: Record<string, unknown> = {}): void => {
  if (process.env.LOG_SILENT === "1" && level === "info") return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...ctx });
  if (level === "error") console.error(line);
  else console.log(line);
};
