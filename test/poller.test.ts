import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, test } from "node:test";
import { Address, Keypair, nativeToScVal, StrKey, type xdr } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { type InvoiceKind, openDb } from "../src/db";
import { computeStatus, createPoller, cursorLedger, refundFor } from "../src/poller";
import { encodeWAddress } from "../src/stellar";
import { createWebhookDispatcher, verifySignature } from "../src/webhook";

process.env.LOG_SILENT = "1";

test("computeStatus follows the received/expected rules", () => {
  assert.equal(computeStatus(0n, 10n), "PENDING");
  assert.equal(computeStatus(1n, 10n), "UNDERPAID");
  assert.equal(computeStatus(9n, 10n), "UNDERPAID");
  assert.equal(computeStatus(10n, 10n), "PAID");
  assert.equal(computeStatus(11n, 10n), "OVERPAID");
});

test("cursorLedger reads the ledger from the high 32 bits of the TOID", () => {
  assert.equal(cursorLedger(`${(6432820n << 32n).toString()}-0`), 6432820);
  assert.equal(cursorLedger("0027628863190204415-4294967295"), 6432845);
  assert.equal(cursorLedger("garbage"), undefined);
  assert.equal(cursorLedger(""), undefined);
});

test("refundFor returns the excess of an overpayment and everything for uncredited deposits", () => {
  const base = { assetKnown: true, receivedBefore: 0n, expected: 100n, min: 5n };
  assert.equal(refundFor({ ...base, match: "MATCHED", amount: 100n }), undefined);
  assert.equal(refundFor({ ...base, match: "MATCHED", amount: 60n }), undefined);
  assert.deepEqual(refundFor({ ...base, match: "MATCHED", amount: 150n }), { amount: 50n, reason: "OVERPAYMENT" });
  assert.deepEqual(refundFor({ ...base, match: "MATCHED", amount: 30n, receivedBefore: 90n }), { amount: 20n, reason: "OVERPAYMENT" });
  // Already over: only the new deposit is excess, earlier excess was handled by its own event.
  assert.deepEqual(refundFor({ ...base, match: "MATCHED", amount: 10n, receivedBefore: 120n }), { amount: 10n, reason: "OVERPAYMENT" });
  assert.deepEqual(refundFor({ ...base, match: "UNKNOWN_MUXED_ID", amount: 70n }), { amount: 70n, reason: "UNKNOWN_INVOICE" });
  assert.deepEqual(refundFor({ ...base, match: "ASSET_MISMATCH", amount: 70n }), { amount: 70n, reason: "WRONG_ASSET" });
  assert.deepEqual(refundFor({ ...base, match: "EXPIRED", amount: 70n }), { amount: 70n, reason: "EXPIRED" });
  // Never refund in a token we do not know is real, a bare C... top-up, or dust below the minimum.
  assert.equal(refundFor({ ...base, match: "UNKNOWN_MUXED_ID", amount: 70n, assetKnown: false }), undefined);
  assert.equal(refundFor({ ...base, match: "ASSET_MISMATCH", amount: 70n, assetKnown: false }), undefined);
  assert.equal(refundFor({ ...base, match: "NO_MUXED_ID", amount: 70n }), undefined);
  assert.equal(refundFor({ ...base, match: "MATCHED", amount: 104n }), undefined);
  assert.equal(refundFor({ ...base, match: "UNKNOWN_MUXED_ID", amount: 4n }), undefined);
});

/* ── poller against a fake RPC that serves the same page of events on every call ── */

const randomContract = (): string => StrKey.encodeContract(crypto.randomBytes(32));
const TREASURY = randomContract();
const ASSET = randomContract();
const OTHER_ASSET = randomContract();
const PAYER = Keypair.random().publicKey();
const SECRET = "test-secret";
const LEDGER = 1000;

const b64 = (v: xdr.ScVal): string => v.toXDR("base64");
const muxedData = (amount: bigint, id: bigint): xdr.ScVal =>
  nativeToScVal({ amount, to_muxed_id: id }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });

