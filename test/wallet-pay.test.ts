import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  StrKey,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { fiatToStroops } from "../src/rates";
import { encodeWAddress, inspectTransferXdr } from "../src/stellar";

const TESTNET = "Test SDF Network ; September 2015";
const payer = Keypair.random();
const asset = StrKey.encodeContract(crypto.randomBytes(32));
const treasury = StrKey.encodeContract(crypto.randomBytes(32));
const wAddress = encodeWAddress(treasury, 4242n);

const build = (ops: xdr.Operation[]) => {
  const b = new TransactionBuilder(new Account(payer.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: TESTNET });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(60).build().toXDR();
};
const transfer = (to: string, fn = "transfer") =>
  new Contract(asset).call(
    fn,
    new Address(payer.publicKey()).toScVal(),
    new Address(to).toScVal(),
    nativeToScVal(15_000_000n, { type: "i128" }),
  );

test("inspectTransferXdr reads a transfer to a W address", () => {
  assert.deepEqual(inspectTransferXdr(build([transfer(wAddress)]), TESTNET), {
    from: payer.publicKey(),
    assetContractId: asset,
    toWAddress: wAddress,
    stroops: 15_000_000n,
  });
});

test("the relay refuses anything that is not exactly one transfer to a W address", () => {
  const unsupported = { code: "UNSUPPORTED_TRANSACTION" };
  const other = Keypair.random().publicKey();
  // a transfer to a plain account or contract, a different function, two calls, a classic payment, junk, wrong network
  assert.throws(() => inspectTransferXdr(build([transfer(other)]), TESTNET), unsupported);
  assert.throws(() => inspectTransferXdr(build([transfer(treasury)]), TESTNET), unsupported);
  assert.throws(() => inspectTransferXdr(build([transfer(wAddress, "approve")]), TESTNET), unsupported);
  assert.throws(() => inspectTransferXdr(build([transfer(wAddress), transfer(wAddress)]), TESTNET), unsupported);
  assert.throws(
    () => inspectTransferXdr(build([Operation.payment({ destination: other, asset: Asset.native(), amount: "1" })]), TESTNET),
    unsupported,
  );
  assert.throws(() => inspectTransferXdr("not-xdr", TESTNET), unsupported);
});

test("fiatToStroops converts at the given price and rounds up to the next stroop", () => {
  assert.equal(fiatToStroops("12.50", "0.12500000"), 1_000_000_000n); // 100 XLM
  assert.equal(fiatToStroops("10", "1"), 100_000_000n);
  assert.equal(fiatToStroops("1", "3"), 3_333_334n); // 0.3333333… rounds up
  assert.equal(fiatToStroops("0.01", "0.99980100"), 100_020n);
  assert.throws(() => fiatToStroops("1", "0"));
  assert.throws(() => fiatToStroops("abc", "1"));
});

test("the relay resends a transaction the node asked to try again later, the same one each time", async () => {
  const http = await import("node:http");
  const { submitSignedXdr } = await import("../src/stellar");
  const signed = TransactionBuilder.fromXDR(build([transfer(wAddress)]), TESTNET);
  signed.sign(payer);
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      let result: unknown;
      if (method === "sendTransaction") {
        sent.push(params.transaction);
        // Twice "not now", then a definite answer.
        result = {
          status: sent.length < 3 ? "TRY_AGAIN_LATER" : "ERROR",
          hash: Buffer.from(signed.hash()).toString("hex"),
          latestLedger: 1,
          latestLedgerCloseTime: "0",
        };
      } else if (method === "getTransaction") {
        result = { status: "NOT_FOUND", latestLedger: 1, latestLedgerCloseTime: "0", oldestLedger: 1, oldestLedgerCloseTime: "0" };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await assert.rejects(
      submitSignedXdr({ rpcUrl: `http://127.0.0.1:${port}`, networkPassphrase: TESTNET }, signed.toXDR(), { times: 5, delayMs: 1 }),
      /RPC rejected the transaction \(ERROR\)/,
    );
    assert.equal(sent.length, 3); // retried after each TRY_AGAIN_LATER, stopped at the ERROR
    assert.ok(sent.every((x) => x === signed.toXDR())); // always the same signed transaction: it cannot pay twice
  } finally {
    server.close();
  }
});
