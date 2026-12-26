/**
 * The watchtower: a small program with its own key, run apart from the W-Pay server (ideally by
 * someone else). It watches payments arriving at the treasury's W... addresses and, for any that
 * the operator has not recorded or returned within a grace period, writes a note in the contract.
 *
 * A note moves no money and changes nothing while the operator works. It matters only if the
 * operator then stays silent for the contract's whole `reclaim_after` period: the sender of a noted
 * deposit can take it back with `npm run reclaim -- <W...> --tx <hash>`. Without a note, a payment
 * that arrives after the operator stopped would sit in the treasury with no way out.
 *
 *   WATCHTOWER_SECRET=S... TREASURY_CONTRACT_ID=C... npm run watchtower
 *
 * The admin appoints the key first: `npx tsx scripts/treasury.ts watchtower <G...>`.
 * Optional: WATCHTOWER_GRACE_SECONDS (default 1800; keep it longer than UNKNOWN_HOLD_MINUTES),
 * WATCHTOWER_POLL_SECONDS (default 15), WATCHTOWER_ONCE=1 (one pass over recent ledgers, then exit),
 * WATCHTOWER_BACK_LEDGERS (how far back the first pass looks; default 1000).
 * It needs no database and no access to the server: only the public RPC.
 */
import "dotenv/config";
import { Keypair, Networks, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { depositReference, fromStroops, readTreasuryDeposit, readTreasurySafety, submitTreasuryNote } from "../src/stellar";

const watchtowerSecret = process.env.WATCHTOWER_SECRET;
const treasuryContractId = process.env.TREASURY_CONTRACT_ID;
if (!watchtowerSecret || !treasuryContractId) {
  console.error("usage: WATCHTOWER_SECRET=S... TREASURY_CONTRACT_ID=C... npm run watchtower");
  process.exit(1);
}
const net = {
  rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
  treasuryContractId,
};
const graceMs = Number(process.env.WATCHTOWER_GRACE_SECONDS ?? 1800) * 1000;
const pollMs = Number(process.env.WATCHTOWER_POLL_SECONDS ?? 15) * 1000;
const once = process.env.WATCHTOWER_ONCE === "1";
const backLedgers = Number(process.env.WATCHTOWER_BACK_LEDGERS ?? 1000);
const say = (msg: string): void => console.log(`${new Date().toISOString()} ${msg}`);

const me = Keypair.fromSecret(watchtowerSecret).publicKey();
const safety = await readTreasurySafety(net);
if (safety?.watchtower !== me) {
  console.error(
    `✗ ${me} is not this treasury's watchtower (it has: ${safety?.watchtower ?? "none"}). The admin appoints it with: npx tsx scripts/treasury.ts watchtower ${me}`,
  );
  process.exit(1);
}

interface Deposit {
  eventId: string;
  seenAt: number;
  muxedId: bigint;
  token: string;
  from: string;
  amount: bigint;
  txHash: string;
}
const waiting = new Map<string, Deposit>();

/** A CAP-67 transfer into the treasury that carries a muxed id, i.e. a payment to one of its W... addresses. */
const toDeposit = (event: rpc.Api.EventResponse): Deposit | undefined => {
  const [name, fromVal, toVal] = event.topic;
  if (!name || !fromVal || !toVal || !event.contractId) return undefined;
  if (scValToNative(name) !== "transfer" || scValToNative(toVal) !== treasuryContractId) return undefined;
  const from: unknown = scValToNative(fromVal);
  const data: unknown = scValToNative(event.value);
  if (typeof from !== "string" || typeof data !== "object" || data === null) return undefined;
  const { amount, to_muxed_id: muxed } = data as Record<string, unknown>;
  if (typeof amount !== "bigint" || typeof muxed !== "bigint") return undefined;
  return {
    eventId: event.id,
    seenAt: Date.parse(event.ledgerClosedAt),
    muxedId: muxed,
    token: event.contractId.toString(),
    from,
    amount,
    txHash: event.txHash,
  };
};

const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
const filters: rpc.Api.EventFilter[] = [
  {
    type: "contract",
    topics: [
      [
        nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
        "*",
        nativeToScVal(treasuryContractId, { type: "address" }).toXDR("base64"),
        "**",
      ],
    ],
  },
];
let cursor: string | undefined;

const pass = async (): Promise<void> => {
  const latest = (await server.getLatestLedger()).sequence;
  for (let page = 0; page < 20; page++) {
    const res = await server.getEvents(
      cursor ? { filters, cursor, limit: 200 } : { filters, startLedger: Math.max(1, latest - backLedgers), limit: 200 },
    );
    for (const event of res.events) {
      const deposit = toDeposit(event);
      if (deposit && !waiting.has(deposit.eventId)) waiting.set(deposit.eventId, deposit);
    }
    cursor = res.cursor;
    if (res.events.length < 200) break;
  }
  for (const d of [...waiting.values()]) {
    if (Date.now() - d.seenAt < graceMs) continue; // the operator still has time to deal with it
    const reference = depositReference(d.eventId);
    const state = await readTreasuryDeposit({ ...net, reference });
    if (state.handled || state.note) {
      waiting.delete(d.eventId);
      continue;
    }
    const tx = await submitTreasuryNote({
      ...net,
      watchtowerSecret,
      muxedId: d.muxedId.toString(),
      assetContractId: d.token,
      from: d.from,
      stroops: d.amount,
      reference,
    });
    waiting.delete(d.eventId);
    say(`noted ${fromStroops(d.amount)} from ${d.from} (payment ${d.txHash}): the operator had not recorded it. Note tx ${tx.txHash}`);
  }
};

say(
  `watchtower ${me} watching treasury ${treasuryContractId}; a deposit is noted if the operator has not dealt with it after ${graceMs / 1000} s`,
);
for (;;) {
  try {
    await pass();
  } catch (err) {
    say(`pass failed (will retry): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, pollMs));
}
