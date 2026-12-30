/**
 * The treasury's guardian: a post-quantum (ML-DSA-65, FIPS 204) key that has to approve every rule
 * change once the admin has set it: new code, a new operator, a new watchtower, a new waiting period
 * or a new guardian. The contract verifies its signatures with the network's own
 * ML-DSA check (Protocol 30, CAP-87); this file is the signing side, for a machine that is offline
 * most of the time. Nothing in the server imports it.
 */
import { randomBytes } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Address, hash } from "@stellar/stellar-sdk";

/** The FIPS 204 context string the contract requires on every guardian signature. */
export const GUARDIAN_CONTEXT = Buffer.from("w-pay treasury guardian v1");

/** What one signature approves. */
export const APPROVE_UPGRADE = 1;
export const APPROVE_GUARDIAN = 2;
export const APPROVE_OPERATOR = 3;
export const APPROVE_WATCHTOWER = 4;
export const APPROVE_RECLAIM_AFTER = 5;

/** The 32 bytes the guardian signs to approve an address for a role: SHA-256 of its XDR. */
export const addressSubject = (address: string): Buffer => Buffer.from(hash(new Address(address).toScVal().toXDR()));

/** The 32 bytes the guardian signs to approve a waiting period: the seconds, big-endian, at the end. */
export const periodSubject = (seconds: bigint): Buffer => {
  const subject = Buffer.alloc(32);
  subject.writeBigUInt64BE(seconds, 24);
  return subject;
};

const seedBytes = (seedHex: string): Buffer => {
  if (!/^[0-9a-f]{64}$/i.test(seedHex)) throw new Error("the guardian seed is 32 bytes, written as 64 hex characters");
  return Buffer.from(seedHex, "hex");
};

export const newGuardianSeed = (): string => randomBytes(32).toString("hex");

/** The guardian's public key (1952 bytes), as the contract takes it. */
export const guardianKey = (seedHex: string): Buffer => Buffer.from(ml_dsa65.keygen(seedBytes(seedHex)).publicKey);

/** What the contract stores and `guardian()` returns: the SHA-256 of the public key. */
export const guardianKeyHash = (publicKey: Buffer): Buffer => Buffer.from(hash(publicKey));

/**
 * The bytes the guardian signs, built without asking anyone: network id (32) ‖ the treasury's
 * address as XDR (40) ‖ nonce (8, big-endian) ‖ action (1) ‖ subject (32).
 */
export const guardianMessage = (networkPassphrase: string, treasury: string, nonce: bigint, action: number, subject: Buffer): Buffer => {
  if (subject.length !== 32) throw new Error("the subject is 32 bytes: a code hash, or the SHA-256 of a guardian key");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(nonce);
  return Buffer.concat([
    Buffer.from(hash(Buffer.from(networkPassphrase))),
    new Address(treasury).toScVal().toXDR(),
    counter,
    Buffer.from([action]),
    subject,
  ]);
};

/** The guardian's signature (3309 bytes) over `message`. */
export const guardianSign = (seedHex: string, message: Buffer): Buffer =>
  Buffer.from(ml_dsa65.sign(message, ml_dsa65.keygen(seedBytes(seedHex)).secretKey, { context: GUARDIAN_CONTEXT }));

export const guardianVerify = (publicKey: Buffer, message: Buffer, signature: Buffer): boolean =>
  ml_dsa65.verify(signature, message, publicKey, { context: GUARDIAN_CONTEXT });
