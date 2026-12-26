/**
 * W-Pay client for Node 20+ and modern runtimes. One file, no dependencies: copy it into your
 * project or import it from this repository.
 *
 *   const wpay = new WPay({ baseUrl: "https://pay.example.com", apiKey: process.env.WPAY_KEY });
 *   const invoice = await wpay.createInvoice({ orderRef: "ORDER-1", asset: "USDC", fiatAmount: "19.99", fiatCurrency: "USD" });
 *   // send the customer to wpay.checkoutUrl(invoice), then wait for the signed webhook:
 *   if (verifyWebhook(process.env.WPAY_WEBHOOK_SECRET, rawBody, req.headers["x-signature-256"])) { ... }
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type InvoiceStatus = "PENDING" | "PARTIALLY_PAID" | "PAID" | "OVERPAID" | "EXPIRED";

export interface Split {
  /** G... account or C... contract that receives this share. */
  to: string;
  /** Share in basis points: 250 = 2.5 %. */
  bps: number;
  label?: string;
}

export interface CreateInvoiceInput {
  orderRef: string;
  /** "XLM" or "USDC". */
  asset: string;
  /** Amount in the asset. Give this or `fiatAmount` + `fiatCurrency`. */
  expectedAmount?: string;
  fiatAmount?: string;
  fiatCurrency?: "USD" | "EUR";
  /** Receives a signed POST on every status change. */
  webhookUrl?: string;
  /** After this many minutes payments are refunded to the sender. */
  expiresInMinutes?: number;
  /** Use the address `deriveAddress` gives for this `orderRef` instead of a random one. */
  derived?: boolean;
  splits?: Split[];
}

export interface Invoice {
  id: string;
  orderRef: string;
  status: InvoiceStatus;
  /** The address the customer pays: unique to this invoice. */
  wAddress: string;
  asset: string;
  expectedAmount: string;
  receivedAmount: string;
  /** Path of the hosted checkout page on the W-Pay server. */
  checkoutPath: string;
  [field: string]: unknown;
}

export interface Refund {
  id: number;
  invoiceId: string | null;
  status: "PENDING" | "SENT" | "FAILED";
  amount: string;
  to: string;
  txHash: string | null;
  [field: string]: unknown;
}

/** Body of a webhook delivery. */
export interface WebhookEvent {
  type: "invoice.status_changed" | "deposit.received" | "subscription.paid" | "invoice.settled" | "invoice.refunded";
  createdAt: string;
  invoice: { id: string; orderRef: string; status: InvoiceStatus; [field: string]: unknown };
  /** Present on "subscription.paid": where the subscription stands after this payment. */
  subscription?: Pick<Subscription, "status" | "active" | "paidThrough" | "periodsPaid" | "credit" | "dueForNextPeriod">;
  [field: string]: unknown;
}

export interface Subscription {
  id: string;
  /** The subscriber's permanent address: each payment of `price` to it buys one more period. */
  payTo: string;
  asset: string;
  price: string;
  periodDays: number;
  status: "PENDING" | "ACTIVE" | "LAPSED";
  active: boolean;
  /** End of the last paid period, or null before the first payment. */
  paidThrough: string | null;
  periodsPaid: number;
  /** Paid towards the next period but not yet enough for it. */
  credit: string;
  dueForNextPeriod: string;
  /** Path of the subscriber's page on the W-Pay server. */
  managePath: string;
  [field: string]: unknown;
}

export class WPayError extends Error {
  constructor(
    public readonly status: number,
    /** Machine-readable code, e.g. "VALIDATION_ERROR", "EXCEEDS_REFUNDABLE", "RATE_LIMITED". */
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "WPayError";
  }
}

export interface WPayOptions {
  /** Where the W-Pay server runs, e.g. "https://pay.example.com". */
  baseUrl: string;
  /** Merchant key ("wpay_..."). Not needed for tabs. */
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
}

type Json = Record<string, unknown>;

