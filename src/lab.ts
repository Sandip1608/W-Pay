import crypto from "node:crypto";
import { Address, BASE_FEE, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { type AttackResult, runAttacks } from "./attacks";
import { type Config, log } from "./config";
import { networkName } from "./network";
import {
  boundMuxedId,
  depositReference,
  encodeWAddress,
  type NetworkParams,
  type OnChainInvoice,
  owedToRecipients,
  readTreasuryInvoice,
  readTreasurySafety,
  StellarError,
  submitInvocation,
  submitSacTransfer,
  submitTreasuryCollect,
  submitTreasuryCredit,
  submitTreasuryReclaim,
  toStroops,
  withSigner,
} from "./stellar";

/**
 * The "operator is gone" lab: a treasury of its own, with one paid invoice in it, whose operator
 * key was thrown away. Anyone can then watch the contract let the merchant collect and the payer
 * take back the rest, each with their own key and no server of ours in the way.
 *
 * Every run gets a fresh treasury running the same code as the live one, so runs cannot disturb
 * each other or the live treasury: a sign of life from one operator would otherwise close the door
 * for everyone. The shortest waiting period the contract accepts is five minutes, so runs are
 * prepared ahead of time and a visitor finds one whose period has already passed.
 *
 * Testnet only: the keys of the payer and the merchant are throwaway friendbot money and are shown
 * to the visitor on purpose, so the same calls can be made from their own terminal.
 */

const FRIENDBOT = "https://friendbot.stellar.org";
/** The contract's minimum (`RECLAIM_AFTER_MIN`). */
export const LAB_PERIOD_SECONDS = 300;
const INVOICE_AMOUNT = "10";
const PAID_AMOUNT = "12";
/** A run somebody started but did not finish is put aside after this long, so the next visitor gets a fresh one. */
const ABANDONED_AFTER_MS = 30 * 60_000;
const KEEP_FINISHED = 5;
const STATE_KEY = "lab_runs";

export interface LabRun {
  id: string;
  treasury: string;
  /** Hex hash of the contract code the treasury runs: the live treasury's. */
  wasmHash: string;
  muxedId: string;
  wAddress: string;
  token: string;
  /** Public key only. The operator's secret is dropped as soon as the deposit is recorded. */
  operator: string;
  payer: { publicKey: string; secret: string };
  merchant: { publicKey: string; secret: string };
  /** A funded account with no part in the invoice, for the theft attempts. Its secret is not kept. */
  thief: string;
  /** Stroops. */
  paid: string;
  earned: string;
  txs: { deploy: string; period: string; payment: string; credit: string };
  /** Unix seconds of the operator's last sign of life, as the contract recorded it. */
  lastSeen: number;
  reclaimAfter: number;
  collectTx?: string;
  reclaimTx?: string;
  createdAt: string;
  /** When a visitor first acted on it. */
  touchedAt?: string;
}

export type LabOutcome = { ok: true; txHash: string } | { ok: false; code: number | null; reason: string };

/** Everything the lab does on the network. Replaced by a fake in tests. */
export interface LabChain {
  prepare(): Promise<LabRun>;
  collect(run: LabRun): Promise<string>;
  reclaim(run: LabRun): Promise<string>;
  state(run: LabRun): Promise<{ invoice: OnChainInvoice | undefined; lastSeen: number; reclaimAfter: number }>;
  attacks(run: LabRun): Promise<AttackResult[]>;
}

/** Where runs are kept between restarts: the database's key-value state. */
export interface LabStore {
  getState(key: string): string | undefined;
  setState(key: string, value: string): unknown;
}

const REFUSALS: Record<number, string> = {
  5: "the contract has no record of this invoice",
  6: "this invoice owes its recipients nothing more",
  7: "this account has nothing to take from this invoice",
  8: "the operator is still active: the contract opens this door only after the waiting period of silence",
};

/** What the contract answered when it refused a collect or reclaim. */
export const refusalOf = (err: unknown): { code: number | null; reason: string } => {
  const text = err instanceof StellarError ? `${err.message} ${JSON.stringify(err.details ?? "")}` : String(err);
  const code = /#(\d+)/.exec(text)?.[1];
  if (code !== undefined && REFUSALS[Number(code)]) return { code: Number(code), reason: REFUSALS[Number(code)] as string };
  return { code: code === undefined ? null : Number(code), reason: err instanceof Error ? err.message : text };
};

const isFinished = (run: LabRun): boolean => Boolean(run.collectTx && run.reclaimTx);
const isAbandoned = (run: LabRun, now: number): boolean =>
  run.touchedAt !== undefined && !isFinished(run) && now - Date.parse(run.touchedAt) > ABANDONED_AFTER_MS;
const isOpen = (run: LabRun, now: number): boolean => !isFinished(run) && !isAbandoned(run, now);

export const createLab = (config: Config, db: LabStore, chain: LabChain = stellarLabChain(config)) => {
  const enabled = config.DEMO_LAB && networkName(config.STELLAR_NETWORK_PASSPHRASE) === "testnet";
  let runs: LabRun[] = [];
  let preparing: Promise<void> | undefined;
  let lastError: string | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  const busy = new Set<string>();

  const load = (): void => {
    try {
      runs = JSON.parse(db.getState(STATE_KEY) ?? "[]") as LabRun[];
    } catch {
      runs = [];
    }
  };
  const save = (): void => {
    // Keep what is still usable and the last few finished ones (the page shows the latest result).
    const now = Date.now();
    const open = runs.filter((r) => isOpen(r, now));
    const done = runs.filter((r) => !isOpen(r, now)).slice(-KEEP_FINISHED);
    runs = [...done, ...open];
    db.setState(STATE_KEY, JSON.stringify(runs));
  };

  /** Prepares runs in the background until `LAB_POOL` of them are waiting. One at a time. */
  const topUp = (): void => {
    if (!enabled || stopped || preparing) return;
    if (runs.filter((r) => isOpen(r, Date.now())).length >= config.LAB_POOL) return;
    preparing = chain
      .prepare()
      .then((run) => {
        runs.push(run);
        save();
        lastError = undefined;
        log("info", "lab run prepared", {
          id: run.id,
          treasury: run.treasury,
          opensAt: new Date((run.lastSeen + run.reclaimAfter) * 1000),
        });
      })
      .catch((err: unknown) => {
        lastError = err instanceof Error ? err.message : String(err);
        log("warn", "lab run could not be prepared (will retry)", { error: lastError });
      })
      .finally(() => {
        preparing = undefined;
        if (stopped) return;
        // After a failure wait before trying again: friendbot and the RPC are shared services.
        if (lastError === undefined) topUp();
        else {
          retryTimer = setTimeout(topUp, 120_000);
          retryTimer.unref();
        }
      });
  };

  /** The run a visitor works on: the oldest one still usable, which is the one closest to opening. */
  const current = (): LabRun | undefined => runs.find((r) => isOpen(r, Date.now()));
  const find = (id: string): LabRun | undefined => runs.find((r) => r.id === id);

  const act = async (id: string, kind: "collect" | "reclaim"): Promise<LabOutcome | undefined> => {
    const run = find(id);
    if (!run) return undefined;
    const done = kind === "collect" ? run.collectTx : run.reclaimTx;
    if (done) return { ok: true, txHash: done };
    const lock = `${id}:${kind}`;
    if (busy.has(lock)) return { ok: false, code: null, reason: "this is already being sent: wait a few seconds" };
    busy.add(lock);
    try {
      const txHash = kind === "collect" ? await chain.collect(run) : await chain.reclaim(run);
      if (kind === "collect") run.collectTx = txHash;
      else run.reclaimTx = txHash;
      run.touchedAt ??= new Date().toISOString();
      save();
      topUp();
      return { ok: true, txHash };
    } catch (err) {
      run.touchedAt ??= new Date().toISOString();
      save();
      return { ok: false, ...refusalOf(err) };
    } finally {
      busy.delete(lock);
    }
  };

  return {
    enabled,
    current,
    find,
    /** How things stand, for the page. */
    status: () => ({
      enabled,
      preparing: preparing !== undefined,
      waiting: runs.filter((r) => isOpen(r, Date.now())).length,
      lastError: lastError ?? null,
    }),
    state: (run: LabRun) => chain.state(run),
    collect: (id: string) => act(id, "collect"),
    reclaim: (id: string) => act(id, "reclaim"),
    attacks: (run: LabRun) => chain.attacks(run),
    start: (): void => {
      if (!enabled) return;
      stopped = false;
      load();
      topUp();
    },
    stop: async (): Promise<void> => {
      stopped = true;
      clearTimeout(retryTimer);
      await preparing;
    },
  };
};

export type Lab = ReturnType<typeof createLab>;

/* ───────────────────────── the real network ───────────────────────── */

const fund = async (publicKey: string): Promise<void> => {
  const res = await fetch(`${FRIENDBOT}/?addr=${publicKey}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`friendbot could not fund the lab's operator (HTTP ${res.status})`);
};

/** A classic transaction: these operations are not contract calls, so nothing is simulated. */
const submitClassic = (net: NetworkParams, secret: string, operations: xdr.Operation[]): Promise<string> => {
  const signer = Keypair.fromSecret(secret);
  return withSigner(signer.publicKey(), async () => {
    const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
    const account = await server.getAccount(signer.publicKey());
    const builder = new TransactionBuilder(account, {
      fee: String(Number(BASE_FEE) * operations.length),
      networkPassphrase: net.networkPassphrase,
    });
    for (const op of operations) builder.addOperation(op);
    const tx = builder.setTimeout(60).build();
    tx.sign(signer);
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER")
      throw new Error(`the network rejected the lab's setup (${sent.status})`);
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`lab setup transaction ${sent.hash} ${result.status}`);
    return sent.hash;
  });
};

/** The hash of the code a deployed contract runs, read from its instance entry. */
export const readWasmHash = async (net: NetworkParams, contractId: string): Promise<string> => {
  const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
  const entry = await server.getContractData(contractId, xdr.ScVal.scvLedgerKeyContractInstance()).catch(() => {
    throw new Error(`treasury ${contractId} is not deployed on this network`);
  });
  const data = entry.val;
  if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") throw new Error("not a contract instance");
  const executable = data.contractData.val.instance.executable;
  if (executable.type !== "contractExecutableWasm") throw new Error(`${contractId} is not a Wasm contract`);
  return Buffer.from(executable.wasmHash.value).toString("hex");
};

/**
 * The id of the transfer event a payment produced: its position in the ledger (ledger, then the
 * transaction's order in it) followed by the event's index, which is 0 for a plain transfer. The
 * poller and the watchtower derive a deposit's reference from the same id.
 */
export const transferEventId = (ledger: number, applicationOrder: number): string =>
  `${((BigInt(ledger) << 32n) | (BigInt(applicationOrder) << 12n)).toString().padStart(19, "0")}-0000000000`;

export const stellarLabChain = (config: Config): LabChain => {
  const net: NetworkParams = { rpcUrl: config.STELLAR_RPC_URL, networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE };
  const token = config.DEMO_ASSET_CONTRACT_ID;

  const prepare = async (): Promise<LabRun> => {
    const wasmHash = await readWasmHash(net, config.TREASURY_CONTRACT_ID);
    const operator = Keypair.random();
    const payer = Keypair.random();
    const merchant = Keypair.random();
    const thief = Keypair.random();
    await fund(operator.publicKey());
    await submitClassic(net, operator.secret(), [
      Operation.createAccount({ destination: payer.publicKey(), startingBalance: "40" }),
      Operation.createAccount({ destination: merchant.publicKey(), startingBalance: "5" }),
      Operation.createAccount({ destination: thief.publicKey(), startingBalance: "5" }),
    ]);

    // A treasury of this run's own, from the code that is already on the network.
    const deployed = await submitInvocation(
      net,
      operator.secret(),
      Operation.createCustomContract({
        address: new Address(operator.publicKey()),
        wasmHash: Buffer.from(wasmHash, "hex"),
        salt: crypto.randomBytes(32),
        constructorArgs: [new Address(operator.publicKey()).toScVal()],
      }),
      "lab treasury deployment",
    );
    const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
    const created = await server.getTransaction(deployed.txHash);
    if (created.status !== rpc.Api.GetTransactionStatus.SUCCESS || !created.returnValue) throw new Error("lab treasury was not created");
    const treasury = Address.fromScVal(created.returnValue).toString();
    const ops = { ...net, adminSecret: operator.secret(), treasuryContractId: treasury };

    const period = await submitInvocation(
      net,
      operator.secret(),
      Operation.invokeContractFunction({
        contract: treasury,
        function: "set_reclaim_after",
        args: [nativeToScVal(BigInt(LAB_PERIOD_SECONDS), { type: "u64" })],
      }),
      "lab waiting period",
    );

    // The customer pays 12 for an invoice of 10: the merchant has earned 10, the other 2 is the payer's.
    // The id inside the address is the hash of the invoice's terms: everything to the merchant.
    const terms = [{ to: merchant.publicKey(), bps: 10_000, label: "merchant" }];
    const salt = crypto.randomBytes(32);
    const muxedId = boundMuxedId(terms, salt).toString();
    const wAddress = encodeWAddress(treasury, BigInt(muxedId));
    const paid = toStroops(PAID_AMOUNT);
    const earned = toStroops(INVOICE_AMOUNT);
    const payment = await submitSacTransfer({
      ...net,
      payerSecret: payer.secret(),
      assetContractId: token,
      toWAddress: wAddress,
      stroops: paid,
    });
    const landed = await server.getTransaction(payment.txHash);
    if (landed.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error("lab payment did not land");
    const credit = await submitTreasuryCredit({
      ...ops,
      muxedId,
      assetContractId: token,
      terms,
      salt,
      from: payer.publicKey(),
      stroops: paid,
      reference: depositReference(transferEventId(landed.ledger, landed.applicationOrder)),
      earned,
    });

    const safety = await readTreasurySafety({ ...net, treasuryContractId: treasury });
    if (!safety) throw new Error("lab treasury has no reclaim function: is the live treasury on the current contract?");
    // From here on `operator.secret()` is out of scope and nothing kept it: this treasury has no operator any more.
    return {
      id: crypto.randomBytes(6).toString("hex"),
      treasury,
      wasmHash,
      muxedId,
      wAddress,
      token,
      operator: operator.publicKey(),
      payer: { publicKey: payer.publicKey(), secret: payer.secret() },
      merchant: { publicKey: merchant.publicKey(), secret: merchant.secret() },
      thief: thief.publicKey(),
      paid: paid.toString(),
      earned: earned.toString(),
      txs: { deploy: deployed.txHash, period: period.txHash, payment: payment.txHash, credit: credit.txHash },
      lastSeen: safety.lastSeen,
      reclaimAfter: safety.reclaimAfter,
      createdAt: new Date().toISOString(),
    };
  };

  return {
    prepare,
    collect: async (run) =>
      (
        await submitTreasuryCollect({
          ...net,
          treasuryContractId: run.treasury,
          recipientSecret: run.merchant.secret,
          muxedId: run.muxedId,
        })
      ).txHash,
    reclaim: async (run) =>
      (await submitTreasuryReclaim({ ...net, treasuryContractId: run.treasury, payerSecret: run.payer.secret, muxedId: run.muxedId }))
        .txHash,
    state: async (run) => {
      const at = { ...net, treasuryContractId: run.treasury };
      const [invoice, safety] = await Promise.all([readTreasuryInvoice({ ...at, muxedId: run.muxedId }), readTreasurySafety(at)]);
      return { invoice, lastSeen: safety?.lastSeen ?? run.lastSeen, reclaimAfter: safety?.reclaimAfter ?? run.reclaimAfter };
    },
    attacks: (run) =>
      runAttacks(net, {
        treasury: run.treasury,
        muxedId: run.muxedId,
        token: run.token,
        paid: BigInt(run.paid),
        operator: run.operator,
        payer: run.payer.publicKey,
        merchant: run.merchant.publicKey,
        thief: run.thief,
        wasmHash: run.wasmHash,
      }),
  };
};

/** What an invoice's record says is whose, in stroops. */
export const sharesOf = (invoice: OnChainInvoice | undefined): { holds: bigint; owedToMerchant: bigint; payersRest: bigint } => {
  if (!invoice) return { holds: 0n, owedToMerchant: 0n, payersRest: 0n };
  const holds = invoice.credited - invoice.paidOut - invoice.refunded;
  const owed = owedToRecipients(invoice);
  return { holds, owedToMerchant: owed, payersRest: holds - owed };
};
