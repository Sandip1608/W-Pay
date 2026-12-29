import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { addressPays, deriveAddress } from "../sdk";
import { derivedMuxedId } from "../src/derive";
import { boundMuxedId, decodeWAddress, encodeWAddress } from "../src/stellar";

const contract = (): string => StrKey.encodeContract(crypto.randomBytes(32));
const account = (): string => Keypair.random().publicKey();
/** One to four recipients, accounts and contracts mixed, whose shares add up to 10 000. */
const someTerms = (i: number): { to: string; bps: number }[] => {
  const shares = [[10_000], [9_750, 250], [8_750, 1_000, 250], [5_000, 2_500, 2_499, 1]][i % 4] ?? [10_000];
  return shares.map((bps, n) => ({ to: (i + n) % 3 === 0 ? contract() : account(), bps }));
};

test("the SDK derives, with no Stellar library, exactly the address the server derives", () => {
  for (let i = 0; i < 200; i++) {
    const treasuryContractId = contract();
    const addressKey = `wak_${crypto.randomBytes(32).toString("base64url")}`;
    const orderRef = `ORDER-${crypto.randomBytes(1 + (i % 20)).toString("hex")}`;
    const terms = someTerms(i);
    const mine = deriveAddress({ treasuryContractId, addressKey, orderRef, terms });
    const id = derivedMuxedId(addressKey, treasuryContractId, orderRef, terms);
    assert.equal(mine.muxedId, id.toString());
    assert.equal(mine.wAddress, encodeWAddress(treasuryContractId, id));
    assert.deepEqual(decodeWAddress(mine.wAddress), { contractId: treasuryContractId, muxedId: id });
  }
});

test("the address depends on the key, the treasury, the reference and who it pays, and on nothing else", () => {
  const merchant = account();
  const base = { treasuryContractId: contract(), addressKey: "wak_one", orderRef: "INV-2027-0001", terms: [{ to: merchant, bps: 10_000 }] };
  const a = deriveAddress(base).wAddress;
  assert.equal(deriveAddress({ ...base }).wAddress, a);
  assert.equal(deriveAddress({ ...base, orderRef: "  INV-2027-0001 " }).wAddress, a); // the server trims references too
  assert.notEqual(deriveAddress({ ...base, orderRef: "INV-2027-0002" }).wAddress, a);
  assert.notEqual(deriveAddress({ ...base, addressKey: "wak_two" }).wAddress, a);
  assert.notEqual(deriveAddress({ ...base, treasuryContractId: contract() }).wAddress, a);
  // Other recipients, other shares or another order of the same recipients are other addresses.
  const partner = account();
  assert.notEqual(deriveAddress({ ...base, terms: [{ to: partner, bps: 10_000 }] }).wAddress, a);
  const split = [
    { to: merchant, bps: 9_000 },
    { to: partner, bps: 1_000 },
  ];
  const b = deriveAddress({ ...base, terms: split }).wAddress;
  assert.notEqual(b, a);
  assert.notEqual(deriveAddress({ ...base, terms: [...split].reverse() }).wAddress, b);
  assert.notEqual(
    deriveAddress({
      ...base,
      terms: [
        { ...split[0], bps: 9_001 },
        { ...split[1], bps: 999 },
      ] as typeof split,
    }).wAddress,
    b,
  );
});

test("anyone can check that an address commits to the recipients it is said to pay", () => {
  const treasury = contract();
  for (let i = 0; i < 50; i++) {
    const terms = someTerms(i);
    const salt = crypto.randomBytes(32);
    const wAddress = encodeWAddress(treasury, boundMuxedId(terms, salt));
    assert.equal(addressPays({ wAddress, terms, salt: salt.toString("hex") }), true);
    // Not for a thief's terms, not with another salt, and not for another address.
    assert.equal(addressPays({ wAddress, terms: [{ to: account(), bps: 10_000 }], salt: salt.toString("hex") }), false);
    assert.equal(addressPays({ wAddress, terms, salt: crypto.randomBytes(32).toString("hex") }), false);
    assert.equal(addressPays({ wAddress: encodeWAddress(treasury, 42n), terms, salt: salt.toString("hex") }), false);
  }
  assert.equal(addressPays({ wAddress: "nope", terms: [], salt: "00" }), false);
});

test("a treasury id that is not a valid C... address is refused", () => {
  const good = contract();
  const typo = `${good.slice(0, 20)}${good[20] === "A" ? "B" : "A"}${good.slice(21)}`;
  for (const treasuryContractId of ["", "nope", typo, crypto.randomBytes(8).toString("hex"), `G${good.slice(1)}`]) {
    assert.throws(
      () => deriveAddress({ treasuryContractId, addressKey: "k", orderRef: "x", terms: [{ to: account(), bps: 10_000 }] }),
      /C\.\.\. contract address|not a Stellar address/,
    );
  }
});
