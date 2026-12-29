import { Keypair, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { depositReference, fromStroops, readTreasuryDeposit, readTreasurySafety, submitTreasuryNote } from "./stellar";

/**
 * The watchtower: the second word on every deposit.
 *
 * It has its own key and needs nothing but the public RPC: no database, no access to the W-Pay
 * server. It watches token transfers arriving at the treasury and writes into the contract what
 * each transfer event says: which invoice id it was sent to, in which asset, by whom, how much.
 * The contract accepts the operator's record of a deposit (`credit`), or its return to the sender
 * (`give_back`), only if it matches that note. So a server whose key is stolen cannot say a
 * payment was for another invoice, came from someone else, or should go "back" to a thief.
 *
 * A note moves no money. If the operator then stays silent for the contract's whole
 * `reclaim_after` period, the sender of a noted deposit can also take it back alone
 * (`npm run reclaim -- <W...> --tx <hash>`).
 *
 * Run it apart from the server, ideally by someone else: `npm run watchtower`.
 */
export interface WatchtowerOptions {
  rpcUrl: string;
  networkPassphrase: string;
  treasuryContractId: string;
  watchtowerSecret: string;
  /** Token contracts whose transfers count. A transfer event from any other contract proves nothing. */
  tokens: string[];
  /** Wait this long before noting a deposit. 0 notes it as soon as it is seen. */
  graceMs?: number;
  /** How far back the first pass looks. */
  backLedgers?: number;
  say?: (message: string) => void;
}

interface Deposit {
  eventId: string;
  seenAt: number;
  /** The id of the W... address it was sent to; 0 for a transfer to the bare C... address. */
  muxedId: bigint;
  token: string;
  from: string;
  amount: bigint;
  txHash: string;
}

/** A token transfer into the treasury, as the watchtower will note it. Exported for tests. */
export const toDeposit = (event: rpc.Api.EventResponse, treasuryContractId: string, tokens: string[]): Deposit | undefined => {
  const [name, fromVal, toVal] = event.topic;
  if (!name || !fromVal || !toVal || !event.contractId) return undefined;
  const token = event.contractId.toString();
  if (!tokens.includes(token)) return undefined;
  if (scValToNative(name) !== "transfer" || scValToNative(toVal) !== treasuryContractId) return undefined;
  const from: unknown = scValToNative(fromVal);
  const data: unknown = scValToNative(event.value);
  if (typeof from !== "string") return undefined;
  // CAP-67: the value is the amount, or a map with the amount and the muxed id of the destination.
  let amount: unknown = data;
  let muxed: unknown = 0n;
  if (typeof data === "object" && data !== null) ({ amount, to_muxed_id: muxed = 0n } = data as Record<string, unknown>);
  if (typeof amount !== "bigint" || typeof muxed !== "bigint" || amount <= 0n) return undefined;
  return { eventId: event.id, seenAt: Date.parse(event.ledgerClosedAt), muxedId: muxed, token, from, amount, txHash: event.txHash };
};

/** Readable text for any thrown value. The RPC client throws plain objects ({ code, message }), not Errors. */
export const describeError = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const { code, message } = err as { code?: unknown; message?: unknown };
    if (typeof message === "string") return code === undefined ? message : `${message} (code ${String(code)})`;
    try {
      return JSON.stringify(err);
    } catch {
      return Object.prototype.toString.call(err);
    }
  }
  return String(err);
};

export const createWatchtower = (options: WatchtowerOptions) => {
  const { treasuryContractId, watchtowerSecret, tokens } = options;
  const net = { rpcUrl: options.rpcUrl, networkPassphrase: options.networkPassphrase, treasuryContractId };
  const graceMs = options.graceMs ?? 0;
  const backLedgers = options.backLedgers ?? 1000;
  const say = options.say ?? (() => undefined);
  const me = Keypair.fromSecret(watchtowerSecret).publicKey();
  const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: tokens,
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
  const waiting = new Map<string, Deposit>();
  let cursor: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  /** One look at the chain: collect new transfers, then note those that are due. */
  const pass = async (): Promise<number> => {
    const latest = (await server.getLatestLedger()).sequence;
    for (let page = 0; page < 20; page++) {
      const res = await server.getEvents(
        cursor ? { filters, cursor, limit: 200 } : { filters, startLedger: Math.max(1, latest - backLedgers), limit: 200 },
      );
      for (const event of res.events) {
        const deposit = toDeposit(event, treasuryContractId, tokens);
        if (deposit && !waiting.has(deposit.eventId)) waiting.set(deposit.eventId, deposit);
      }
      cursor = res.cursor;
      if (res.events.length < 200) break;
    }
    let noted = 0;
    for (const d of [...waiting.values()]) {
      if (Date.now() - d.seenAt < graceMs) continue;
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
      noted++;
      say(`noted ${fromStroops(d.amount)} from ${d.from} for id ${d.muxedId} (payment ${d.txHash}). Note tx ${tx.txHash}`);
    }
    return noted;
  };

  return {
    publicKey: me,
    /** Whether the treasury names this key as its watchtower. */
    appointed: async (): Promise<{ ok: boolean; current: string | null }> => {
      const current = (await readTreasurySafety(net))?.watchtower ?? null;
      return { ok: current === me, current };
    },
    pass,
    /** Looks every `everyMs`, one pass at a time. A failed pass is reported and tried again. */
    start: (everyMs: number): void => {
      if (timer) return;
      const tick = (): void => {
        running = running.then(() =>
          pass().then(
            () => undefined,
            (err: unknown) => say(`pass failed (will retry): ${describeError(err)}`),
          ),
        );
      };
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop: async (): Promise<void> => {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
};

export type Watchtower = ReturnType<typeof createWatchtower>;
