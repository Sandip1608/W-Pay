/**
 * Proof of solvency, from the ledger alone.
 *
 * The treasury contract keeps, per asset, what it owes: `allocated` (money credited to invoices,
 * which can leave only to their recipients or back to their payers) and `pending` (deposits the
 * watchtower noted that nobody has dealt with yet, which belong to their senders). It refuses every
 * payment that would leave it holding less than that. This file shows it from outside:
 *
 *   1. what the treasury holds of each asset, and what it owes (`solvency`);
 *   2. every invoice it has ever credited, found from the contract's own `credited` events, each read
 *      back from contract storage, and their sum compared with `allocated`. When they are equal, the
 *      list is complete: no liability is missing from it, and anyone can find their own line;
 *   3. who holds which power over the rules, and whether a post-quantum guardian has to co-sign.
 *
 * It needs no key and trusts no server: `npm run verify:solvency` runs the same code against a public
 * RPC. The server adds the invoice ids from its own database, which matters only once the RPC's event
 * window (about seven days on testnet) no longer reaches the treasury's first credit.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";

export interface SolvencyReader {
  /** A read-only call on the treasury; undefined when the method does not exist in its code. */
  view(method: string, ...args: xdr.ScVal[]): Promise<unknown>;
  /** Invoice ids from the treasury's `credited` events, and the time of the oldest event searched. */
  creditedIds(): Promise<{ ids: string[]; searchedFrom: string | null }>;
}

export interface AssetSolvency {
  asset: string;
  contract: string;
  held: string;
  /** Owed to invoices (their recipients or their payers). */
  allocated: string;
  /** Owed to senders of deposits the watchtower noted and nobody has dealt with yet; null on code without it. */
  pending: string | null;
  /** held - allocated - pending: what nobody is owed. Negative would mean insolvent. */
  spare: string;
  solvent: boolean;
  /** Sum of what every listed invoice still holds, read one by one from contract storage. */
  invoicesHold: string;
  invoiceCount: number;
  /** True when that sum equals `allocated`: every liability is on the list. */
  reconciled: boolean;
}

export interface Liability {
  id: string;
  asset: string;
  /** What the invoice still holds (credited - paid out - refunded). */
  holds: string;
  /** Of that, what its recipients are owed; the rest is its payers'. */
  owedToRecipients: string;
  recipients: { to: string; bps: number }[];
}

export interface Governance {
  admin: string | null;
  operator: string | null;
  watchtower: string | null;
  /** SHA-256 of the guardian's ML-DSA-65 key, or null when the admin alone changes the rules. */
  guardian: string | null;
  guardianApprovals: number | null;
  /** What the guardian must co-sign on this code. */
  guardianGuards: string[];
  reclaimAfterSeconds: number | null;
  operatorLastSeen: string | null;
}

export interface SolvencyReport {
  treasury: string;
  checkedAt: string;
  assets: AssetSolvency[];
  liabilities: Liability[];
  governance: Governance;
  /** Oldest event the invoice search reached, so a reader knows how far back the list comes from the chain. */
  eventsSearchedFrom: string | null;
  invoiceIdsFromChain: number;
  invoiceIdsFromServer: number;
}

const DECIMALS = 7n;
export const units = (stroops: bigint): string => {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10n ** DECIMALS;
  const frac = (abs % 10n ** DECIMALS).toString().padStart(Number(DECIMALS), "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
};

interface RawInvoice {
  token: string;
  recipients: [string, number][];
  credited: bigint;
  paid_out: bigint;
  refunded: bigint;
  earned?: bigint;
}

const u64 = (id: string): xdr.ScVal => nativeToScVal(BigInt(id), { type: "u64" });

/** Runs `fn` over `items`, `width` at a time: a public RPC turns away a burst of simulations. */
const inBatches = async <T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += width) out.push(...(await Promise.all(items.slice(i, i + width).map(fn))));
  return out;
};

