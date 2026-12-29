import crypto from "node:crypto";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  rpc,
  StrKey,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const UINT64_MAX = (1n << 64n) - 1n;
/** Stellar Asset Contracts always use 7 decimals. */
export const SAC_DECIMALS = 7;

export class StellarError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "StellarError";
  }
}

/* ───────────────────────── CAP-84 W... addresses ───────────────────────── */

/** W... = strkey(version byte "W", 32-byte contract id ‖ 8-byte big-endian uint64 id). */
export const encodeWAddress = (contractId: string, muxedId: bigint): string => {
  if (!StrKey.isValidContract(contractId)) {
    throw new StellarError("INVALID_CONTRACT_ID", "base address must be a valid C... contract strkey");
  }
  if (muxedId < 0n || muxedId > UINT64_MAX) {
    throw new StellarError("INVALID_MUXED_ID", "muxed id must fit in an unsigned 64-bit integer");
  }
  const raw = Buffer.alloc(40);
  Buffer.from(StrKey.decodeContract(contractId)).copy(raw, 0);
  raw.writeBigUInt64BE(muxedId, 32);
  return StrKey.encodeMuxedContract(raw);
};

/**
 * Strict decode: the SDK's SEP-23 validator checks version byte, length, CRC16 and
 * canonical base32 padding bits. We never branch on the leading "W" character alone.
 */
export const decodeWAddress = (wAddress: string): { contractId: string; muxedId: bigint } => {
  if (!StrKey.isValidMuxedContract(wAddress)) {
    throw new StellarError("INVALID_W_ADDRESS", "not a valid CAP-84 muxed contract (W...) strkey");
  }
  const raw = Buffer.from(StrKey.decodeMuxedContract(wAddress));
  return { contractId: StrKey.encodeContract(raw.subarray(0, 32)), muxedId: raw.readBigUInt64BE(32) };
};

export const isValidWAddress = (wAddress: string): boolean => StrKey.isValidMuxedContract(wAddress);

/* ───────────────────────── amounts ───────────────────────── */

