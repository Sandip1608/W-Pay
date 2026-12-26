/**
 * For someone who paid an invoice: take your money back from the treasury contract yourself, with
 * your own key. No W-Pay server is involved, which is the point. The contract allows it only when
 * its operator has shown no sign of life for the contract's `reclaim_after` period, and only for
 * what you paid and the invoice still holds.
 *
 *   PAYER_SECRET=S... npm run reclaim -- W...INVOICE_ADDRESS
 *
 * STELLAR_RPC_URL and STELLAR_NETWORK_PASSPHRASE default to testnet. The treasury and the invoice
 * id are both read from the W... address you paid.
 */
import { Networks } from "@stellar/stellar-sdk";
import { decodeWAddress, fromStroops, readTreasuryInvoice, readTreasurySafety, StellarError, submitTreasuryReclaim } from "../src/stellar";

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
console.log(
  record
    ? `the invoice still holds ${fromStroops(record.credited - record.paidOut - record.refunded)}`
    : "the contract has no record of this invoice",
);

try {
  const tx = await submitTreasuryReclaim({ ...net, payerSecret, muxedId: muxedId.toString() });
  console.log(`✓ reclaimed: tx ${tx.txHash} (ledger ${tx.ledger})`);
} catch (err) {
  if (!(err instanceof StellarError)) throw err;
  const details = JSON.stringify(err.details ?? "");
  const why = details.includes("#8")
    ? `the operator is still active: reclaim opens at ${new Date(openFrom * 1000).toISOString()} if it stays silent`
    : details.includes("#7")
      ? "this account has nothing left to take back from this invoice"
      : details.includes("#5")
        ? "the contract has no record of this invoice"
        : err.message;
  console.error(`✗ not reclaimed: ${why}`);
  process.exit(1);
}
