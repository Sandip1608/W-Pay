import crypto from "node:crypto";
import type { Router } from "express";
import { log } from "../../config";
import { type AppContext, hashKey } from "../context";
import { ApiError, parse } from "../errors";
import { createMerchantSchema } from "../schemas";

/** Merchant signup and identity. */
export const merchantsRoutes = (app: Router, ctx: AppContext): void => {
  const { db, auth, toMerchantDto, limit, config } = ctx;

  // Signup is open unless SIGNUP_TOKEN is set (required on mainnet). The API key is returned once.
  app.post("/api/merchants", (req, res) => {
    limit.check(req, res, "signup");
    if (config.SIGNUP_TOKEN) {
      const given = Buffer.from(req.header("x-signup-token") ?? "");
      const wanted = Buffer.from(config.SIGNUP_TOKEN);
      if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted))
        throw new ApiError(403, "SIGNUP_CLOSED", "signup on this server needs an invitation (send `X-Signup-Token`)");
    }
    const body = parse(createMerchantSchema, req.body);
    const id = crypto.randomUUID();
    const apiKey = `wpay_${crypto.randomBytes(24).toString("base64url")}`;
    // Signs this merchant's webhooks. Like the API key it is shown once, here.
    const webhookSecret = `whsec_${crypto.randomBytes(24).toString("base64url")}`;
    // Lets the merchant compute invoice addresses without calling this server. Also shown once.
    const addressKey = `wak_${crypto.randomBytes(32).toString("base64url")}`;
    db.insertMerchant({
      id,
      name: body.name,
      api_key_hash: hashKey(apiKey),
      payout_address: body.payoutAddress,
      webhook_secret: webhookSecret,
      address_key: addressKey,
    });
    const row = db.getMerchant(id);
    if (!row) throw new ApiError(500, "INTERNAL_ERROR", "merchant could not be created");
    log("info", "merchant created", { merchantId: id, name: row.name });
    res.status(201).json({ ...toMerchantDto(row), apiKey, webhookSecret, addressKey });
  });

  app.get("/api/merchants/me", (req, res) => {
    res.json(toMerchantDto(auth(req)));
  });
};