let seq = 0;
const transferEvent = (opts: { contract?: string; to?: string; value: xdr.ScVal }) => {
  const n = seq++;
  return {
    type: "contract",
    ledger: LEDGER,
    ledgerClosedAt: "2026-12-25T00:00:00Z",
    contractId: opts.contract ?? ASSET,
    id: `${((BigInt(LEDGER) << 32n) + BigInt(n)).toString().padStart(19, "0")}-0000000000`,
    pagingToken: `${((BigInt(LEDGER) << 32n) + BigInt(n)).toString().padStart(19, "0")}-0000000000`,
    operationIndex: 0,
    transactionIndex: n,
    inSuccessfulContractCall: true,
    txHash: crypto.randomBytes(32).toString("hex"),
    topic: [
      b64(nativeToScVal("transfer", { type: "symbol" })),
      b64(new Address(PAYER).toScVal()),
      b64(new Address(opts.to ?? TREASURY).toScVal()),
      b64(nativeToScVal("native")),
    ],
    value: b64(opts.value),
  };
};

const ids = {
  paid: 11n,
  under: 22n,
  over: 33n,
  split: 44n,
  wrongAsset: 55n,
  late: 66n,
  ghost: 999n,
  cust: 88n,
  tab: 101n,
  closedTab: 102n,
  sub: 303n,
};
const events = [
  transferEvent({ value: muxedData(100n, ids.paid) }),
  transferEvent({ value: muxedData(40n, ids.under) }),
  transferEvent({ value: muxedData(150n, ids.over) }),
  transferEvent({ value: muxedData(60n, ids.split) }),
  transferEvent({ value: muxedData(40n, ids.split) }),
  transferEvent({ contract: OTHER_ASSET, value: muxedData(100n, ids.wrongAsset) }), // look-alike token
  transferEvent({ value: muxedData(100n, ids.ghost) }), // no such invoice
  transferEvent({ value: nativeToScVal(100n, { type: "i128" }) }), // bare C..., no muxed id
  transferEvent({ to: randomContract(), value: muxedData(100n, ids.paid) }), // someone else's treasury
  transferEvent({ value: muxedData(100n, ids.late) }), // invoice expired before this ledger closed
  transferEvent({ value: muxedData(30n, ids.cust) }), // a customer's deposit address: every deposit counts
  transferEvent({ value: muxedData(70n, ids.cust) }),
  transferEvent({ value: muxedData(500n, ids.tab) }), // prepaid tab top-ups
  transferEvent({ value: muxedData(250n, ids.tab) }),
  transferEvent({ value: muxedData(100n, ids.closedTab) }), // a closed tab takes no more money
  transferEvent({ value: muxedData(30n, ids.sub) }), // a subscription at 50 per period: part payment,
  transferEvent({ value: muxedData(20n, ids.sub) }), // the rest of the first period,
  transferEvent({ value: muxedData(120n, ids.sub) }), // then two more periods and 20 towards the next
];

let getEventsCalls = 0;
const statusChanges: string[] = [];
const refundsQueued: number[] = [];
const hooks: { valid: boolean; body: { invoice: { orderRef: string; status: string; previousStatus: string } } }[] = [];

const rpcServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    if (req.url === "/hook") {
      const header = req.headers["x-signature-256"];
      hooks.push({
        valid: verifySignature(SECRET, raw, typeof header === "string" ? header : undefined),
        body: JSON.parse(raw.toString()),
      });
      res.writeHead(200).end("ok");
      return;
    }
    const { id, method } = JSON.parse(raw.toString()) as { id: number; method: string };
    let result: unknown;
    if (method === "getHealth") result = { status: "healthy", latestLedger: LEDGER + 5, oldestLedger: 1, ledgerRetentionWindow: 100000 };
    else if (method === "getEvents") {
      getEventsCalls++;
      result = { events, latestLedger: LEDGER + 5, cursor: `${((BigInt(LEDGER) << 32n) + 500n).toString().padStart(19, "0")}-0000000000` };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
});

const db = openDb(":memory:");
let stop: () => Promise<void>;
// Registers an invoice on an id after the fact and lets it claim deposits held for that id.
let registerLate: (ref: string, id: bigint, expected: bigint) => Promise<number>;

