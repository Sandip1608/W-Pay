import { type Config, log } from "./config";

export type FiatCurrency = "USD" | "EUR";
export const FIAT_CURRENCIES: readonly FiatCurrency[] = ["USD", "EUR"];

export class RateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateError";
  }
}

/** Price of one unit of an asset in a fiat currency, as a decimal string, and where it came from. */
export interface Rate {
  price: string;
  source: string;
  fetchedAt: string;
}

const FEED_IDS: Record<string, string> = { XLM: "stellar", USDC: "usd-coin" };
const CACHE_MS = 60_000;
const SCALE = 10n ** 12n;

const toScaled = (decimal: string): bigint => {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(decimal.trim());
  if (!m) throw new RateError(`not a decimal number: ${decimal}`);
  return BigInt(m[1] ?? "0") * SCALE + BigInt((m[2] ?? "").slice(0, 12).padEnd(12, "0"));
};

/**
 * Asset amount (in stroops, 7 decimals) that is worth `fiatAmount` at `price` fiat per unit.
 * Rounded UP to the next stroop so the merchant is never short by rounding.
 */
export const fiatToStroops = (fiatAmount: string, price: string): bigint => {
  const fiat = toScaled(fiatAmount);
  const unit = toScaled(price);
  if (unit <= 0n) throw new RateError("price must be greater than zero");
  const numerator = fiat * 10_000_000n;
  return numerator / unit + (numerator % unit === 0n ? 0n : 1n);
};

/**
 * Fiat prices for the supported assets. Uses only PRICE_STATIC when it is set (tests, offline demos),
 * otherwise a public price feed, cached for a minute. A stale cached price is never served past the cache
 * window: an invoice priced in fiat with no current rate is refused instead.
 */
export const createRateProvider = (config: Config) => {
  const fixed = config.PRICE_STATIC ? (JSON.parse(config.PRICE_STATIC) as Record<string, Record<string, number>>) : undefined;
  let cache: { at: number; data: Record<string, Record<string, number>> } | undefined;

  const fetchFeed = async (): Promise<Record<string, Record<string, number>>> => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
    const url = `${config.PRICE_API_URL}?ids=${Object.values(FEED_IDS).join(",")}&vs_currencies=${FIAT_CURRENCIES.join(",").toLowerCase()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new RateError(`price feed answered HTTP ${res.status}`);
    const data = (await res.json()) as Record<string, Record<string, number>>;
    cache = { at: Date.now(), data };
    return data;
  };

  return {
    get: async (assetCode: string, currency: FiatCurrency): Promise<Rate> => {
      const fetchedAt = new Date().toISOString();
      if (fixed) {
        // Fixed prices replace the feed entirely, so a configured deployment never calls out.
        const price = fixed[assetCode]?.[currency];
        if (price === undefined || !(price > 0)) throw new RateError(`no ${assetCode}/${currency} price is configured`);
        return { price: price.toFixed(8), source: "static", fetchedAt };
      }
      const feedId = FEED_IDS[assetCode];
      if (!feedId) throw new RateError(`no fiat price is available for ${assetCode}`);
      try {
        const price = (await fetchFeed())[feedId]?.[currency.toLowerCase()];
        if (typeof price !== "number" || !(price > 0)) throw new RateError(`price feed has no ${assetCode}/${currency} price`);
        return { price: price.toFixed(8), source: new URL(config.PRICE_API_URL).host, fetchedAt };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log("warn", "fiat rate unavailable", { assetCode, currency, error: message });
        throw err instanceof RateError ? err : new RateError(`price feed unreachable: ${message}`);
      }
    },
  };
};

export type RateProvider = ReturnType<typeof createRateProvider>;