export const proveSolvency = async (
  reader: SolvencyReader,
  p: { treasury: string; assets: { code: string; contract: string }[]; extraIds?: string[] },
): Promise<SolvencyReport> => {
  const fromChain = await reader.creditedIds();
  const ids = [...new Set([...fromChain.ids, ...(p.extraIds ?? [])])].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));

  const records = await inBatches(ids, 4, async (id) => {
    const raw = (await reader.view("invoice", u64(id))) as RawInvoice | null | undefined;
    return raw ? { id, raw } : undefined;
  });

  const liabilities: Liability[] = [];
  const holdsBy = new Map<string, { sum: bigint; count: number }>();
  for (const r of records) {
    if (!r) continue;
    const holds = r.raw.credited - r.raw.paid_out - r.raw.refunded;
    const entry = holdsBy.get(r.raw.token) ?? { sum: 0n, count: 0 };
    entry.sum += holds;
    entry.count += 1;
    holdsBy.set(r.raw.token, entry);
    if (holds > 0n) {
      const earned = r.raw.earned ?? 0n;
      let owed = earned - r.raw.paid_out;
      if (owed < 0n) owed = 0n;
      if (owed > holds) owed = holds;
      const asset = p.assets.find((a) => a.contract === r.raw.token)?.code ?? r.raw.token;
      liabilities.push({
        id: r.id,
        asset,
        holds: units(holds),
        owedToRecipients: units(owed),
        recipients: r.raw.recipients.map(([to, bps]) => ({ to, bps })),
      });
    }
  }

  const assets: AssetSolvency[] = [];
  for (const a of p.assets) {
    const token = new Address(a.contract).toScVal();
    const s = (await reader.view("solvency", token)) as { held: bigint; allocated: bigint; pending: bigint } | undefined;
    const held = s ? s.held : BigInt((await reader.view("balance", token)) as bigint);
    const allocated = s ? s.allocated : BigInt((await reader.view("allocated", token)) as bigint);
    const pending = s ? s.pending : null;
    const listed = holdsBy.get(a.contract) ?? { sum: 0n, count: 0 };
    const spare = held - allocated - (pending ?? 0n);
    assets.push({
      asset: a.code,
      contract: a.contract,
      held: units(held),
      allocated: units(allocated),
      pending: pending === null ? null : units(pending),
      spare: units(spare),
      solvent: spare >= 0n,
      invoicesHold: units(listed.sum),
      invoiceCount: listed.count,
      reconciled: listed.sum === allocated,
    });
  }

  const read = async (method: string): Promise<unknown> => reader.view(method).catch(() => undefined);
  const [admin, operator, watchtower, guardian, nonce, reclaimAfter, lastSeen, signedSetter] = await Promise.all([
    read("admin"),
    read("operator"),
    read("watchtower"),
    read("guardian"),
    read("guardian_nonce"),
    read("reclaim_after"),
    read("last_seen"),
    // Present only on code where the guardian guards every rule, not just upgrades.
    reader.view("address_subject", new Address(p.treasury).toScVal()).catch(() => undefined),
  ]);
  const guardianHex = guardian instanceof Uint8Array ? Buffer.from(guardian).toString("hex") : null;
  const seen = lastSeen === undefined ? 0 : Number(lastSeen);

  return {
    treasury: p.treasury,
    checkedAt: new Date().toISOString(),
    assets,
    liabilities,
    governance: {
      admin: typeof admin === "string" ? admin : null,
      operator: typeof operator === "string" ? operator : null,
      watchtower: typeof watchtower === "string" ? watchtower : null,
      guardian: guardianHex,
      guardianApprovals: nonce === undefined ? null : Number(nonce),
      guardianGuards: guardianHex
        ? signedSetter === undefined
          ? ["code"]
          : ["code", "operator", "watchtower", "waiting period", "guardian"]
        : [],
      reclaimAfterSeconds: reclaimAfter === undefined ? null : Number(reclaimAfter),
      operatorLastSeen: seen ? new Date(seen * 1000).toISOString() : null,
    },
    eventsSearchedFrom: fromChain.searchedFrom,
    invoiceIdsFromChain: fromChain.ids.length,
    invoiceIdsFromServer: (p.extraIds ?? []).filter((id) => !fromChain.ids.includes(id)).length,
  };
};

/** How much `payer` could still be refunded from each listed invoice: one read per invoice that holds money. */
export const paidBy = async (reader: SolvencyReader, payer: string, ids: string[]): Promise<{ id: string; amount: string }[]> => {
  const who = new Address(payer).toScVal();
  const found = await inBatches(ids, 4, async (id) => {
    const amount = BigInt((await reader.view("paid_by", u64(id), who)) as bigint);
    return amount > 0n ? { id, amount: units(amount) } : undefined;
  });
  return found.filter((f): f is { id: string; amount: string } => f !== undefined);
};

export interface RuleAttempt {
  call: string;
  /** Contract error number when the contract refused, null when it would have gone through. */
  refusedWith: number | null;
}