before(async () => {
  await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", r));
  const addr = rpcServer.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const mk = (
    ref: string,
    id: bigint,
    expected: bigint,
    webhook = false,
    expiresAt: string | null = null,
    kind: InvoiceKind = "invoice",
  ): void => {
    db.insertInvoice({
      id: ref,
      kind,
      order_ref: ref,
      asset_contract_id: ASSET,
      expected_amount: expected.toString(),
      muxed_id: id.toString(),
      w_address: encodeWAddress(TREASURY, id),
      webhook_url: webhook ? `${base}/hook` : null,
      expires_at: expiresAt,
    });
  };
  mk("paid", ids.paid, 100n, true);
  mk("under", ids.under, 100n);
  mk("over", ids.over, 100n);
  mk("split", ids.split, 100n, true);
  mk("wrongAsset", ids.wrongAsset, 100n);
  mk("untouched", 77n, 100n);
  mk("late", ids.late, 100n, false, "2020-01-01T00:00:00Z");
  mk("cust", ids.cust, 0n, true, null, "deposit");
  mk("tab", ids.tab, 0n, false, null, "tab");
  mk("closedTab", ids.closedTab, 0n, false, null, "tab");
  mk("sub", ids.sub, 0n, true, null, "deposit");
  db.insertSubscription("sub", "50", 30 * 86_400);
  db.insertTab("tab", "hash-1", null);
  db.insertTab("closedTab", "hash-2", null);
  db.closeTab("closedTab");

  const config = loadConfig({
    STELLAR_RPC_URL: base,
    TREASURY_CONTRACT_ID: TREASURY,
    WEBHOOK_SECRET: SECRET,
    POLL_INTERVAL_MS: "1000",
    DB_PATH: ":memory:",
    DEMO_ASSET_CONTRACT_ID: ASSET,
    USDC_CONTRACT_ID: "",
    AUTO_REFUND: "true",
    UNKNOWN_HOLD_MINUTES: "10",
    REFUND_MIN: "0.0000001",
    TREASURY_ADMIN_SECRET: Keypair.random().secret(),
  });
  const webhooks = createWebhookDispatcher(db, SECRET);
  const poller = createPoller(db, config, webhooks, {
    onStatusChange: (id, status) => statusChanges.push(`${id}:${status}`),
    onRefundQueued: (id) => refundsQueued.push(id), // queued only: nothing is submitted in this test
  });
  poller.start();
  // Let it poll at least twice: the second page is an exact replay of the first.
  for (let i = 0; i < 80 && getEventsCalls < 2; i++) await new Promise((r) => setTimeout(r, 100));
  await poller.stop();
  await webhooks.idle();
  registerLate = async (ref, id, expected) => {
    mk(ref, id, expected, true);
    const claimed = poller.claimHeld(ref);
    await webhooks.idle();
    return claimed;
  };
  stop = async () => {
    await new Promise<void>((r) => rpcServer.close(() => r()));
    db.close();
  };
});

after(async () => stop());

const invoice = (id: string) => {
  const row = db.getInvoice(id);
  assert.ok(row, id);
  return { status: row.status, received: row.received_amount };
};

test("poller saw the same page more than once", () => assert.ok(getEventsCalls >= 2));

test("matched transfers move invoices to the right status", () => {
  assert.deepEqual(invoice("paid"), { status: "PAID", received: "100" });
  assert.deepEqual(invoice("under"), { status: "UNDERPAID", received: "40" });
  assert.deepEqual(invoice("over"), { status: "OVERPAID", received: "150" });
});

test("several payments to one invoice accumulate", () => {
  assert.deepEqual(invoice("split"), { status: "PAID", received: "100" });
  assert.equal(db.eventsForInvoices(["split"]).length, 2);
});

test("replayed events are deduplicated by event id", () => {
  assert.equal(db.listEvents(100).length, 17); // 18 served, 1 not addressed to this treasury
  assert.deepEqual(invoice("paid"), { status: "PAID", received: "100" });
});

test("a transfer event from a different token contract credits nothing", () => {
  assert.deepEqual(invoice("wrongAsset"), { status: "PENDING", received: "0" });
  assert.equal(db.listEvents(100).filter((e) => e.match === "ASSET_MISMATCH").length, 1);
});

test("unknown ids and bare C... transfers are stored but not credited", () => {
  const all = db.listEvents(100);
  assert.equal(all.filter((e) => e.match === "UNKNOWN_MUXED_ID").length, 1);
  assert.equal(all.filter((e) => e.match === "NO_MUXED_ID").length, 1);
  assert.ok(all.filter((e) => e.match !== "MATCHED").every((e) => e.invoice_id === null));
  assert.deepEqual(invoice("untouched"), { status: "PENDING", received: "0" });
});

