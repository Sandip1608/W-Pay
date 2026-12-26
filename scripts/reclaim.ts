/**
 * For someone who paid an invoice: take your money back from the treasury contract yourself, with
 * your own key. No W-Pay server is involved, which is the point. The contract allows it only when
 * its operator has shown no sign of life for the contract's `reclaim_after` period, and only for
 * what you paid and the invoice still holds.
 *
 *   PAYER_SECRET=S... npm run reclaim -- W...INVOICE_ADDRESS
 *   PAYER_SECRET=S... npm run reclaim -- W...INVOICE_ADDRESS --tx <hash of your payment>
 *
 * The second form is for a payment the operator never recorded (it arrived after the operator
 * stopped). It works if the treasury's watchtower noted the payment. HORIZON_URL (default: testnet)
 * is used once, to find the payment's position in the ledger from its hash.
 *
 * STELLAR_RPC_URL and STELLAR_NETWORK_PASSPHRASE default to testnet. The treasury and the invoice
 * id are both read from the W... address you paid.
 */
import { Networks } from "@stellar/stellar-sdk";
import {
  decodeWAddress,
  depositReference,
  fromStroops,
  owedToRecipients,
  readTreasuryDeposit,
  readTreasuryInvoice,
  readTreasurySafety,
  StellarError,
  submitTreasuryReclaim,
  submitTreasuryReclaimNoted,
} from "../src/stellar";

const wAddress = process.argv[2];
const payerSecret = process.env.PAYER_SECRET;
if (!wAddress || !payerSecret) {
  console.error("usage: PAYER_SECRET=S... npm run reclaim -- <the W... address you paid>");
  process.exit(1);
}
const { contractId, muxedId } = decodeWAddress(wAddress);
const net = {
  rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
  treasuryContractId: contractId,
};

const safety = await readTreasurySafety(net);
if (!safety) throw new Error(`treasury ${contractId} has no reclaim function`);
const record = await readTreasuryInvoice({ ...net, muxedId: muxedId.toString() });
const openFrom = safety.lastSeen + safety.reclaimAfter;
console.log(`treasury ${contractId}, invoice id ${muxedId}`);
console.log(
  `operator last seen ${safety.lastSeen ? new Date(safety.lastSeen * 1000).toISOString() : "never"}; reclaim opens after ${safety.reclaimAfter} s of silence`,
);

const txFlag = process.argv.indexOf("--tx");
const paymentHash = txFlag > 0 ? process.argv[txFlag + 1] : undefined;
let reference: Buffer | undefined;
if (paymentHash) {
  // The deposit's reference is the SHA-256 of its transfer event id, and that id is the payment's
  // position in the ledger (Horizon's paging token) followed by the event's index, which is 0 for
  // a plain transfer.
  const horizon = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
  const res = await fetch(`${horizon}/transactions/${paymentHash}`);
  if (!res.ok) throw new Error(`payment ${paymentHash} not found on ${horizon}`);
  const { paging_token: position } = (await res.json()) as { paging_token: string };
  reference = depositReference(`${position.padStart(19, "0")}-0000000000`);
  const deposit = await readTreasuryDeposit({ ...net, reference });
  if (deposit.handled) {
    console.error("✗ this payment was already recorded, returned or taken back. If the operator recorded it, run this again without --tx.");
    process.exit(1);
  }
  if (!deposit.note) {
    console.error("✗ nobody noted this payment in the contract (no watchtower was running, or it has not got to it yet).");
    process.exit(1);
  }
  console.log(`the watchtower noted this payment: ${fromStroops(deposit.note.amount)} from ${deposit.note.from}`);
} else {
  console.log(
    record
      ? `the invoice holds ${fromStroops(record.credited - record.paidOut - record.refunded)}, of which ${fromStroops(owedToRecipients(record))} is owed to its recipients`
      : "the contract has no record of this invoice (if you paid after the operator stopped, add --tx <hash of your payment>)",
  );
}

try {
  const tx = reference
    ? await submitTreasuryReclaimNoted({ ...net, payerSecret, reference })
    : await submitTreasuryReclaim({ ...net, payerSecret, muxedId: muxedId.toString() });
  console.log(`✓ reclaimed: tx ${tx.txHash} (ledger ${tx.ledger})`);
} catch (err) {
  if (!(err instanceof StellarError)) throw err;
  const details = JSON.stringify(err.details ?? "");
  const why = details.includes("#8")
    ? `the operator is still active: reclaim opens at ${new Date(openFrom * 1000).toISOString()} if it stays silent`
    : details.includes("#7")
      ? "this account has nothing to take back from this invoice (what it still holds is owed to its recipients, or you did not pay it)"
      : details.includes("#5")
        ? "the contract has no record of this invoice"
        : details.includes("#4")
          ? "the treasury does not hold enough unrecorded money to return this payment"
          : err.message;
  console.error(`✗ not reclaimed: ${why}`);
  process.exit(1);
}
