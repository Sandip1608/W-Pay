import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { parseWebhook, verifyWebhook, WPay, WPayError } from "../sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";
import { signBody } from "../src/webhook";

process.env.LOG_SILENT = "1";
// Independent of a developer's .env: no operator key, so nothing is ever submitted.
delete process.env.TREASURY_ADMIN_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
delete process.env.DEMO_PAYER_SECRET;

describe("TypeScript SDK against a running server", () => {
  const server = createApp(
    loadConfig({
      TREASURY_CONTRACT_ID: StrKey.encodeContract(crypto.randomBytes(32)),
      DB_PATH: ":memory:",
      STELLAR_RPC_URL: "http://127.0.0.1:9",
      PLATFORM_FEE_ADDRESS: Keypair.random().publicKey(),
    }),
  );
  let http: ReturnType<typeof server.app.listen>;
  let base: string;
  let apiKey: string;
  let webhookSecret: string;

  before(async () => {
    await new Promise<void>((r) => {
      http = server.app.listen(0, "127.0.0.1", () => r());
    });
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/merchants`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "SDK Shop", payoutAddress: Keypair.random().publicKey() }),
    });
    ({ apiKey, webhookSecret } = (await res.json()) as { apiKey: string; webhookSecret: string });
  });
  after(async () => {
    await new Promise<void>((r) => http.close(() => r()));
    server.db.close();
  });

  it("signup returns a webhook secret of the merchant's own", () => {
    assert.match(webhookSecret, /^whsec_[A-Za-z0-9_-]{20,}$/);
  });

  it("creates and reads an invoice, and builds its checkout URL", async () => {
    const wpay = new WPay({ baseUrl: `${base}/`, apiKey });
    const invoice = await wpay.createInvoice({ orderRef: "SDK-1", asset: "XLM", expectedAmount: "2.5" });
    assert.equal(invoice.status, "PENDING");
    assert.equal(invoice.expectedAmount, "2.5");
    assert.match(invoice.wAddress, /^W/);
    assert.equal(wpay.checkoutUrl(invoice), `${base}/pay/${invoice.id}`);
    assert.equal((await wpay.getInvoice(invoice.id)).orderRef, "SDK-1");
    assert.equal((await wpay.listInvoices()).length, 1);
  });

  it("turns API errors into WPayError with the server's code", async () => {
    const wpay = new WPay({ baseUrl: base, apiKey });
    await assert.rejects(
      () => wpay.createInvoice({ orderRef: "", asset: "XLM", expectedAmount: "1" }),
      (err: unknown) => err instanceof WPayError && err.status === 400 && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => new WPay({ baseUrl: base, apiKey: "wpay_wrong" }).listInvoices(),
      (err: unknown) => err instanceof WPayError && err.status === 401,
    );
    const invoice = await wpay.createInvoice({ orderRef: "SDK-2", asset: "XLM", expectedAmount: "1" });
    await assert.rejects(
      () => wpay.refund(invoice.id),
      (err: unknown) => err instanceof WPayError && err.code === "NOTHING_TO_REFUND",
    );
  });

  it("opens a tab and reads it with the tab token", async () => {
    const wpay = new WPay({ baseUrl: base });
    const tab = await wpay.openTab();
    assert.match(tab.payTo, /^W/);
    assert.equal((await wpay.getTab(tab.id, tab.token)).balance, "0");
    const res = await wpay.tabFetch(tab.token)(`${base}/api/paywall/premium`);
    assert.equal(res.status, 402, "an unfunded tab cannot pay");
  });

  it("verifies webhooks signed with the merchant's secret and nothing else", () => {
    const body = JSON.stringify({
      type: "invoice.status_changed",
      createdAt: "2026-01-01T00:00:00Z",
      invoice: { id: "i1", orderRef: "A", status: "PAID" },
    });
    const signature = signBody(webhookSecret, body);
    assert.equal(verifyWebhook(webhookSecret, body, signature), true);
    assert.equal(verifyWebhook(webhookSecret, Buffer.from(body), signature), true);
    assert.equal(verifyWebhook(webhookSecret, `${body} `, signature), false);
    assert.equal(verifyWebhook("whsec_other", body, signature), false);
    assert.equal(verifyWebhook(webhookSecret, body, undefined), false);
    assert.equal(verifyWebhook(undefined, body, signature), false);
    assert.equal(parseWebhook(webhookSecret, body, signature).invoice.status, "PAID");
    assert.throws(() => parseWebhook(webhookSecret, body, "sha256=00"), WPayError);
  });
});
