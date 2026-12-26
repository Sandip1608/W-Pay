/**
 * For a merchant (or any other recipient of an invoice): have what the invoice owes its recipients
 * paid out by the treasury contract itself, with your own key. No W-Pay server is involved. The
 * contract allows it only when its operator has shown no sign of life for the `reclaim_after`
 * period. Everyone named in the invoice's terms is paid their share in the same transaction.
 *
 *   RECIPIENT_SECRET=S... npm run collect -- W...INVOICE_ADDRESS
 *
 * STELLAR_RPC_URL and STELLAR_NETWORK_PASSPHRASE default to testnet.
 */
import { Networks } from "@stellar/stellar-sdk";
import {
  decodeWAddress,
  fromStroops,
  owedToRecipients,
  readTreasuryInvoice,
  readTreasurySafety,
  StellarError,
  submitTreasuryCollect,
} from "../src/stellar";

const wAddress = process.argv[2];
const recipientSecret = process.env.RECIPIENT_SECRET;
if (!wAddress || !recipientSecret) {
  console.error("usage: RECIPIENT_SECRET=S... npm run collect -- <the invoice's W... address>");
  process.exit(1);
}
const { contractId, muxedId } = decodeWAddress(wAddress);
const net = {
  rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
  treasuryContractId: contractId,
};

const safety = await readTreasurySafety(net);
if (!safety) throw new Error(`treasury ${contractId} has no collect function`);
const record = await readTreasuryInvoice({ ...net, muxedId: muxedId.toString() });
console.log(`treasury ${contractId}, invoice id ${muxedId}`);
console.log(
  record ? `the invoice owes its recipients ${fromStroops(owedToRecipients(record))}` : "the contract has no record of this invoice",
);

try {
  const tx = await submitTreasuryCollect({ ...net, recipientSecret, muxedId: muxedId.toString() });
  console.log(`✓ paid out: tx ${tx.txHash} (ledger ${tx.ledger})`);
} catch (err) {
  if (!(err instanceof StellarError)) throw err;
  const details = JSON.stringify(err.details ?? "");
  const opens = new Date((safety.lastSeen + safety.reclaimAfter) * 1000).toISOString();
  const why = details.includes("#8")
    ? `the operator is still active and pays out itself: this opens at ${opens} if it stays silent`
    : details.includes("#7")
      ? "this account is not a recipient of this invoice"
      : details.includes("#6")
        ? "this invoice owes its recipients nothing more"
        : details.includes("#5")
          ? "the contract has no record of this invoice"
          : err.message;
  console.error(`✗ not paid out: ${why}`);
  process.exit(1);
}
