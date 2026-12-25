import type { Request, Response } from "express";
import { ApiError } from "./errors";

/**
 * Fixed-window counter: at most `perMinute` hits per key in any one-minute window.
 * Returns the seconds to wait when the limit is hit, otherwise undefined.
 */
export const createLimiter = (perMinute: number, now: () => number = Date.now) => {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string): number | undefined => {
    if (perMinute <= 0) return undefined; // disabled
    const t = now();
    const w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      // Forget idle keys now and then so the map cannot grow without bound.
      if (windows.size > 10_000) for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k);
      windows.set(key, { start: t, count: 1 });
      return undefined;
    }
    w.count += 1;
    return w.count > perMinute ? Math.ceil((w.start + 60_000 - t) / 1000) : undefined;
  };
};

/**
 * Per-client limit for the endpoints that need no key and create rows or transactions
 * (signup, payment links, tabs, 402 challenges, test payments). Each group counts separately.
 */
export const createRateLimit = (perMinute: number) => {
  const hit = createLimiter(perMinute);
  const check = (req: Request, res: Response, group: string): void => {
    const wait = hit(`${group}:${req.ip ?? "unknown"}`);
    if (wait === undefined) return;
    res.set("retry-after", String(wait));
    throw new ApiError(429, "RATE_LIMITED", `too many requests: try again in ${wait} s`);
  };
  return { check };
};
