import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import {
  APPROVE_GUARDIAN,
  APPROVE_UPGRADE,
  guardianKey,
  guardianKeyHash,
  guardianMessage,
  guardianSign,
  guardianVerify,
  newGuardianSeed,
} from "../src/guardian";

const TESTNET = "Test SDF Network ; September 2015";
const TREASURY = "CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3";
const CODE = Buffer.alloc(32, 5);
const seed = "01".repeat(32);

test("the signed bytes are network id, treasury address as XDR, nonce, action, subject", () => {
  const message = guardianMessage(TESTNET, TREASURY, 7n, APPROVE_UPGRADE, CODE);
  assert.equal(message.length, 113);
  // sha256 of the testnet passphrase, as every Stellar tool computes the network id
  assert.equal(message.subarray(0, 32).toString("hex"), "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472");
  // ScVal::Address (18), ScAddress::Contract (1), then the 32-byte contract id
  assert.equal(message.subarray(32, 40).toString("hex"), "0000001200000001");
  assert.deepEqual(message.subarray(40, 72), Buffer.from(StrKey.decodeContract(TREASURY)));
  assert.equal(message.subarray(72, 80).toString("hex"), "0000000000000007");
  assert.equal(message[80], APPROVE_UPGRADE);
  assert.deepEqual(message.subarray(81), CODE);
});

test("the key has the sizes the contract's ML-DSA-65 check takes, and the same seed gives the same key", () => {
  const key = guardianKey(seed);
  assert.equal(key.length, 1952);
  assert.deepEqual(guardianKey(seed), key);
  assert.equal(guardianKeyHash(key).length, 32);
  assert.notDeepEqual(guardianKey(newGuardianSeed()), key);
  assert.equal(guardianSign(seed, guardianMessage(TESTNET, TREASURY, 0n, APPROVE_UPGRADE, CODE)).length, 3309);
});

test("a signature approves one message only: not another nonce, action, treasury, network or key", () => {
  const message = guardianMessage(TESTNET, TREASURY, 0n, APPROVE_UPGRADE, CODE);
  const signature = guardianSign(seed, message);
  const key = guardianKey(seed);
  assert.equal(guardianVerify(key, message, signature), true);
  const others = [
    guardianMessage(TESTNET, TREASURY, 1n, APPROVE_UPGRADE, CODE),
    guardianMessage(TESTNET, TREASURY, 0n, APPROVE_GUARDIAN, CODE),
    guardianMessage(TESTNET, TREASURY, 0n, APPROVE_UPGRADE, Buffer.alloc(32, 6)),
    guardianMessage(TESTNET, "CDBHBQ4S34WTD3LXRX3PF3TL6BJOND6AWT2CCGFKLL6Q673C47SBRBOP", 0n, APPROVE_UPGRADE, CODE),
    guardianMessage("Public Global Stellar Network ; September 2015", TREASURY, 0n, APPROVE_UPGRADE, CODE),
  ];
  for (const other of others) assert.equal(guardianVerify(key, other, signature), false);
  assert.equal(guardianVerify(guardianKey("02".repeat(32)), message, signature), false);
});

test("a malformed seed or subject is refused before anything is signed", () => {
  assert.throws(() => guardianKey("abc"), /64 hex/);
  assert.throws(() => guardianSign("", Buffer.alloc(113)), /64 hex/);
  assert.throws(() => guardianMessage(TESTNET, TREASURY, 0n, APPROVE_UPGRADE, Buffer.alloc(31)), /32 bytes/);
});