/** "12.5" -> 125000000n. Rejects negatives, exponents and more than 7 decimals. */
export const toStroops = (amount: string): bigint => {
  const m = /^(\d{1,20})(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new StellarError("INVALID_AMOUNT", "amount must be a positive decimal with at most 7 decimal places");
  return BigInt(m[1] ?? "0") * 10n ** BigInt(SAC_DECIMALS) + BigInt((m[2] ?? "").padEnd(SAC_DECIMALS, "0"));
};

export const fromStroops = (stroops: bigint | string): string => {
  const v = BigInt(stroops);
  const abs = v < 0n ? -v : v;
  const base = 10n ** BigInt(SAC_DECIMALS);
  const frac = (abs % base).toString().padStart(SAC_DECIMALS, "0").replace(/0+$/, "");
  return `${v < 0n ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
};

/* ───────────────────────── treasury address derivation ───────────────────────── */

/**
 * Contract id that `deployer` would get when deploying with `salt` (the standard
 * HashIDPreimage{ENVELOPE_TYPE_CONTRACT_ID}). Deriving it up front lets the demo use a
 * real, claimable C... address as treasury without deploying any contract.
 */
export const deriveContractId = (deployer: string, salt: Uint8Array, networkPassphrase: string): string => {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(networkPassphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
};

/* ───────────────────────── transaction submission ───────────────────────── */

export interface NetworkParams {
  rpcUrl: string;
  networkPassphrase: string;
}

export interface TxResult {
  txHash: string;
  ledger: number;
  from: string;
}

// One key = one sequence number: serialize submissions per signer so concurrent requests cannot collide.
const signerQueues = new Map<string, Promise<unknown>>();

/** Runs `task` after everything already queued for that signing account, so sequence numbers never clash. */
export const withSigner = <T>(publicKey: string, task: () => Promise<T>): Promise<T> => {
  const next = (signerQueues.get(publicKey) ?? Promise.resolve()).then(task, task);
  signerQueues.set(
    publicKey,
    next.catch(() => undefined),
  );
  return next;
};

/** Simulate, sign and submit a single contract invocation, then wait for it to be included. */
export const submitInvocation = (net: NetworkParams, secret: string, operation: xdr.Operation, what: string): Promise<TxResult> => {
  const signer = Keypair.fromSecret(secret);
  const from = signer.publicKey(); // G... — never a muxed address

  const run = async (): Promise<TxResult> => {
    const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
    const account = await server.getAccount(from).catch((err: unknown) => {
      throw new StellarError("SIGNER_NOT_FOUND", `account ${from} not found on network (fund it via friendbot)`, String(err));
    });
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: net.networkPassphrase })
      .addOperation(operation)
      .setTimeout(60)
      .build();
    const prepared = await server.prepareTransaction(tx).catch((err: unknown) => {
      throw new StellarError("SIMULATION_FAILED", `${what} simulation failed`, String(err));
    });
    prepared.sign(signer);

    const sent = await server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      throw new StellarError("SUBMIT_FAILED", `RPC rejected the transaction (${sent.status})`, { hash: sent.hash });
    }
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new StellarError("TX_FAILED", `transaction ${sent.hash} finished with status ${result.status}`, { hash: sent.hash });
    }
    return { txHash: sent.hash, ledger: result.ledger, from };
  };

  return withSigner(from, run);
};

/* ───────────────────────── testnet payer ───────────────────────── */

export interface TransferParams extends NetworkParams {
  payerSecret: string;
  assetContractId: string;
  /** CAP-84 destination. Only ever passed as the `to` MuxedAddress argument. */
  toWAddress: string;
  stroops: bigint;
}

export type TransferResult = TxResult;

/**
 * Submits SAC `transfer(from: Address, to: MuxedAddress, amount: i128)`.
 *
 * CAP-84 rules enforced here:
 *  - the W... address appears ONLY as the `to` argument;
 *  - the tx source, the `from` argument and the auth signer are all the payer's plain G... account.
 */
export const submitSacTransfer = async (p: TransferParams): Promise<TransferResult> => {
  if (!isValidWAddress(p.toWAddress)) {
    throw new StellarError("INVALID_W_ADDRESS", "destination must be a valid W... muxed contract address");
  }
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "transfer amount must be positive");
  const from = Keypair.fromSecret(p.payerSecret).publicKey();
  return submitInvocation(
    p,
    p.payerSecret,
    new Contract(p.assetContractId).call(
      "transfer",
      new Address(from).toScVal(),
      new Address(p.toWAddress).toScVal(), // ScAddress::MuxedContract
      nativeToScVal(p.stroops, { type: "i128" }),
    ),
    "transfer (insufficient balance or unsupported asset?)",
  );
};

/* ───────────────────────── treasury payouts ───────────────────────── */

/** G... account or C... contract: the only address kinds a payout may go to. Never W... or M.... */
export const isValidPayoutAddress = (address: string): boolean =>
  StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address);

export interface WithdrawParams extends NetworkParams {
  adminSecret: string;
  treasuryContractId: string;
  assetContractId: string;
  to: string;
  stroops: bigint;
}

/** Treasury `withdraw(token, to, amount)`: reaches only money that is not credited to any invoice. */
export const submitTreasuryWithdraw = async (p: WithdrawParams): Promise<TxResult> => {
  if (!isValidPayoutAddress(p.to))
    throw new StellarError("INVALID_PAYOUT_ADDRESS", "payout address must be a G... account or C... contract");
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "payout amount must be positive");
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call(
      "withdraw",
      new Address(p.assetContractId).toScVal(),
      new Address(p.to).toScVal(),
      nativeToScVal(p.stroops, { type: "i128" }),
    ),
    "treasury withdraw (is the treasury deployed, is this key its admin, can the destination hold the asset?)",
  );
};

/* ───────────────────────── the treasury's on-chain book ─────────────────────────
 * The contract records, per invoice id, who gets paid and how much has been credited, paid out
 * and refunded. These calls are the only ways credited money can leave it. */

export interface TreasuryParams extends NetworkParams {
  /** The treasury's operator key (the admin, unless another key was appointed). */
  adminSecret: string;
  treasuryContractId: string;
}

/** `(recipient, basis points)` pairs that add up to 10 000; the first one also gets the rounding. */
export interface PayoutTerm {
  to: string;
  bps: number;
  label: string;
}

const u64 = (id: bigint | string): xdr.ScVal => nativeToScVal(BigInt(id), { type: "u64" });
const i128 = (stroops: bigint): xdr.ScVal => nativeToScVal(stroops, { type: "i128" });
// Vec<(Address, u32)>: a tuple is a two-element vec.
const termsScVal = (terms: Pick<PayoutTerm, "to" | "bps">[]): xdr.ScVal =>
  xdr.ScVal.scvVec(terms.map((t) => xdr.ScVal.scvVec([new Address(t.to).toScVal(), nativeToScVal(t.bps, { type: "u32" })])));

/**
 * The invoice id that payout terms and a 32-byte salt make, exactly as the treasury contract
 * computes it: the first eight bytes of SHA-256("w-pay invoice id v1" ‖ the terms as XDR ‖ salt).
 * The contract refuses to open an invoice under any other id, so a W... address fixes who it pays:
 * nobody who later records a deposit to it, this server included, can name other recipients.
 */
export const boundMuxedId = (terms: Pick<PayoutTerm, "to" | "bps">[], salt: Buffer): bigint => {
  if (salt.length !== 32) throw new StellarError("INVALID_SALT", "an invoice salt is 32 bytes");
  return crypto
    .createHash("sha256")
    .update("w-pay invoice id v1")
    .update(termsScVal(terms).toXDR())
    .update(salt)
    .digest()
    .readBigUInt64BE(0);
};

/**
 * Treasury `credit`: attests that `from` deposited `stroops` for invoice `muxedId`, and on the
 * first credit of an invoice writes its payout terms, which must hash (with `salt`) to that id.
 * With a watchtower appointed the contract accepts it only if the watchtower noted the same
 * deposit. `reference` (32 bytes) identifies the deposit; the contract ignores a reference it has
 * already credited, so this is safe to retry.
 */
export const submitTreasuryCredit = async (
  p: TreasuryParams & {
    muxedId: string;
    assetContractId: string;
    terms: PayoutTerm[];
    from: string;
    stroops: bigint;
    reference: Buffer;
    /** Total owed to the recipients out of this invoice's money so far, already paid out or not. */
    earned: bigint;
    /** The salt the invoice's id was made from (`boundMuxedId`). */
    salt: Buffer;
  },
): Promise<TxResult> => {
  for (const t of p.terms) {
    if (!isValidPayoutAddress(t.to))
      throw new StellarError("INVALID_PAYOUT_ADDRESS", "payout address must be a G... account or C... contract");
  }
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call(
      "credit",
      u64(p.muxedId),
      new Address(p.assetContractId).toScVal(),
      termsScVal(p.terms),
      new Address(p.from).toScVal(),
      i128(p.stroops),
      xdr.ScVal.scvBytes(p.reference),
      i128(p.earned < 0n ? 0n : p.earned),
      xdr.ScVal.scvBytes(p.salt),
    ),
    "treasury credit (is this key the treasury's operator, has the watchtower noted the deposit, and is the id the hash of these terms?)",
  );
};

/** Treasury `settle(id, amount)`: pays the invoice's recorded recipients in their recorded shares. */
export const submitTreasurySettle = async (p: TreasuryParams & { muxedId: string; stroops: bigint }): Promise<TxResult> => {
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "payout amount must be positive");
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call("settle", u64(p.muxedId), i128(p.stroops)),
    "treasury settle (was the deposit credited, and can every recipient hold the asset?)",
  );
};

/** Treasury `refund(id, to, amount)`: only to an address that paid that invoice, at most what it paid. */
export const submitTreasuryRefund = async (p: TreasuryParams & { muxedId: string; to: string; stroops: bigint }): Promise<TxResult> => {
  if (!isValidPayoutAddress(p.to))
    throw new StellarError("INVALID_PAYOUT_ADDRESS", "refund address must be a G... account or C... contract");
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "refund amount must be positive");
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call("refund", u64(p.muxedId), new Address(p.to).toScVal(), i128(p.stroops)),
    "treasury refund (did this address pay this invoice, and that much?)",
  );
};

export interface OnChainInvoice {
  token: string;
  recipients: { to: string; bps: number }[];
  credited: bigint;
  paidOut: bigint;
  refunded: bigint;
  /** Total the operator last reported as owed to the recipients, counting what was paid out. */
  earned: bigint;
}

/** Of what the invoice still holds, the part the contract would pay its recipients (same rule as the contract). */
export const owedToRecipients = (r: OnChainInvoice): bigint => {
  const holds = r.credited - r.paidOut - r.refunded;
  const owed = r.earned - r.paidOut;
  if (owed <= 0n) return 0n;
  // biome-ignore lint/complexity/useMathMinMax: Math.min does not take bigints
  return owed > holds ? holds : owed;
};

/** Reads the treasury's own record of an invoice (a simulated call: no transaction, no key). */
export const readTreasuryInvoice = async (
  p: NetworkParams & { treasuryContractId: string; muxedId: string },
): Promise<OnChainInvoice | undefined> => {
  const server = new rpc.Server(p.rpcUrl, { timeout: 20_000, allowHttp: p.rpcUrl.startsWith("http://") });
  // Any well-formed account works as the source of a simulation; this one is the all-zero key.
  const source = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
    .addOperation(new Contract(p.treasuryContractId).call("invoice", u64(p.muxedId)))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new StellarError(
      "SIMULATION_FAILED",
      "could not read the invoice from the treasury contract",
      "error" in sim ? sim.error : undefined,
    );
  }
  const value = scValToNative(sim.result.retval) as
    | { token: string; recipients: [string, number][]; credited: bigint; paid_out: bigint; refunded: bigint; earned?: bigint }
    | null
    | undefined;
  if (!value) return undefined;
  return {
    token: value.token,
    recipients: value.recipients.map(([to, bps]) => ({ to, bps })),
    credited: value.credited,
    paidOut: value.paid_out,
    refunded: value.refunded,
    earned: value.earned ?? 0n,
  };
};

/** A read-only contract call: simulated, so it needs no key and costs nothing. */
const simulateView = async (p: NetworkParams & { treasuryContractId: string }, method: string, ...args: xdr.ScVal[]): Promise<unknown> => {
  const server = new rpc.Server(p.rpcUrl, { timeout: 20_000, allowHttp: p.rpcUrl.startsWith("http://") });
  const source = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
    .addOperation(new Contract(p.treasuryContractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new StellarError(
      "SIMULATION_FAILED",
      `could not read ${method} from the treasury contract`,
      "error" in sim ? sim.error : undefined,
    );
  }
  return scValToNative(sim.result.retval);
};

export interface TreasurySafety {
  /** Unix time of the operator's last recorded sign of life; 0 when there has been none. */
  lastSeen: number;
  /** Seconds of operator silence after which payers may reclaim their own payments. */
  reclaimAfter: number;
  /** The independent key that notes deposits the operator has not recorded, if one is appointed. */
  watchtower: string | null;
}

/**
 * The payers' escape hatch as the contract reports it. Undefined for a treasury deployed before
 * the hatch existed (the call does not exist there).
 */
export const readTreasurySafety = async (p: NetworkParams & { treasuryContractId: string }): Promise<TreasurySafety | undefined> => {
  try {
    const [lastSeen, reclaimAfter] = await Promise.all([simulateView(p, "last_seen"), simulateView(p, "reclaim_after")]);
    // Added after the two above: a treasury that has those but not this one simply has no watchtower.
    const watchtower = await simulateView(p, "watchtower").catch(() => null);
    return {
      lastSeen: Number(lastSeen),
      reclaimAfter: Number(reclaimAfter),
      watchtower: typeof watchtower === "string" ? watchtower : null,
    };
  } catch (err) {
    if (err instanceof StellarError && err.code === "SIMULATION_FAILED") return undefined;
    throw err;
  }
};

/** Treasury `heartbeat()`: the operator's sign of life when it has nothing else to do. */
export const submitTreasuryHeartbeat = (p: TreasuryParams): Promise<TxResult> =>
  submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call("heartbeat"),
    "treasury heartbeat (is this key the treasury's operator?)",
  );

/**
 * Treasury `reclaim(id, payer)`, signed by the payer and nobody else: takes back what that payer
 * paid into the invoice and the invoice still holds. The contract allows it only after the
 * operator has been silent for `reclaimAfter` seconds.
 */
export const submitTreasuryReclaim = (
  p: NetworkParams & { treasuryContractId: string; payerSecret: string; muxedId: string },
): Promise<TxResult> =>
  submitInvocation(
    p,
    p.payerSecret,
    new Contract(p.treasuryContractId).call(
      "reclaim",
      u64(p.muxedId),
      new Address(Keypair.fromSecret(p.payerSecret).publicKey()).toScVal(),
    ),
    "treasury reclaim (has the operator been silent long enough, and did this account pay this invoice?)",
  );

/** Treasury `confirm(id, earned)`: reports what an invoice owes its recipients when no deposit carries it. */
export const submitTreasuryConfirm = (p: TreasuryParams & { muxedId: string; earned: bigint }): Promise<TxResult> =>
  submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call("confirm", u64(p.muxedId), i128(p.earned)),
    "treasury confirm (was a deposit credited to this invoice?)",
  );

/**
 * Treasury `give_back(token, to, amount, reference)`: returns a deposit that was never credited to
 * an invoice and marks it as dealt with, so a watchtower note for it can never pay it again.
 */
export const submitTreasuryGiveBack = async (p: WithdrawParams & { reference: Buffer }): Promise<TxResult> => {
  if (!isValidPayoutAddress(p.to))
    throw new StellarError("INVALID_PAYOUT_ADDRESS", "refund address must be a G... account or C... contract");
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "refund amount must be positive");
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call(
      "give_back",
      new Address(p.assetContractId).toScVal(),
      new Address(p.to).toScVal(),
      i128(p.stroops),
      xdr.ScVal.scvBytes(p.reference),
    ),
    "treasury give_back (is this key the treasury's operator, can the destination hold the asset?)",
  );
};

/**
 * Treasury `collect(id, recipient)`, signed by one of the invoice's recipients and nobody else:
 * pays out what the invoice owes its recipients, in the recorded shares. The contract allows it
 * only after the operator has been silent for the reclaim period.
 */
export const submitTreasuryCollect = (
  p: NetworkParams & { treasuryContractId: string; recipientSecret: string; muxedId: string },
): Promise<TxResult> =>
  submitInvocation(
    p,
    p.recipientSecret,
    new Contract(p.treasuryContractId).call(
      "collect",
      u64(p.muxedId),
      new Address(Keypair.fromSecret(p.recipientSecret).publicKey()).toScVal(),
    ),
    "treasury collect (has the operator been silent long enough, and is this account a recipient of the invoice?)",
  );

/** The reference both the operator and the watchtower use for a deposit: SHA-256 of its transfer event id. */
export const depositReference = (eventId: string): Buffer => crypto.createHash("sha256").update(eventId).digest();

export interface TreasuryNote {
  muxedId: bigint;
  token: string;
  from: string;
  amount: bigint;
}

/** What the contract knows about one deposit: whether the operator dealt with it, and any watchtower note. */
export const readTreasuryDeposit = async (
  p: NetworkParams & { treasuryContractId: string; reference: Buffer },
): Promise<{ handled: boolean; note: TreasuryNote | undefined }> => {
  const ref = xdr.ScVal.scvBytes(p.reference);
  const [handled, note] = await Promise.all([simulateView(p, "handled", ref), simulateView(p, "noted", ref)]);
  const n = note as { id: bigint; token: string; from: string; amount: bigint } | null | undefined;
  return { handled: handled === true, note: n ? { muxedId: n.id, token: n.token, from: n.from, amount: n.amount } : undefined };
};

/** Treasury `note(...)`, signed by the watchtower: records a deposit the operator has not dealt with. */
export const submitTreasuryNote = (
  p: NetworkParams & {
    treasuryContractId: string;
    watchtowerSecret: string;
    muxedId: string;
    assetContractId: string;
    from: string;
    stroops: bigint;
    reference: Buffer;
  },
): Promise<TxResult> =>
  submitInvocation(
    p,
    p.watchtowerSecret,
    new Contract(p.treasuryContractId).call(
      "note",
      u64(p.muxedId),
      new Address(p.assetContractId).toScVal(),
      new Address(p.from).toScVal(),
      i128(p.stroops),
      xdr.ScVal.scvBytes(p.reference),
    ),
    "treasury note (is this key the treasury's watchtower?)",
  );

/** Treasury `reclaim_noted(reference)`, signed by the deposit's sender: takes a noted deposit back. */
export const submitTreasuryReclaimNoted = (
  p: NetworkParams & { treasuryContractId: string; payerSecret: string; reference: Buffer },
): Promise<TxResult> =>
  submitInvocation(
    p,
    p.payerSecret,
    new Contract(p.treasuryContractId).call("reclaim_noted", xdr.ScVal.scvBytes(p.reference)),
    "treasury reclaim_noted (has the operator been silent long enough, and did this account send the noted deposit?)",
  );

/* ───────────────────────── payments signed by the payer's own wallet ───────────────────────── */

/**
 * Builds the SAC `transfer(from, to: W..., amount)` for a payer and returns it simulated and ready
 * to sign, as base64 XDR. The server never sees the payer's key: a wallet signs this and hands it back.
 */
export const buildSacTransferXdr = async (
  p: NetworkParams & { from: string; assetContractId: string; toWAddress: string; stroops: bigint },
): Promise<string> => {
  if (!StrKey.isValidEd25519PublicKey(p.from)) throw new StellarError("INVALID_PAYER", "payer must be a G... account address");
  if (!isValidWAddress(p.toWAddress))
    throw new StellarError("INVALID_W_ADDRESS", "destination must be a valid W... muxed contract address");
  if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "transfer amount must be positive");
  const server = new rpc.Server(p.rpcUrl, { timeout: 20_000, allowHttp: p.rpcUrl.startsWith("http://") });
  const account = await server.getAccount(p.from).catch((err: unknown) => {
    throw new StellarError("PAYER_NOT_FOUND", `account ${p.from} does not exist on this network`, String(err));
  });
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
    .addOperation(
      new Contract(p.assetContractId).call(
        "transfer",
        new Address(p.from).toScVal(),
        new Address(p.toWAddress).toScVal(),
        nativeToScVal(p.stroops, { type: "i128" }),
      ),
    )
    .setTimeout(300) // time for a person to read and approve it in their wallet
    .build();
  const prepared = await server.prepareTransaction(tx).catch((err: unknown) => {
    throw new StellarError(
      "SIMULATION_FAILED",
      "payment simulation failed (insufficient balance, or no trustline for this asset?)",
      String(err),
    );
  });
  return prepared.toXDR();
};

export interface InspectedTransfer {
  from: string;
  assetContractId: string;
  toWAddress: string;
  stroops: bigint;
}

/**
 * Reads a transaction and returns its details only if it is exactly one SAC-style
 * `transfer(from, to: W..., amount)` call. Used before relaying a wallet-signed transaction, so the
 * relay cannot be used to submit anything else.
 */
export const inspectTransferXdr = (txXdr: string, networkPassphrase: string): InspectedTransfer => {
  const bad = (why: string): never => {
    throw new StellarError("UNSUPPORTED_TRANSACTION", `only a single token transfer to an invoice address can be submitted here (${why})`);
  };
  let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    tx = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
  } catch {
    return bad("not a transaction for this network");
  }
  if ("innerTransaction" in tx) return bad("fee-bump transactions are not accepted");
  const [op, ...rest] = tx.operations;
  if (!op || rest.length > 0 || op.type !== "invokeHostFunction") return bad("expected exactly one contract call");
  if (op.func.type !== "hostFunctionTypeInvokeContract") return bad("not a contract call");
  const call = op.func.invokeContract;
  const args = call.args;
  const [fromVal, toVal, amountVal] = args;
  if (call.functionName.toString() !== "transfer" || args.length !== 3 || !fromVal || !toVal || !amountVal) return bad("not a transfer");
  const from: unknown = scValToNative(fromVal);
  const to: unknown = scValToNative(toVal);
  const amount: unknown = scValToNative(amountVal);
  if (typeof from !== "string" || typeof to !== "string" || typeof amount !== "bigint") return bad("unexpected argument types");
  if (!isValidWAddress(to)) return bad("destination is not a W... address");
  return { from, assetContractId: Address.fromScAddress(call.contractAddress).toString(), toWAddress: to, stroops: amount };
};

const SUBMIT_RETRIES = 5;
const SUBMIT_RETRY_MS = 2_000;

/** Submits a transaction that was already signed elsewhere and waits for it to be included. */
export const submitSignedXdr = async (
  net: NetworkParams,
  signedXdr: string,
  retry = { times: SUBMIT_RETRIES, delayMs: SUBMIT_RETRY_MS },
): Promise<{ txHash: string; ledger: number }> => {
  const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
  const tx = TransactionBuilder.fromXDR(signedXdr, net.networkPassphrase);
  if (tx.signatures.length === 0) throw new StellarError("NOT_SIGNED", "the transaction has no signature");
  // TRY_AGAIN_LATER means the node's queue would not take it right now (often: this account already has
  // a transaction waiting). Stellar's advice is to resend the same signed transaction, which can never
  // pay twice: it has one hash and one sequence number. If it was in fact included, that is a success.
  let sent = await server.sendTransaction(tx);
  for (let attempt = 1; sent.status === "TRY_AGAIN_LATER" && attempt <= retry.times; attempt++) {
    const seen = await server.getTransaction(sent.hash).catch(() => undefined);
    if (seen?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { txHash: sent.hash, ledger: seen.ledger };
    await new Promise((r) => setTimeout(r, retry.delayMs));
    sent = await server.sendTransaction(tx);
  }
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new StellarError("SUBMIT_FAILED", `RPC rejected the transaction (${sent.status})`, { hash: sent.hash });
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new StellarError("TX_FAILED", `transaction ${sent.hash} finished with status ${result.status}`, { hash: sent.hash });
  }
  return { txHash: sent.hash, ledger: result.ledger };
};