/**
 * What the admin key alone can change: each rule change is simulated as sent by the admin, with
 * the admin's signature assumed (simulation records signatures instead of checking them), so the
 * contract's own rules give the answer. With a guardian set, every one is refused with error 12.
 * Nothing is sent and no key is needed.
 */
export const tryRuleChangesAsAdmin = async (p: {
  rpcUrl: string;
  networkPassphrase: string;
  treasury: string;
  admin: string;
  token: string;
}): Promise<RuleAttempt[]> => {
  const server = new rpc.Server(p.rpcUrl, { timeout: 20_000, allowHttp: p.rpcUrl.startsWith("http://") });
  const contract = new Contract(p.treasury);
  const stranger = new Address("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF").toScVal();
  const attempts: [string, xdr.Operation][] = [
    ["set_operator(stranger)", contract.call("set_operator", stranger)],
    ["set_watchtower(stranger)", contract.call("set_watchtower", stranger)],
    ["set_reclaim_after(300)", contract.call("set_reclaim_after", nativeToScVal(300n, { type: "u64" }))],
    ["upgrade(other code)", contract.call("upgrade", nativeToScVal(Buffer.alloc(32, 1)))],
  ];
  const source = new Account(p.admin, "0");
  const out: RuleAttempt[] = [];
  for (const [call, op] of attempts) {
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
      .addOperation(op)
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    const error = "error" in sim ? String(sim.error) : undefined;
    const code = error ? /Error\(Contract, #(\d+)\)/.exec(error)?.[1] : undefined;
    out.push({ call, refusedWith: error ? Number(code ?? -1) : null });
  }
  return out;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A reader over a Soroban RPC: simulated calls (no key, no fee) and the contract's event history. */
export const rpcSolvencyReader = (p: { rpcUrl: string; networkPassphrase: string; treasury: string }): SolvencyReader => {
  const server = new rpc.Server(p.rpcUrl, { timeout: 20_000, allowHttp: p.rpcUrl.startsWith("http://") });
  const source = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const contract = new Contract(p.treasury);

  const view = async (method: string, ...args: xdr.ScVal[]): Promise<unknown> => {
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();
    for (let attempt = 0; ; attempt++) {
      try {
        const sim = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationSuccess(sim) && sim.result) return scValToNative(sim.result.retval);
        const error = "error" in sim ? String(sim.error) : "";
        // A method this code does not have: the caller falls back to older reads.
        if (/non-existent contract function|MissingValue|function not found/i.test(error)) return undefined;
        throw new Error(`${method}: ${error.slice(0, 200)}`);
      } catch (err) {
        const busy = /queue full|retry later|429|503|ECONNRESET|timeout/i.test(String((err as Error)?.message ?? err));
        if (!busy || attempt >= 5) throw err;
        await sleep(500 * (attempt + 1));
      }
    }
  };

  const creditedIds = async (): Promise<{ ids: string[]; searchedFrom: string | null }> => {
    const health = (await server.getHealth()) as { oldestLedger?: number };
    const start = (health.oldestLedger ?? (await server.getLatestLedger()).sequence - 17_280) + 10;
    const ids = new Set<string>();
    let cursor: string | undefined;
    let searchedFrom: string | null = null;
    // The RPC scans a limited range per request and hands back a cursor to go on from, even with no events.
    for (let page = 0; page < 400; page++) {
      const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [p.treasury] }];
      const res = cursor
        ? await server.getEvents({ filters, cursor, limit: 1000 })
        : await server.getEvents({ filters, startLedger: start, limit: 1000 });
      if (searchedFrom === null) {
        const ledger = await server.getLedgers?.({ startLedger: start, pagination: { limit: 1 } }).catch(() => undefined);
        const closed = ledger?.ledgers?.[0]?.ledgerCloseTime;
        searchedFrom = closed ? new Date(Number(closed) * 1000).toISOString() : (res.events[0]?.ledgerClosedAt ?? null);
      }
      for (const e of res.events) {
        const topic = e.topic.map((t) => scValToNative(t));
        if (String(topic[0]) === "credited" && topic[1] !== undefined) ids.add(String(topic[1]));
      }
      if (!res.cursor || res.cursor === cursor) break;
      cursor = res.cursor;
      const reached = Number(BigInt(cursor.split("-")[0] ?? "0") >> 32n);
      if (reached >= res.latestLedger) break;
    }
    return { ids: [...ids], searchedFrom };
  };

  return { view, creditedIds };
};
