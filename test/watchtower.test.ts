import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { Contract, Keypair, nativeToScVal, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { toDeposit } from "../src/watchtower";

const contract = (): string => StrKey.encodeContract(crypto.randomBytes(32));
const TREASURY = contract();
const TOKEN = contract();
const payer = Keypair.random().publicKey();

/** A CAP-67 `transfer` event as the RPC returns it. */
const transfer = (p: { token?: string; to?: string; name?: string; value: xdr.ScVal }): rpc.Api.EventResponse =>
  ({
    id: "0027919022590873600-0000000000",
    type: "contract",
    ledger: 6500404,
    ledgerClosedAt: "2026-12-29T06:28:00Z",
    txHash: "ab".repeat(32),
    contractId: new Contract(p.token ?? TOKEN),
    topic: [
      nativeToScVal(p.name ?? "transfer", { type: "symbol" }),
      nativeToScVal(payer, { type: "address" }),
      nativeToScVal(p.to ?? TREASURY, { type: "address" }),
    ],
    value: p.value,
  }) as unknown as rpc.Api.EventResponse;
const amount = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const muxed = (n: bigint, id: bigint): xdr.ScVal =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: amount(n) }),
    new xdr.ScMapEntry({ key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: nativeToScVal(id, { type: "u64" }) }),
  ]);

test("a payment to a W... address is noted with the id, asset, sender and amount its transfer event carries", () => {
  const d = toDeposit(transfer({ value: muxed(15_000_000n, 4526464442550571894n) }), TREASURY, [TOKEN]);
  assert.deepEqual(
    { id: d?.muxedId, token: d?.token, from: d?.from, amount: d?.amount },
    { id: 4526464442550571894n, token: TOKEN, from: payer, amount: 15_000_000n },
  );
});

test("a transfer to the bare C... address is noted with id 0, so it can go back to its sender and nowhere else", () => {
  const d = toDeposit(transfer({ value: amount(7n) }), TREASURY, [TOKEN]);
  assert.deepEqual({ id: d?.muxedId, from: d?.from, amount: d?.amount }, { id: 0n, from: payer, amount: 7n });
});

test("an event from a contract that is not a watched token proves nothing and is ignored", () => {
  const value = muxed(15_000_000n, 1n);
  assert.equal(toDeposit(transfer({ token: contract(), value }), TREASURY, [TOKEN]), undefined);
  // Nor is a transfer to somewhere else, another kind of event, or a nonsense amount.
  assert.equal(toDeposit(transfer({ to: contract(), value }), TREASURY, [TOKEN]), undefined);
  assert.equal(toDeposit(transfer({ name: "mint", value }), TREASURY, [TOKEN]), undefined);
  assert.equal(toDeposit(transfer({ value: amount(0n) }), TREASURY, [TOKEN]), undefined);
  assert.equal(toDeposit(transfer({ value: nativeToScVal("x", { type: "string" }) }), TREASURY, [TOKEN]), undefined);
});

test("errors the RPC client throws as plain objects are reported readably", async () => {
  const { describeError } = await import("../src/watchtower");
  assert.equal(describeError(new Error("boom")), "boom");
  assert.equal(
    describeError({ code: -32600, message: "startLedger must be within the retention window" }),
    "startLedger must be within the retention window (code -32600)",
  );
  assert.equal(describeError({ status: 429 }), '{"status":429}');
  assert.equal(describeError("plain"), "plain");
});
