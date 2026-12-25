/**
 * Take a payment in about twenty lines: create an invoice, send the customer to the checkout page,
 * and trust only the signed webhook.
 *
 *   WPAY_URL=http://127.0.0.1:3000 WPAY_KEY=wpay_... WPAY_WEBHOOK_SECRET=whsec_... \
 *     tsx examples/quickstart.ts
 *
 * The key and the webhook secret are shown once, when you sign up on the dashboard.
 */
import { createServer } from "node:http";
import { parseWebhook, WPay } from "../sdk";

const baseUrl = process.env.WPAY_URL ?? "http://127.0.0.1:3000";
const wpay = new WPay({ baseUrl, apiKey: process.env.WPAY_KEY });
const port = Number(process.env.PORT ?? 4010);

// 1. Your webhook endpoint. Verify the RAW body before you believe anything in it.
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    try {
      const event = parseWebhook(process.env.WPAY_WEBHOOK_SECRET, Buffer.concat(chunks), req.headers["x-signature-256"]);
      console.log(`✔ ${event.type}: order ${event.invoice.orderRef} is ${event.invoice.status}`);
      if (event.invoice.status === "PAID") console.log("  → ship the order");
      res.writeHead(200).end("ok");
    } catch {
      res.writeHead(401).end("bad signature");
    }
  });
}).listen(port, "127.0.0.1");

// 2. An invoice priced in dollars, paid in USDC. It gets an address of its own.
const invoice = await wpay.createInvoice({
  orderRef: `ORDER-${Date.now()}`,
  asset: "USDC",
  fiatAmount: "4.99",
  fiatCurrency: "USD",
  webhookUrl: `http://127.0.0.1:${port}/`,
});
console.log(`invoice ${invoice.id}: ${invoice.expectedAmount} ${invoice.asset}`);
console.log(`send your customer to ${wpay.checkoutUrl(invoice)}`);
console.log("waiting for the webhook (Ctrl-C to stop)…");
