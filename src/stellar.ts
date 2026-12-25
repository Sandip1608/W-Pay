import {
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

/** Simulate, sign and submit a single contract invocation, then wait for it to be included. */
const submitInvocation = (net: NetworkParams, secret: string, operation: xdr.Operation, what: string): Promise<TxResult> => {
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

  const next = (signerQueues.get(from) ?? Promise.resolve()).then(run, run);
  signerQueues.set(
    from,
    next.catch(() => undefined),
  );
  return next;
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

/** Treasury `withdraw(token, to, amount)`, authorised by the treasury admin key. */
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

export interface PayoutParams extends NetworkParams {
  adminSecret: string;
  treasuryContractId: string;
  assetContractId: string;
  payments: { to: string; stroops: bigint }[];
}

/** Treasury `payout(token, [(to, amount)...])`: every recipient is paid in one transaction, or none is. */
export const submitTreasuryPayout = async (p: PayoutParams): Promise<TxResult> => {
  if (p.payments.length === 0) throw new StellarError("INVALID_AMOUNT", "payout needs at least one recipient");
  for (const pay of p.payments) {
    if (!isValidPayoutAddress(pay.to))
      throw new StellarError("INVALID_PAYOUT_ADDRESS", "payout address must be a G... account or C... contract");
    if (pay.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "payout amounts must be positive");
  }
  return submitInvocation(
    p,
    p.adminSecret,
    new Contract(p.treasuryContractId).call(
      "payout",
      new Address(p.assetContractId).toScVal(),
      // Vec<(Address, i128)>: a tuple is a two-element vec.
      xdr.ScVal.scvVec(
        p.payments.map((pay) => xdr.ScVal.scvVec([new Address(pay.to).toScVal(), nativeToScVal(pay.stroops, { type: "i128" })])),
      ),
    ),
    "treasury payout (is the treasury deployed, is this key its admin, can every recipient hold the asset?)",
  );
};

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

/** Submits a transaction that was already signed elsewhere and waits for it to be included. */
export const submitSignedXdr = async (net: NetworkParams, signedXdr: string): Promise<{ txHash: string; ledger: number }> => {
  const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
  const tx = TransactionBuilder.fromXDR(signedXdr, net.networkPassphrase);
  if (tx.signatures.length === 0) throw new StellarError("NOT_SIGNED", "the transaction has no signature");
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new StellarError("SUBMIT_FAILED", `RPC rejected the transaction (${sent.status})`, { hash: sent.hash });
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new StellarError("TX_FAILED", `transaction ${sent.hash} finished with status ${result.status}`, { hash: sent.hash });
  }
  return { txHash: sent.hash, ledger: result.ledger };
};
