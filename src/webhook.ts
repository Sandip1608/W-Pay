import crypto from "node:crypto";
import { log } from "./config";
import type { Db } from "./db";

export const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 5_000;
const BACKOFF_MS = [1_000, 4_000];

/** Header value: `sha256=<hex HMAC-SHA256 of the raw request body>`. */
export const signBody = (secret: string, rawBody: string | Buffer): string =>
  `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;

export const verifySignature = (secret: string, rawBody: string | Buffer, header: string | undefined): boolean => {
  if (!header) return false;
  const expected = Buffer.from(signBody(secret, rawBody));
  const given = Buffer.from(header);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const createWebhookDispatcher = (db: Db, secret: string) => {
  const inFlight = new Set<Promise<void>>();

  const deliver = async (deliveryId: number): Promise<void> => {
    const row = db.getDelivery(deliveryId);
    if (row?.status !== "PENDING") return;

    let attempts = row.attempts;
    let statusCode: number | null = null;
    let error: string | null = null;

    while (attempts < MAX_ATTEMPTS) {
      attempts += 1;
      try {
        const res = await fetch(row.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "w-pay-webhook/0.1",
            "x-signature-256": row.signature,
            "x-wpay-delivery": String(row.id),
          },
          body: row.payload, // exact bytes that were signed
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        statusCode = res.status;
        await res.body?.cancel();
        if (res.ok) {
          db.updateDelivery(row.id, "DELIVERED", attempts, statusCode, null);
          log("info", "webhook delivered", { deliveryId: row.id, invoiceId: row.invoice_id, attempts, statusCode });
          return;
        }
        error = `HTTP ${res.status}`;
      } catch (err) {
        statusCode = null;
        error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      const final = attempts >= MAX_ATTEMPTS;
      db.updateDelivery(row.id, final ? "FAILED" : "PENDING", attempts, statusCode, error);
      log("warn", "webhook attempt failed", { deliveryId: row.id, invoiceId: row.invoice_id, attempts, error, final });
      if (!final) await sleep(BACKOFF_MS[attempts - 1] ?? 4_000);
    }
  };

  /** Each merchant's webhooks are signed with that merchant's own secret; older merchants use the shared one. */
  const secretFor = (invoiceId: string): string => {
    const merchantId = db.getInvoice(invoiceId)?.merchant_id;
    return (merchantId ? db.getMerchant(merchantId)?.webhook_secret : undefined) ?? secret;
  };

  const dispatch = (deliveryId: number): void => {
    const p = deliver(deliveryId)
      .catch((err: unknown) => log("error", "webhook dispatcher crashed", { deliveryId, error: String(err) }))
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  return {
    /**
     * Persist a signed delivery row. Synchronous, so it can run inside the same SQLite
     * transaction as the invoice update; call `dispatch(id)` after commit.
     */
    enqueue: (invoiceId: string, url: string, body: unknown): number => {
      const payload = JSON.stringify(body);
      return db.insertDelivery(invoiceId, url, payload, signBody(secretFor(invoiceId), payload));
    },
    dispatch,
    secretFor,
    /** Re-send deliveries left PENDING by a previous process (crash/restart mid-retry). */
    resumePending: (): void => {
      for (const row of db.pendingDeliveries()) dispatch(row.id);
    },
    idle: async (): Promise<void> => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
};

export type WebhookDispatcher = ReturnType<typeof createWebhookDispatcher>;
