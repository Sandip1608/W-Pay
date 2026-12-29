import type { NextFunction, Request, Response } from "express";

// The pages use inline scripts and styles, so those stay allowed. Everything else is held to this
// origin: scripts and frames from elsewhere are refused, and no other site can frame the checkout
// page to trick a payer into clicking "Pay".
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // The wallet picker's wallet icons: most from its maker's server, two from the wallets' own. Images only.
  "img-src 'self' data: https://stellar.creit.tech https://uni.onekey-asset.com https://scopuly.com",
  "connect-src 'self' https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Response headers every route gets. API responses are JSON, so only the generic ones matter there. */
export const securityHeaders = (_req: Request, res: Response, next: NextFunction): void => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("content-security-policy", CSP);
  next();
};
