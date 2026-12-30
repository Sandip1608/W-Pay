import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { Address, Keypair, StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { addressSubject, guardianMessage, periodSubject } from "../src/guardian";
import { createApp } from "../src/server";
import { proveSolvency, type SolvencyReader, units } from "../src/solvency";

process.env.LOG_SILENT = "1";
delete process.env.TREASURY_ADMIN_SECRET;
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;

const contract = () => StrKey.encodeContract(crypto.randomBytes(32));
const account = () => Keypair.random().publicKey();
const TREASURY = contract();
const XLM = contract();
const USDC = contract();
const seller = account();
const platform = account();
const buyer = account();

interface Inv {
  token: string;
  recipients: [string, number][];
  credited: bigint;
  paid_out: bigint;
  refunded: bigint;
  earned: bigint;
}

/** A treasury as the contract would report it, read through the same calls the real reader makes. */
const fakeChain = (p: {
  invoices: Record<string, Inv>;
  eventIds: string[];
  solvency?: Record<string, { held: bigint; allocated: bigint; pending: bigint }>;
  balances?: Record<string, { held: bigint; allocated: bigint }>;
  guardian?: Buffer;
  allRulesGuarded?: boolean;
  paidBy?: Record<string, bigint>;
}): SolvencyReader => ({
  creditedIds: async () => ({ ids: p.eventIds, searchedFrom: "2026-12-23T00:00:00.000Z" }),
  view: async (method: string, ...args: xdr.ScVal[]) => {
    const a = args.map((x) => scValToNative(x));
    switch (method) {
      case "invoice":
        return p.invoices[String(a[0])];
      case "solvency":
        return p.solvency ? p.solvency[a[0] as string] : undefined;
      case "balance":
        return p.balances?.[a[0] as string]?.held ?? 0n;
      case "allocated":
        return p.balances?.[a[0] as string]?.allocated ?? 0n;
      case "paid_by":
        return p.paidBy?.[`${a[0]}:${a[1]}`] ?? 0n;
      case "admin":
      case "operator":
        return platform;
      case "watchtower":
        return seller;
      case "guardian":
        return p.guardian;
      case "guardian_nonce":
        return 2n;
      case "reclaim_after":
        return 1_209_600n;
      case "last_seen":
        return 1_798_524_316n;
      case "address_subject":
        if (p.allRulesGuarded) return new Uint8Array(32);
        throw new Error("non-existent contract function");
      default:
        throw new Error(`unexpected call ${method}`);
    }
  },
});

const sale = (token: string, credited: bigint, paidOut: bigint, refunded: bigint, earned: bigint): Inv => ({
  token,
  recipients: [
    [seller, 9500],
    [platform, 500],
  ],
  credited,
  paid_out: paidOut,
  refunded,
  earned,
});

const assets = [
  { code: "XLM", contract: XLM },
  { code: "USDC", contract: USDC },
];

test("units prints stroops as asset units without trailing zeros", () => {
  assert.equal(units(289_397_728n), "28.9397728");
  assert.equal(units(4_000_000n), "0.4");
  assert.equal(units(10_000_000n), "1");
  assert.equal(units(-5n), "-0.0000005");
});

test("a solvent treasury whose invoices add up to its total: every liability is listed", async () => {
  const r = await proveSolvency(
    fakeChain({
      invoices: {
        "1": sale(XLM, 100_000_000n, 0n, 0n, 100_000_000n), // paid, not yet paid out
        "2": sale(XLM, 50_000_000n, 50_000_000n, 0n, 50_000_000n), // done: holds nothing
        "3": sale(XLM, 30_000_000n, 0n, 10_000_000n, 0n), // partly refunded, nothing earned yet
        "4": sale(USDC, 4_000_000n, 0n, 0n, 4_000_000n),
      },
      eventIds: ["1", "2", "3", "4"],
      solvency: {
        [XLM]: { held: 150_000_000n, allocated: 120_000_000n, pending: 5_000_000n },
        [USDC]: { held: 4_200_000n, allocated: 4_000_000n, pending: 0n },
      },
    }),
    { treasury: TREASURY, assets },
  );
  const [xlm, usdc] = r.assets;
  assert.deepEqual(
    { held: xlm?.held, allocated: xlm?.allocated, pending: xlm?.pending, spare: xlm?.spare, solvent: xlm?.solvent },
    { held: "15", allocated: "12", pending: "0.5", spare: "2.5", solvent: true },
  );
  assert.equal(xlm?.invoicesHold, "12");
  assert.equal(xlm?.invoiceCount, 3);
  assert.equal(xlm?.reconciled, true);
  assert.equal(usdc?.reconciled, true);
  // Only invoices that still hold money are liabilities, with what their sellers are owed.
  assert.deepEqual(
    r.liabilities.map((l) => [l.id, l.asset, l.holds, l.owedToRecipients]),
    [
      ["1", "XLM", "10", "10"],
      ["3", "XLM", "2", "0"],
      ["4", "USDC", "0.4", "0.4"],
    ],
  );
});

test("an invoice missing from the list shows: the sum falls short of the contract's total", async () => {
  const r = await proveSolvency(
    fakeChain({
      invoices: { "1": sale(XLM, 100_000_000n, 0n, 0n, 0n), "9": sale(XLM, 20_000_000n, 0n, 0n, 0n) },
      eventIds: ["1"], // the event for 9 is gone and nobody else named it
      solvency: { [XLM]: { held: 120_000_000n, allocated: 120_000_000n, pending: 0n } },
    }),
    { treasury: TREASURY, assets: [{ code: "XLM", contract: XLM }] },
  );
  assert.equal(r.assets[0]?.reconciled, false);
  assert.equal(r.assets[0]?.invoicesHold, "10");
  // The server's own ids fill the gap, and say how many they added.
  const withServer = await proveSolvency(
    fakeChain({
      invoices: { "1": sale(XLM, 100_000_000n, 0n, 0n, 0n), "9": sale(XLM, 20_000_000n, 0n, 0n, 0n) },
      eventIds: ["1"],
      solvency: { [XLM]: { held: 120_000_000n, allocated: 120_000_000n, pending: 0n } },
    }),
    { treasury: TREASURY, assets: [{ code: "XLM", contract: XLM }], extraIds: ["1", "9", "77"] },
  );
  assert.equal(withServer.assets[0]?.reconciled, true);
  assert.equal(withServer.invoiceIdsFromServer, 2);
});

test("holding less than it owes is reported as short", async () => {
  const r = await proveSolvency(
    fakeChain({
      invoices: { "1": sale(XLM, 100_000_000n, 0n, 0n, 0n) },
      eventIds: ["1"],
      solvency: { [XLM]: { held: 90_000_000n, allocated: 100_000_000n, pending: 0n } },
    }),
    { treasury: TREASURY, assets: [{ code: "XLM", contract: XLM }] },
  );
  assert.equal(r.assets[0]?.solvent, false);
  assert.equal(r.assets[0]?.spare, "-1");
});

test("older code without solvency() is read through balance and allocated", async () => {
  const r = await proveSolvency(
    fakeChain({
      invoices: { "1": sale(XLM, 100_000_000n, 0n, 0n, 0n) },
      eventIds: ["1"],
      balances: { [XLM]: { held: 110_000_000n, allocated: 100_000_000n } },
    }),
    { treasury: TREASURY, assets: [{ code: "XLM", contract: XLM }] },
  );
  assert.deepEqual([r.assets[0]?.pending, r.assets[0]?.spare, r.assets[0]?.reconciled], [null, "1", true]);
  assert.deepEqual(r.governance.guardianGuards, []);
});

test("governance says what the post-quantum guardian guards on this code", async () => {
  const guardian = crypto.randomBytes(32);
  const old = await proveSolvency(fakeChain({ invoices: {}, eventIds: [], guardian, solvency: {} }), {
    treasury: TREASURY,
    assets: [],
  });
  assert.deepEqual(old.governance.guardianGuards, ["code"]);
  const now = await proveSolvency(fakeChain({ invoices: {}, eventIds: [], guardian, allRulesGuarded: true, solvency: {} }), {
    treasury: TREASURY,
    assets: [],
  });
  assert.equal(now.governance.guardian, guardian.toString("hex"));
  assert.deepEqual(now.governance.guardianGuards, ["code", "operator", "watchtower", "waiting period", "guardian"]);
  assert.equal(now.governance.reclaimAfterSeconds, 1_209_600);
  assert.equal(now.governance.operator, platform);
});

test("the guardian's subjects match what the contract hashes", () => {
  // SHA-256 of the address as XDR: 32 bytes, different per address, the same every time.
  assert.equal(addressSubject(seller).length, 32);
  assert.ok(addressSubject(seller).equals(addressSubject(seller)));
  assert.ok(!addressSubject(seller).equals(addressSubject(platform)));
  // A period: the seconds, big-endian, in the last eight bytes.
  assert.equal(periodSubject(3600n).toString("hex"), `${"00".repeat(28)}00000e10`);
  // And the message they are signed into has the usual 113 bytes.
  assert.equal(guardianMessage("Test SDF Network ; September 2015", TREASURY, 0n, 4, addressSubject(seller)).length, 113);
  assert.ok(new Address(seller));
});

// The HTTP side, against the same fake chain.
const server = createApp(
  loadConfig({
    TREASURY_CONTRACT_ID: TREASURY,
    DEMO_ASSET_CONTRACT_ID: XLM,
    USDC_CONTRACT_ID: "",
    DB_PATH: ":memory:",
    STELLAR_RPC_URL: "http://127.0.0.1:9",
    PORT: "0",
  }),
  {
    solvencyReader: fakeChain({
      invoices: { "1": sale(XLM, 100_000_000n, 0n, 0n, 60_000_000n) },
      eventIds: ["1"],
      solvency: { [XLM]: { held: 100_000_000n, allocated: 100_000_000n, pending: 0n } },
      paidBy: { [`1:${buyer}`]: 100_000_000n },
    }),
    tryRuleChanges: async () => [{ call: "set_watchtower(stranger)", refusedWith: 12 }],
  },
);
let base = "";
before(async () => {
  base = `http://127.0.0.1:${await server.start()}`;
});
after(async () => server.stop());

test("GET /api/public/solvency serves the check, and /solvency the page", async () => {
  const res = await fetch(`${base}/api/public/solvency`);
  assert.equal(res.status, 200);
  const r = (await res.json()) as { assets: { asset: string; solvent: boolean; reconciled: boolean }[]; treasury: string };
  assert.equal(r.treasury, TREASURY);
  assert.deepEqual(r.assets, [
    {
      asset: "XLM",
      contract: XLM,
      held: "10",
      allocated: "10",
      pending: "0",
      spare: "0",
      solvent: true,
      invoicesHold: "10",
      invoiceCount: 1,
      reconciled: true,
    },
  ]);
  const page = await fetch(`${base}/solvency`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Check it yourself/);
});

test("an address sees what it is owed as a seller and as a buyer", async () => {
  const asSeller = (await (await fetch(`${base}/api/public/solvency/address/${seller}`)).json()) as {
    asRecipient: { id: string; share: number; invoiceOwesRecipients: string }[];
    asPayer: unknown[];
  };
  assert.deepEqual(asSeller.asRecipient, [{ id: "1", asset: "XLM", share: 95, invoiceOwesRecipients: "6" }]);
  assert.deepEqual(asSeller.asPayer, []);
  const asBuyer = (await (await fetch(`${base}/api/public/solvency/address/${buyer}`)).json()) as {
    asPayer: { id: string; amount: string; asset: string }[];
  };
  assert.deepEqual(asBuyer.asPayer, [{ id: "1", amount: "10", asset: "XLM" }]);
  assert.equal((await fetch(`${base}/api/public/solvency/address/not-an-address`)).status, 400);
});