const request = async <T>(doFetch: typeof globalThis.fetch, url: string, init: RequestInit): Promise<T> => {
  const res = await doFetch(url, init);
  const body = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) {
    throw new WPayError(res.status, String(body.code ?? "HTTP_ERROR"), String(body.message ?? `request failed with ${res.status}`), body.details);
  }
  return body as T;
};

export class WPay {
  private readonly base: string;
  private readonly doFetch: typeof globalThis.fetch;

  constructor(private readonly options: WPayOptions) {
    this.base = options.baseUrl.replace(/\/$/, "");
    this.doFetch = options.fetch ?? globalThis.fetch;
  }

  private call<T>(method: string, path: string, body?: unknown, authorization?: string): Promise<T> {
    const auth = authorization ?? (this.options.apiKey ? `Bearer ${this.options.apiKey}` : undefined);
    return request<T>(this.doFetch, `${this.base}${path}`, {
      method,
      headers: { ...(auth ? { authorization: auth } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Full URL of the hosted checkout page for an invoice. */
  checkoutUrl(invoice: Pick<Invoice, "checkoutPath">): string {
    return `${this.base}${invoice.checkoutPath}`;
  }

  /** Creates an invoice with its own payment address. Send the customer to `checkoutUrl(invoice)`. */
  createInvoice(input: CreateInvoiceInput): Promise<Invoice> {
    return this.call("POST", "/api/invoices", input);
  }

  getInvoice(id: string): Promise<Invoice> {
    return this.call("GET", `/api/invoices/${encodeURIComponent(id)}`);
  }

  async listInvoices(): Promise<Invoice[]> {
    return (await this.call<{ invoices: Invoice[] }>("GET", "/api/invoices")).invoices;
  }

  /** Pays out what the invoice has received to the merchant and any split recipients. */
  settle(invoiceId: string): Promise<Json> {
    return this.call("POST", `/api/invoices/${encodeURIComponent(invoiceId)}/settle`);
  }

  /**
   * Returns money to a payer before it is paid out. Without `amount` everything refundable is
   * returned; without `to` it goes to the invoice's first payer. Only an address that paid this
   * invoice can receive it: the treasury contract enforces that, not just this server.
   */
  refund(invoiceId: string, input: { amount?: string; to?: string } = {}): Promise<Refund> {
    return this.call("POST", `/api/invoices/${encodeURIComponent(invoiceId)}/refund`, input);
  }

  /** What the treasury contract itself has recorded for the invoice: recipients, credited, paid out, refunded. */
  onchainRecord(invoiceId: string): Promise<Json> {
    return this.call("GET", `/api/public/invoices/${encodeURIComponent(invoiceId)}/onchain`);
  }

  /** A reusable link: every visitor gets a fresh invoice for the same price. */
  createPaymentLink(input: {
    title: string;
    asset?: string;
    amount?: string;
    fiatAmount?: string;
    fiatCurrency?: "USD" | "EUR";
    webhookUrl?: string;
  }): Promise<Json & { id: string; url: string }> {
    return this.call("POST", "/api/payment-links", input);
  }

  /** A permanent address for one customer: every payment to it is credited to that customer. */
  createDepositAddress(input: { customerRef: string; asset?: string; webhookUrl?: string; derived?: boolean }): Promise<Invoice> {
    return this.call("POST", "/api/deposit-addresses", input);
  }

  /**
   * A subscription the subscriber pays into: no allowance, nothing pulled. Send them to
   * `manageUrl(subscription)`; check `active` (or wait for "subscription.paid") before serving them.
   */
  createSubscription(input: {
    customerRef: string;
    asset?: string;
    price: string;
    periodDays?: number;
    webhookUrl?: string;
  }): Promise<Subscription> {
    return this.call("POST", "/api/subscriptions", input);
  }

  getSubscription(id: string): Promise<Subscription> {
    return this.call("GET", `/api/subscriptions/${encodeURIComponent(id)}`);
  }

  /** Full URL of the subscriber's page. */
  manageUrl(subscription: Pick<Subscription, "managePath">): string {
    return `${this.base}${subscription.managePath}`;
  }

  /** Opens a prepaid tab: fund `payTo` once, then pay per request from it with `tabFetch`. */
  openTab(): Promise<{ id: string; token: string; payTo: string; balance: string } & Json> {
    return this.call("POST", "/api/tabs");
  }

  getTab(id: string, token: string): Promise<Json> {
    return this.call("GET", `/api/tabs/${encodeURIComponent(id)}`, undefined, `Tab ${token}`);
  }

  /** Closes the tab and refunds what was not spent to the address that funded it. */
  closeTab(id: string, token: string): Promise<Json> {
    return this.call("POST", `/api/tabs/${encodeURIComponent(id)}/close`, undefined, `Tab ${token}`);
  }

  /** A `fetch` that pays each request from the tab's balance. */
  tabFetch(token: string): typeof globalThis.fetch {
    return (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Tab ${token}`);
      return this.doFetch(input, { ...init, headers });
    };
  }
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const crc16 = (data: Uint8Array): number => {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
};
const b32encode = (data: Uint8Array): string => {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + B32[(value << (5 - bits)) & 31] : out;
};
const b32decode = (text: string): Uint8Array => {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new WPayError(400, "INVALID_CONTRACT_ID", "not a Stellar address");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
};
/** Stellar strkey: base32(version byte, payload, CRC16-XModem of both, low byte first). */
const strkey = (version: number, payload: Uint8Array): string => {
  const body = Uint8Array.from([version, ...payload]);
  const crc = crc16(body);
  return b32encode(Uint8Array.from([...body, crc & 255, crc >>> 8]));
};
const VERSION_CONTRACT = 2 << 3; // C...
const VERSION_MUXED_CONTRACT = 22 << 3; // W... (CAP-84)

/**
 * The payment address for an order, computed here with no call to the W-Pay server: use it to
 * print invoices in bulk, or to keep issuing addresses while the server is unreachable. Register
 * the same reference with `createInvoice({ ..., derived: true })` (or `createDepositAddress`)
 * before the customer pays: a payment to an address the server does not know yet is sent back.
 *
 * `treasuryContractId` is the server's treasury (`GET /api/config`); `addressKey` ("wak_...") is
 * shown once at signup. Keep it secret: it is what stops others from predicting your addresses.
 */
export const deriveAddress = (input: { treasuryContractId: string; addressKey: string; orderRef: string }): { wAddress: string; muxedId: string } => {
  const raw = b32decode(input.treasuryContractId);
  const contract = raw.subarray(1, 33);
  if (raw.length !== 35 || raw[0] !== VERSION_CONTRACT || strkey(VERSION_CONTRACT, contract) !== input.treasuryContractId) {
    throw new WPayError(400, "INVALID_CONTRACT_ID", "treasuryContractId must be a valid C... contract address");
  }
  const mac = createHmac("sha256", input.addressKey).update(`${input.treasuryContractId}\n${input.orderRef.trim()}`).digest();
  let id = mac.readBigUInt64BE(0);
  if (id === 0n) id = 1n;
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(id);
  return { wAddress: strkey(VERSION_MUXED_CONTRACT, Uint8Array.from([...contract, ...idBytes])), muxedId: id.toString() };
};

/**
 * True when `signature` (the `X-Signature-256` header) is the HMAC-SHA256 of the RAW request body
 * under your webhook secret. Verify the bytes you received, before parsing them as JSON.
 */
export const verifyWebhook = (secret: string | undefined, rawBody: string | Uint8Array, signature: string | string[] | undefined): boolean => {
  if (!secret || typeof signature !== "string") return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
};

/** Verifies and parses a webhook delivery in one step. Throws if the signature does not match. */
export const parseWebhook = (secret: string | undefined, rawBody: string | Uint8Array, signature: string | string[] | undefined): WebhookEvent => {
  if (!verifyWebhook(secret, rawBody, signature)) throw new WPayError(401, "BAD_SIGNATURE", "webhook signature does not match");
  return JSON.parse(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8")) as WebhookEvent;
};