test("a payment that closes after the invoice expired is not credited", () => {
  assert.deepEqual(invoice("late"), { status: "PENDING", received: "0" });
  assert.deepEqual(
    db
      .listEvents(100)
      .filter((e) => e.match === "EXPIRED")
      .map((e) => e.to_muxed_id)
      .sort(),
    [ids.closedTab.toString(), ids.late.toString()],
  );
});

test("refunds are queued once per deposit, with the right amount and recipient", () => {
  const rows = db.sql.prepare("SELECT reason, amount, to_address, invoice_id, asset_contract_id FROM refunds ORDER BY reason").all() as {
    reason: string;
    amount: string;
    to_address: string;
    invoice_id: string | null;
    asset_contract_id: string;
  }[];
  assert.deepEqual(rows.map((r) => `${r.reason}:${r.amount}:${r.invoice_id}`).sort(), [
    "EXPIRED:100:closedTab",
    "EXPIRED:100:late",
    "OVERPAYMENT:50:over",
    "UNKNOWN_INVOICE:100:null",
  ]);
  assert.ok(rows.every((r) => r.to_address === PAYER && r.asset_contract_id === ASSET));
  assert.equal(refundsQueued.length, 4); // the replayed page queued nothing new
});

test("cursor is persisted after the page is applied", () => {
  assert.equal(cursorLedger(db.getState("events_cursor") ?? ""), LEDGER);
});

test("status-change hook fires once per change (and per deposit on a deposit address), after commit", () => {
  assert.deepEqual([...statusChanges].sort(), [
    "cust:PAID",
    "cust:PAID",
    "over:OVERPAID",
    "paid:PAID",
    "split:PAID",
    "split:UNDERPAID",
    "sub:PAID",
    "sub:PAID",
    "sub:PAID",
    "tab:PAID",
    "under:UNDERPAID",
  ]);
});

test("one signed webhook per status change, none on replay", () => {
  assert.ok(hooks.every((h) => h.valid));
  const seen = hooks.map((h) => `${h.body.invoice.orderRef}:${h.body.invoice.previousStatus}->${h.body.invoice.status}`).sort();
  assert.deepEqual(seen, [
    "cust:PAID->PAID",
    "cust:PENDING->PAID",
    "paid:PENDING->PAID",
    "split:PENDING->UNDERPAID",
    "split:UNDERPAID->PAID",
    "sub:PAID->PAID",
    "sub:PAID->PAID",
    "sub:PENDING->PAID",
  ]);
  assert.ok(db.listDeliveries(100).every((d) => d.status === "DELIVERED" && d.attempts === 1));
});

test("a deposit address credits every deposit in full and reports each one", () => {
  assert.deepEqual(invoice("cust"), { status: "PAID", received: "100" });
  const types = db
    .listDeliveries(100)
    .map((d) => JSON.parse(d.payload) as { type: string; invoice: { orderRef: string }; payment: { amount: string } })
    .filter((b) => b.invoice.orderRef === "cust");
  assert.deepEqual(types.map((b) => `${b.type}:${b.payment.amount}`).sort(), ["deposit.received:0.000003", "deposit.received:0.000007"]);
});

test("a subscription's deposits report where it stands after each payment", () => {
  assert.deepEqual(invoice("sub"), { status: "PAID", received: "170" });
  const bodies = db
    .listDeliveries(100)
    .map(
      (d) =>
        JSON.parse(d.payload) as {
          type: string;
          invoice: { orderRef: string };
          payment: { amount: string };
          subscription?: { periodsPaid: number; credit: string; dueForNextPeriod: string; paidThrough: string | null };
        },
    )
    .filter((b) => b.invoice.orderRef === "sub");
  assert.ok(bodies.every((b) => b.type === "subscription.paid"));
  const seen = bodies.map((b) => `${b.payment.amount}:${b.subscription?.periodsPaid}:${b.subscription?.credit}`).sort();
  assert.deepEqual(seen, ["0.000002:1:0", "0.000003:0:0.000003", "0.000012:3:0.000002"]);
  assert.equal(bodies.find((b) => b.subscription?.periodsPaid === 0)?.subscription?.paidThrough, null);
  assert.equal(bodies.find((b) => b.subscription?.periodsPaid === 3)?.subscription?.dueForNextPeriod, "0.000003");
});

