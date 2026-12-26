import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { deriveAddress } from "../sdk";
import { derivedMuxedId } from "../src/derive";
import { decodeWAddress, encodeWAddress } from "../src/stellar";

const contract = (): string => StrKey.encodeContract(crypto.randomBytes(32));

test("the SDK derives, with no Stellar library, exactly the address the server derives", () => {
  for (let i = 0; i < 200; i++) {
    const treasuryContractId = contract();
    const addressKey = `wak_${crypto.randomBytes(32).toString("base64url")}`;
    const orderRef = `ORDER-${crypto.randomBytes(1 + (i % 20)).toString("hex")}`;
    const mine = deriveAddress({ treasuryContractId, addressKey, orderRef });
    const id = derivedMuxedId(addressKey, treasuryContractId, orderRef);
    assert.equal(mine.muxedId, id.toString());
    assert.equal(mine.wAddress, encodeWAddress(treasuryContractId, id));
    assert.deepEqual(decodeWAddress(mine.wAddress), { contractId: treasuryContractId, muxedId: id });
  }
});

test("the address depends on the key, the treasury and the reference, and on nothing else", () => {
  const base = { treasuryContractId: contract(), addressKey: "wak_one", orderRef: "INV-2027-0001" };
  const a = deriveAddress(base).wAddress;
  assert.equal(deriveAddress({ ...base }).wAddress, a);
  assert.equal(deriveAddress({ ...base, orderRef: "  INV-2027-0001 " }).wAddress, a); // the server trims references too
  assert.notEqual(deriveAddress({ ...base, orderRef: "INV-2027-0002" }).wAddress, a);
  assert.notEqual(deriveAddress({ ...base, addressKey: "wak_two" }).wAddress, a);
  assert.notEqual(deriveAddress({ ...base, treasuryContractId: contract() }).wAddress, a);
});

test("a treasury id that is not a valid C... address is refused", () => {
  const good = contract();
  const typo = `${good.slice(0, 20)}${good[20] === "A" ? "B" : "A"}${good.slice(21)}`;
  for (const treasuryContractId of ["", "nope", typo, crypto.randomBytes(8).toString("hex"), `G${good.slice(1)}`]) {
    assert.throws(
      () => deriveAddress({ treasuryContractId, addressKey: "k", orderRef: "x" }),
      /C\.\.\. contract address|not a Stellar address/,
    );
  }
});
