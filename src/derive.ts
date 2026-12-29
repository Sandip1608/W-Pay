import { createHmac } from "node:crypto";
import { boundMuxedId, type PayoutTerm } from "./stellar";

/**
 * Addresses a merchant can work out alone. An invoice id is the hash of its payout terms and a
 * 32-byte salt (`boundMuxedId`), and for a derived address the salt comes from the merchant's own
 * order reference and a secret:
 *
 *   salt = HMAC-SHA256(addressKey, treasury contract id + "\n" + orderRef)
 *
 * The merchant derives the address with no call to this server (sdk: `deriveAddress`), and tells
 * the server the order reference when convenient. The server derives the same id from the same
 * key and the same terms, so it never has to trust an id the merchant sends. Without the key
 * nobody can tell which address belongs to which order, or claim one that is not theirs.
 */
export const derivedSalt = (addressKey: string, treasuryContractId: string, orderRef: string): Buffer =>
  createHmac("sha256", addressKey).update(`${treasuryContractId}\n${orderRef.trim()}`).digest();

export const derivedMuxedId = (
  addressKey: string,
  treasuryContractId: string,
  orderRef: string,
  terms: Pick<PayoutTerm, "to" | "bps">[],
): bigint => boundMuxedId(terms, derivedSalt(addressKey, treasuryContractId, orderRef));