test("a tab accumulates top-ups, remembers who funded it, and refuses money once closed", () => {
  assert.deepEqual(invoice("tab"), { status: "PAID", received: "750" });
  assert.equal(db.getTab("tab")?.refund_address, PAYER);
  assert.deepEqual(invoice("closedTab"), { status: "PENDING", received: "0" });
});

// Last on purpose: it changes rows the tests above look at.
test("a payment held for an unregistered address is credited when its owner registers the address", async () => {
  const held = db.sql.prepare("SELECT reason, hold_until FROM refunds").all() as { reason: string; hold_until: string | null }[];
  // Only the payment to an address nobody knew is held; every other refund goes at once.
  for (const r of held) assert.equal(r.hold_until !== null, r.reason === "UNKNOWN_INVOICE", r.reason);
  const hold = held.find((r) => r.reason === "UNKNOWN_INVOICE")?.hold_until ?? "";
  assert.ok(Date.parse(hold) > Date.now() + 9 * 60_000 && Date.parse(hold) <= Date.now() + 10 * 60_000);
  assert.deepEqual(db.maturedHeldRefunds(), []);

  const creditsBefore = db.pendingCredits().length;
  const queuedBefore = refundsQueued.length;
  // 100 had been sent to the unknown id; its owner now registers an invoice of 60 there.
  assert.equal(await registerLate("ghostOwner", ids.ghost, 60n), 1);
  assert.deepEqual(invoice("ghostOwner"), { status: "OVERPAID", received: "100" });

  const refunds = db.sql
    .prepare("SELECT reason, amount, invoice_id, hold_until FROM refunds WHERE reason IN ('UNKNOWN_INVOICE','OVERPAYMENT')")
    .all() as {
    reason: string;
    amount: string;
    invoice_id: string | null;
    hold_until: string | null;
  }[];
  // The whole-amount refund is gone; only the 40 above the price goes back, without a hold.
  assert.deepEqual(refunds.map((r) => `${r.reason}:${r.amount}:${r.invoice_id}:${r.hold_until}`).sort(), [
    "OVERPAYMENT:40:ghostOwner:null",
    "OVERPAYMENT:50:over:null",
  ]);
  assert.equal(refundsQueued.length, queuedBefore + 1);
  const event = db.eventsForInvoices(["ghostOwner"]);
  assert.deepEqual(
    event.map((e) => `${e.match}:${e.amount}`),
    ["MATCHED:100"],
  );
  // It is reported to the treasury contract and to the merchant like any other payment.
  assert.equal(db.pendingCredits().length, creditsBefore + 1);
  assert.ok(statusChanges.includes("ghostOwner:OVERPAID"));
  assert.ok(hooks.some((h) => h.valid && h.body.invoice.orderRef === "ghostOwner" && h.body.invoice.status === "OVERPAID"));

  // Nothing is left to claim a second time.
  assert.equal(db.heldEvents(ids.ghost.toString()).length, 0);
});

test("a held deposit whose refund has already started cannot be claimed", () => {
  const eventId = "held-but-started";
  db.insertEvent({
    id: eventId,
    invoice_id: null,
    match: "UNKNOWN_MUXED_ID",
    tx_hash: "ab".repeat(32),
    ledger: LEDGER,
    ledger_closed_at: new Date().toISOString(),
    asset_contract_id: ASSET,
    from_address: PAYER,
    amount: "70",
    to_muxed_id: "424242",
  });
  const refundId = db.insertRefund({
    event_id: eventId,
    invoice_id: null,
    reason: "UNKNOWN_INVOICE",
    asset_contract_id: ASSET,
    to_address: PAYER,
    amount: "70",
    hold_until: new Date(Date.now() - 1000).toISOString(),
  });
  assert.ok(refundId !== undefined);
  // Its hold is over, so the refunder picks it up and claims it for sending.
  assert.deepEqual(
    db.maturedHeldRefunds().map((r) => r.id),
    [refundId],
  );
  assert.equal(db.markRefundAttempted(refundId), true);
  assert.equal(db.heldEvents("424242").length, 0);
  assert.equal(db.claimHeldEvent(eventId, "paid"), false);
  assert.equal(db.getRefund(refundId)?.status, "PENDING"); // still going back to the payer
});
