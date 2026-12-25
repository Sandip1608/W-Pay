import assert from "node:assert/strict";
import { test } from "node:test";
import { hash, StrKey } from "@stellar/stellar-sdk";
import { decodeWAddress, deriveContractId, encodeWAddress, fromStroops, isValidWAddress, toStroops, UINT64_MAX } from "../src/stellar";

const TREASURY = "CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U";
const TESTNET = "Test SDF Network ; September 2015";

test("encodeWAddress matches a known testnet vector", () => {
  assert.equal(encodeWAddress(TREASURY, 6197961382652642547n), "WANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EVQDSUFBBGME6PRDU");
});

test("W address round-trips for boundary ids", () => {
  for (const id of [0n, 1n, 2n ** 53n + 1n, UINT64_MAX]) {
    const w = encodeWAddress(TREASURY, id);
    assert.ok(isValidWAddress(w));
    assert.deepEqual(decodeWAddress(w), { contractId: TREASURY, muxedId: id });
  }
});

test("encodeWAddress rejects out-of-range ids and non-contract bases", () => {
  assert.throws(() => encodeWAddress(TREASURY, -1n), { code: "INVALID_MUXED_ID" });
  assert.throws(() => encodeWAddress(TREASURY, UINT64_MAX + 1n), { code: "INVALID_MUXED_ID" });
  assert.throws(() => encodeWAddress("GC23QT6ZFYZB7I57VLKTAOGQABQS7KVKT54QVTXTTZWNKU2DURDVROQB", 1n), { code: "INVALID_CONTRACT_ID" });
});

test("decodeWAddress rejects anything that is not a valid muxed contract strkey", () => {
  const w = encodeWAddress(TREASURY, 42n);
  const corrupted = `${w.slice(0, -1)}${w.endsWith("A") ? "B" : "A"}`; // breaks the CRC16
  for (const bad of ["", "W", "WNOTAREALADDRESS", TREASURY, corrupted, w.toLowerCase()]) {
    assert.equal(isValidWAddress(bad), false, bad);
    assert.throws(() => decodeWAddress(bad), { code: "INVALID_W_ADDRESS" });
  }
});

test("toStroops parses decimals with up to 7 places", () => {
  assert.equal(toStroops("1"), 10_000_000n);
  assert.equal(toStroops("1.5"), 15_000_000n);
  assert.equal(toStroops("0.0000001"), 1n);
  assert.equal(toStroops(" 12.25 "), 122_500_000n);
  assert.equal(toStroops("99999999999999999999"), 99999999999999999999n * 10_000_000n);
});

test("toStroops rejects malformed amounts", () => {
  for (const bad of ["", "-1", "1e3", "1.00000001", ".5", "1.", "abc", "1,5"]) {
    assert.throws(() => toStroops(bad), { code: "INVALID_AMOUNT" }, bad);
  }
});

test("fromStroops formats and round-trips", () => {
  assert.equal(fromStroops(0n), "0");
  assert.equal(fromStroops(1n), "0.0000001");
  assert.equal(fromStroops(15_000_000n), "1.5");
  assert.equal(fromStroops("20000000"), "2");
  assert.equal(fromStroops(-5_000_000n), "-0.5");
  for (const s of ["1", "0.5", "123.4567891", "7.3"]) assert.equal(fromStroops(toStroops(s)), s);
});

test("deriveContractId reproduces the address the treasury was actually deployed to", () => {
  const deployer = "GC23QT6ZFYZB7I57VLKTAOGQABQS7KVKT54QVTXTTZWNKU2DURDVROQB";
  // v1 treasury (salt "w-pay-treasury") and the current one with split payouts ("w-pay-treasury-v2").
  const derived = deriveContractId(deployer, hash(Buffer.from("w-pay-treasury")), TESTNET);
  assert.equal(derived, TREASURY);
  assert.equal(
    deriveContractId(deployer, hash(Buffer.from("w-pay-treasury-v2")), TESTNET),
    "CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3",
  );
  assert.ok(StrKey.isValidContract(derived));
  assert.notEqual(deriveContractId(deployer, hash(Buffer.from("other-salt")), TESTNET), TREASURY);
  assert.notEqual(
    deriveContractId(deployer, hash(Buffer.from("w-pay-treasury")), "Public Global Stellar Network ; September 2015"),
    TREASURY,
  );
});
