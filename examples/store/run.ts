/**
 * Runs Orbit Supply as its own site, next to a W-Pay server:
 *
 *   npm run demo            # W-Pay on :3000
 *   npm run store           # the shop on :4020
 *
 * WPAY_URL        where W-Pay runs (default http://127.0.0.1:3000)
 * WPAY_KEY, WPAY_WEBHOOK_SECRET   an existing merchant; without them the shop signs itself up
 * STORE_PAYOUT_ADDRESS            G... account the shop is paid to (default: the server's demo account)
 * STORE_PORT      default 4020
 */
import express from "express";
import { createStore, signUpStore } from "./store";

const wpayUrl = (process.env.WPAY_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const port = Number(process.env.STORE_PORT ?? 4020);
const { WPAY_KEY, WPAY_WEBHOOK_SECRET } = process.env;

const app = express();
app.disable("x-powered-by");
app.use(
  createStore({
    wpayUrl,
    wpayPublicUrl: wpayUrl,
    selfUrl: `http://127.0.0.1:${port}`,
    basePath: "",
    credentials: async () =>
      WPAY_KEY && WPAY_WEBHOOK_SECRET
        ? { apiKey: WPAY_KEY, webhookSecret: WPAY_WEBHOOK_SECRET }
        : signUpStore(wpayUrl, process.env.STORE_PAYOUT_ADDRESS),
  }),
);
app.listen(port, "127.0.0.1", () => console.log(`Orbit Supply on http://127.0.0.1:${port} (payments by ${wpayUrl})`));
