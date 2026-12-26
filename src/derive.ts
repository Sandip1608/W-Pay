import { createHmac } from "node:crypto";

/**
 * Addresses a merchant can work out alone. The id inside a W... address is 64 bits the merchant
 * may choose, so it can be computed from the merchant's own order reference and a secret:
 *
 *   id = first 8 bytes of HMAC-SHA256(addressKey, treasury contract id + "\n" + orderRef)
 *
 * The merchant derives the address with no call to this server (sdk: `deriveAddress`), and tells
 * the server the order reference when convenient. The server derives the same id from the same
 * key, so it never has to trust an id the merchant sends. Without the key nobody can tell which
 * address belongs to which order, or claim one that is not theirs.
 */
export const derivedMuxedId = (addressKey: string, treasuryContractId: string, orderRef: string): bigint => {
  const mac = createHmac("sha256", addressKey).update(`${treasuryContractId}\n${orderRef.trim()}`).digest();
  const id = mac.readBigUInt64BE(0);
  // Zero is not used as an invoice id anywhere in the service.
  return id === 0n ? 1n : id;
};
